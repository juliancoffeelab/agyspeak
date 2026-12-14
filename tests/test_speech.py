import json
import socket
import threading
import time
from collections.abc import Callable, Iterator
from pathlib import Path
from typing import Literal
from uuid import uuid4

import numpy as np
import pytest

from agyspeak import speech, synth
from agyspeak.reply import narration_chunks
from agyspeak.result import Err, Ok, Result
from agyspeak.speech import Load, PlaybackFailed, Script, Speech, SpeechSocket, Unload
from agyspeak.synth import RATE, Engine, NoAudio, SpeechDefaults, SpeechLine, SynthFailed, resolve_line, script_chunk


class FakeSynth(synth.Synth):
    """Renders `seconds(line)` of tone; records what it rendered and unloaded."""

    def __init__(self, seconds: Callable[[SpeechLine], float]):
        super().__init__()
        self.seconds = seconds
        self.rendered: list[str] = []
        self.unloaded: list[str] = []

    def render(self, line: SpeechLine) -> Result[np.ndarray, NoAudio | SynthFailed]:
        self.rendered.append(line.text)
        seconds = self.seconds(line)
        if not seconds:
            return Err(NoAudio("kokoro produced no audio"))
        return Ok(np.full(int(RATE * seconds), 0.5, dtype=np.float32))

    def load(self, engine: Engine, voice: str) -> Result[None, SynthFailed]:
        return Ok(None)

    def unload(self, engine: Engine | Literal["all"]) -> None:
        self.unloaded.append(engine)

    def loaded(self) -> dict[str, list[str]]:
        return {"kokoro": [], "qwen": [], "kokoro-sv": []}


class SilentPlayer:
    """Plays nothing; `hook` runs for each file before it 'finishes'."""

    def __init__(self, hook: Callable[[Path, threading.Event], None] = lambda path, cancel: None):
        self.hook = hook
        self.played: list[str] = []

    def play(self, path: Path, cancel: threading.Event) -> Result[bool, PlaybackFailed]:
        self.played.append(path.name)
        self.hook(path, cancel)
        return Ok(not cancel.is_set())


@pytest.fixture
def make_speech(tmp_path: Path) -> Iterator[Callable[..., Speech]]:
    services: list[Speech] = []

    def make(synth: FakeSynth, player: SilentPlayer) -> Speech:
        services.append(Speech(synth, player, tmp_path))
        return services[-1]

    yield make
    for service in services:
        assert service.close(5)


def lines(*texts: str, voice: str = "af_heart") -> tuple[SpeechLine, ...]:
    return tuple(
        resolve_line(script_chunk({"text": text, "voice": voice}), SpeechDefaults("bm_fable", 1.0, 0.0))
        for text in texts
    )


def script(*texts: str, voice: str = "af_heart") -> Script:
    return Script(lines(*texts, voice=voice), 0.0, tuple({"text": text, "voice": voice} for text in texts))


def record(directory: Path) -> dict:
    [path] = directory.glob("speech_*.json")
    return json.loads(path.read_text())


def finished(directory: Path) -> dict:
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        if (paths := list(directory.glob("speech_*.json"))) and "completed_at" in (data := record(directory)):
            return data
        time.sleep(0.01)
    pytest.fail(f"speech never finished: {[p.read_text() for p in paths]}")


def test_qwen_script_renders_fully_before_playback(tmp_path: Path, make_speech) -> None:
    synth = FakeSynth(lambda line: 1)
    player = SilentPlayer(lambda path, cancel: synth.rendered.append("played"))
    make_speech(synth, player).submit(script("Narrator", "Hello", voice="Ryan"))

    data = finished(tmp_path)

    assert synth.rendered == ["Narrator", "Hello", "played"]
    assert player.played == [data["audio_file"]]
    assert data["status"] == "completed"
    assert data["duration_seconds"] == 2


def test_kokoro_script_streams_and_keeps_the_request(tmp_path: Path, make_speech) -> None:
    player = SilentPlayer()
    make_speech(FakeSynth(lambda line: 3), player).submit(script("One", "Two"))

    data = finished(tmp_path)

    stem = Path(data["audio_file"]).stem
    assert player.played == [f"seg_{stem}_000.wav", f"seg_{stem}_001.wav"]
    assert data["status"] == "completed"
    assert data["lines"] == [{"text": "One", "voice": "af_heart"}, {"text": "Two", "voice": "af_heart"}]
    assert (tmp_path / data["audio_file"]).exists()
    assert not list(tmp_path.glob("seg_*"))


def test_streaming_buffers_past_a_short_heading_before_playback(tmp_path: Path, make_speech) -> None:
    synth = FakeSynth(lambda line: 1 if line.text == "Heading" else 5)
    player = SilentPlayer(lambda path, cancel: synth.rendered.append("played"))
    make_speech(synth, player).submit(script("Heading", "Body"))

    finished(tmp_path)

    assert synth.rendered[:3] == ["Heading", "Body", "played"]


def test_streaming_warns_and_continues_after_an_empty_segment(
    tmp_path: Path, make_speech, caplog: pytest.LogCaptureFixture,
) -> None:
    player = SilentPlayer()
    make_speech(FakeSynth(lambda line: 0 if line.text == "/sɛd/" else 1), player).submit(
        script("Before", "/sɛd/", "English spelling strikes again!"),
    )

    assert finished(tmp_path)["status"] == "completed"
    assert len(player.played) == 2
    assert "Skipping unrenderable speech segment '/sɛd/'" in caplog.text


def test_pronunciation_markdown_streams_past_ipa_table(tmp_path: Path, make_speech) -> None:
    markdown = """| Word | Expected | Actual | Rhymes With |
| --- | --- | --- | --- |
| said | /seɪd/ or /sæd/ | /sɛd/ | bed, red, head |
| says | /seɪz/ | /sɛz/ | fez, Pez |

English spelling strikes again!
"""
    synth = FakeSynth(lambda line: 1)
    texts = [chunk.text for chunk in narration_chunks(markdown)]
    make_speech(synth, SilentPlayer()).submit(script(*texts))

    assert finished(tmp_path)["status"] == "completed"
    assert synth.rendered == [
        "Word; Expected; Actual; Rhymes With",
        "said; /seɪd/ or /sæd/; /sɛd/; bed, red, head",
        "says; /seɪz/; /sɛz/; fez, Pez",
        "English spelling strikes again!",
    ]


def test_script_without_audio_fails(tmp_path: Path, make_speech) -> None:
    make_speech(FakeSynth(lambda line: 0), SilentPlayer()).submit(script("/sɛd/"))

    data = finished(tmp_path)

    assert data["status"] == "failed"
    assert data["error"] == "speech produced no audio"


def test_stream_plays_before_finish_and_renders_next_chunk_during_playback(tmp_path: Path, make_speech) -> None:
    first_playing, release_first = threading.Event(), threading.Event()
    synth = FakeSynth(lambda line: 0.01)

    def hold_first(path: Path, cancel: threading.Event) -> None:
        if not first_playing.is_set():
            first_playing.set()
            assert release_first.wait(5)

    service = make_speech(synth, SilentPlayer(hold_first))
    stream = service.open_stream().value
    try:
        assert stream.append(lines("First"), [{"text": "First"}]) == Ok(True)
        assert first_playing.wait(5), "playback waited for the whole reply"
        assert stream.append(lines("Second"), [{"text": "Second"}]) == Ok(True)
        deadline = time.monotonic() + 5
        while "Second" not in synth.rendered and time.monotonic() < deadline:
            time.sleep(0.01)
        assert "Second" in synth.rendered, "synthesis did not overlap playback"
        assert not stream.cancelled.is_set(), "appending cancelled the first paragraph"
        stream.finish()
    finally:
        release_first.set()

    data = finished(tmp_path)
    assert data["status"] == "completed"
    assert [line["text"] for line in data["lines"]] == ["First", "Second"]


def test_stopping_stream_wakes_waiting_renderer_and_rejects_future_lines(tmp_path: Path, make_speech) -> None:
    player = SilentPlayer()
    service = make_speech(FakeSynth(lambda line: 1), player)
    stream = service.open_stream().value
    deadline = time.monotonic() + 5
    while service.status().active != "stream" and time.monotonic() < deadline:
        time.sleep(0.01)

    assert service.stop()

    assert finished(tmp_path)["status"] == "cancelled"
    assert stream.append(lines("must never be spoken"), [{"text": "x"}]) == Ok(False)
    assert player.played == []


def test_a_stale_stream_cannot_stop_its_replacement(tmp_path: Path, make_speech) -> None:
    service = make_speech(FakeSynth(lambda line: 1), SilentPlayer())
    old = service.open_stream().value
    new = service.open_stream().value

    service.cancel_stream(old)

    assert old.cancelled.is_set()
    assert not new.cancelled.is_set()
    service.cancel_stream(new)
    assert new.cancelled.is_set()


def test_cancelling_a_stream_spares_one_opened_while_it_stops(
    tmp_path: Path, make_speech, monkeypatch: pytest.MonkeyPatch,
) -> None:
    service = make_speech(FakeSynth(lambda line: 1), SilentPlayer())
    old = service.open_stream().value
    replacing = threading.Event()
    replacements: list[speech.Stream] = []

    def replaced_first(original: Callable[..., object]) -> Callable[..., object]:
        """Open the replacement once, at whichever step follows the check for the current stream."""
        def step(*args: object) -> object:
            if not replacing.is_set():
                replacing.set()
                replacements.append(service.open_stream().value)
            return original(*args)
        return step

    with monkeypatch.context() as patched:
        patched.setattr(service, "stop", replaced_first(service.stop))
        patched.setattr(service, "_discard", replaced_first(service._discard))
        service.cancel_stream(old)

    [new] = replacements
    assert old.cancelled.is_set()
    assert not new.cancelled.is_set(), "the stale stream stopped its replacement"
    service.cancel_stream(new)


def test_a_failed_playback_is_the_last_error(tmp_path: Path, make_speech) -> None:
    broken = PlaybackFailed("no output device", RuntimeError("no output device"))

    class BrokenPlayer(SilentPlayer):
        def play(self, path: Path, cancel: threading.Event) -> Result[bool, PlaybackFailed]:
            return Err(broken)

    service = make_speech(FakeSynth(lambda line: 0.01), BrokenPlayer())
    service.submit(script("Hello"))

    assert finished(tmp_path)["error"] == "no output device"
    deadline = time.monotonic() + 5
    while service.status().last_error is None and time.monotonic() < deadline:
        time.sleep(0.01)
    assert service.status().last_error == broken


def test_stop_never_misses_a_job_being_taken(tmp_path: Path, make_speech) -> None:
    player = SilentPlayer()
    service = make_speech(FakeSynth(lambda line: 1), player)
    for _ in range(50):
        service.submit(script("Hello"))
        service.stop()
    deadline = time.monotonic() + 5
    while service.status().active and time.monotonic() < deadline:
        time.sleep(0.01)

    assert player.played == []
    assert {json.loads(path.read_text())["status"] for path in tmp_path.glob("speech_*.json")} == {"cancelled"}


def test_close_waits_for_the_worker_before_unloading(tmp_path: Path) -> None:
    rendering, release = threading.Event(), threading.Event()
    events: list[str] = []

    class SlowSynth(FakeSynth):
        def render(self, line: SpeechLine) -> Result[np.ndarray, NoAudio | SynthFailed]:
            rendering.set()
            assert release.wait(5)
            events.append("rendered")
            return super().render(line)

        def unload(self, engine: Engine | Literal["all"]) -> None:
            events.append("unloaded")

    service = Speech(SlowSynth(lambda line: 1), SilentPlayer(), tmp_path)
    service.submit(script("Hello"))
    assert rendering.wait(5)

    assert not service.close(0.05), "closed while a render was running"
    assert events == []
    release.set()
    assert service.close(5)
    assert events == ["rendered", "unloaded"]


def test_load_queues_behind_playback_and_unload_replaces_it(tmp_path: Path, make_speech) -> None:
    playing, release = threading.Event(), threading.Event()

    def hold(path: Path, cancel: threading.Event) -> None:
        playing.set()
        release.wait(5)

    synth = FakeSynth(lambda line: 1)
    service = make_speech(synth, SilentPlayer(hold))
    service.submit(script("Hello"))
    assert playing.wait(5)

    service.submit(Load("kokoro", "af_heart"))
    assert service.status().queued == 1
    service.submit(Unload("all"))
    release.set()

    assert finished(tmp_path)["status"] == "cancelled"
    deadline = time.monotonic() + 5
    while synth.unloaded != ["all"] and time.monotonic() < deadline:
        time.sleep(0.01)
    assert synth.unloaded == ["all"]


def test_socket_serves_the_mcp_commands_and_removes_itself(
    tmp_path: Path, make_speech, monkeypatch: pytest.MonkeyPatch,
) -> None:
    socket_path = Path("/tmp") / f"agyspeak-test-{uuid4().hex}.sock"
    player = SilentPlayer()
    server = SpeechSocket(make_speech(FakeSynth(lambda line: 1), player), socket_path)
    assert server.start() == Ok(None)
    monkeypatch.setenv(speech.SOCKET_ENV, str(socket_path))
    try:
        played = speech.request({"command": "play", "pause": 0.4, "lines": [
            {"text": "Hello there", "voice": "Ryan", "note": "kept"}, {"text": "Hej", "language": "sv"},
        ]})
        assert played.value["ok"] and played.value["engines"] == ["qwen", "kokoro-sv"]
        data = finished(tmp_path)
        assert data["lines"][0] == {"text": "Hello there", "voice": "Ryan", "note": "kept"}
        assert speech.request({"command": "play", "pause": 0.4, "lines": [{"voice": "Ryan"}]}).value == {
            "ok": False, "error": "each speech line needs a text",
        }
        assert speech.request({"command": "stop"}).value == {"ok": True, "stopped": False}
    finally:
        server.close()

    assert not socket_path.exists()
    assert not Ok.good(speech.request({"command": "stop"}))


def test_socket_drops_a_client_that_never_finishes_its_request(
    tmp_path: Path, make_speech, monkeypatch: pytest.MonkeyPatch,
) -> None:
    socket_path = Path("/tmp") / f"agyspeak-test-{uuid4().hex}.sock"
    monkeypatch.setattr(speech, "REQUEST_READ_SECONDS", 0.1)
    server = SpeechSocket(make_speech(FakeSynth(lambda line: 1), SilentPlayer()), socket_path)
    assert server.start() == Ok(None)
    monkeypatch.setenv(speech.SOCKET_ENV, str(socket_path))
    try:
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as stalled:
            stalled.connect(str(socket_path))
            stalled.sendall(b"{")
            assert speech.request({"command": "stop"}).value == {"ok": True, "stopped": False}
    finally:
        server.close()
    assert not socket_path.exists()


def test_speech_client_requires_harness(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv(speech.SOCKET_ENV, raising=False)

    assert speech.request({"command": "stop"}).error.message == "speech tools require a running agyspeak harness"
