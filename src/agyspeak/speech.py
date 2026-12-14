"""The harness's speech service: one queue, one worker thread, one player.

The CLI calls Speech directly. The MCP tools process, which a provider may
restart between turns, reaches the same Speech through a Unix socket that takes
four commands: play, replay, stop and unload. Every script is kept as
speech_<id>.json, as it was requested, next to its audio."""

from __future__ import annotations

import json
import logging
import os
import queue
import socket
import subprocess
import sys
import tempfile
import threading
import wave
from collections import deque
from collections.abc import Iterable, Iterator, Mapping, Sequence
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from typing import Literal, Protocol

import numpy as np
import soundfile as sf

from agyspeak.result import Err, Ok, Result, catch
from agyspeak.synth import (
    DEFAULT_KOKORO_VOICE, RATE, SPEECH_FIELDS, Engine, NoAudio, SpeechDefaults, SpeechLine, Synth, SynthFailed,
    resolve_line, script_chunk, validate_options,
)

SPEECH_DIR = Path.home() / ".cache" / "agyspeak" / "speech"
WORDS_PER_SECOND = 2.6  # rough Kokoro pace at speed 1.0, for the estimate we return
STREAM_START_BUFFER_SECONDS = 5.0
# A tools process sends its request as soon as it connects; one that stalls is
# dropped well within the client's own wait, so the next request is answered.
REQUEST_READ_SECONDS = 1.0
REQUEST_SECONDS = 2.0
SOCKET_ENV = "AGYSPEAK_SPEECH_SOCKET"
MCP_SERVER = "agyspeak"

log = logging.getLogger(__name__)


def mcp_launch(socket_path: Path) -> tuple[str, list[str], dict[str, str]]:
    """The command, arguments and environment a provider runs agyspeak's MCP
    server with, so its speech tools reach this harness's service."""
    return sys.executable, ["-m", "agyspeak.mcp_server"], {SOCKET_ENV: str(socket_path)}


@dataclass(frozen=True)
class SpeechFailed:
    message: str
    cause: BaseException | None


def _failed(exc: Exception) -> SpeechFailed:
    return SpeechFailed(str(exc) or type(exc).__name__, exc)


# Requests and jobs

@dataclass(frozen=True)
class Script:
    lines: tuple[SpeechLine, ...]
    pause: float
    requested: tuple[Mapping, ...]  # the lines as asked for, kept in history


@dataclass(frozen=True)
class Replay:
    path: Path


@dataclass(frozen=True)
class Load:
    engine: Engine
    voice: str  # picks Kokoro's language


@dataclass(frozen=True)
class Unload:
    engine: Engine | Literal["all"]


@dataclass(frozen=True)
class PlayScript:
    script: Script
    record: Record


@dataclass(frozen=True)
class PlayStream:
    stream: Stream


Job = PlayScript | PlayStream | Replay | Load | Unload
JOB_KINDS = {PlayScript: "script", PlayStream: "stream", Replay: "replay", Load: "load", Unload: "unload"}


def estimate_seconds(lines: Sequence[SpeechLine]) -> float:
    duration = 0.0
    for index, line in enumerate(lines):
        duration += len(line.text.split()) / (WORDS_PER_SECOND * max(0.1, line.speed))
        if index:
            duration += line.pause_before
    return duration


# History

class Record:
    """One request's speech_<id>.json. Every write to it goes through here."""

    def __init__(self, path: Path, data: dict):
        self.path = path
        self._data = data
        self._lock = threading.Lock()

    @staticmethod
    @catch(OSError)
    def create(directory: Path, requested: Sequence[Mapping], pause: float, estimate: float) -> Record:
        directory.mkdir(parents=True, exist_ok=True)
        created = datetime.now()
        request_id = created.strftime("%Y%m%d-%H%M%S-%f")
        path = directory / f"speech_{request_id}.json"
        record = Record(path, {
            "id": request_id,
            "created_at": created.astimezone().isoformat(),
            "status": "queued",
            "audio_file": path.with_suffix(".wav").name,
            "estimated_seconds": estimate,
            "lines": [dict(line) for line in requested],
            "pause": pause,
        })
        record._write()
        return record

    @property
    def audio(self) -> Path:
        return self.path.with_suffix(".wav")

    @catch(OSError)
    def append(self, requested: Sequence[Mapping]) -> None:
        with self._lock:
            self._data["lines"].extend(dict(line) for line in requested)
            self._write()

    @catch(OSError)
    def mark(self, status: str) -> None:
        with self._lock:
            self._data["status"] = status
            self._write()

    @catch(OSError, wave.Error, EOFError)
    def finish(self, status: str, error: str | None) -> None:
        with self._lock:
            self._data["status"] = status
            self._data["completed_at"] = datetime.now().astimezone().isoformat()
            if error:
                self._data["error"] = error
            elif self.audio.exists():
                with wave.open(str(self.audio), "rb") as audio:
                    self._data["duration_seconds"] = audio.getnframes() / audio.getframerate()
            self._write()

    def _write(self) -> None:
        """Replace the file whole, so a reader never sees it half written."""
        temporary = None
        try:
            with tempfile.NamedTemporaryFile(
                mode="w", encoding="utf-8", dir=self.path.parent, prefix=".speech-", delete=False,
            ) as output:
                temporary = Path(output.name)
                output.write(json.dumps(self._data, indent=2) + "\n")
                output.flush()
                os.fsync(output.fileno())
            os.replace(temporary, self.path)
        finally:
            if temporary:
                temporary.unlink(missing_ok=True)


class Stream:
    """One reply's narration, appended to as the reply arrives. Once stopped,
    replaced or finished it takes no more lines."""

    def __init__(self, record: Record):
        self.record = record
        self.cancelled = threading.Event()
        self.appended = 0
        self._lines: queue.SimpleQueue[SpeechLine | None] = queue.SimpleQueue()
        self._lock = threading.Lock()
        self._accepting = True

    def append(self, lines: Sequence[SpeechLine], requested: Sequence[Mapping]) -> Result[bool, SpeechFailed]:
        """Ok(False) once the stream takes no more lines."""
        with self._lock:
            if not self._accepting:
                return Ok(False)
            if not lines:
                return Ok(True)
            if not Ok.good(written := self.record.append(requested)):
                return Err(_failed(written.error))
            for line in lines:
                self._lines.put(line)
            self.appended += len(lines)
            return Ok(True)

    def finish(self) -> None:
        """No more lines: what was appended still plays."""
        with self._lock:
            if self._accepting:
                self._accepting = False
                self._lines.put(None)

    def cancel(self) -> None:
        with self._lock:
            self.cancelled.set()
            if self._accepting:
                self._accepting = False
                self._lines.put(None)

    def __iter__(self) -> Iterator[SpeechLine]:
        while (line := self._lines.get()) is not None and not self.cancelled.is_set():
            yield line


# Playback

@dataclass(frozen=True)
class PlaybackFailed:
    message: str
    cause: Exception


class Afplay:
    """Plays a file through macOS afplay, stopping early when cancelled."""

    @staticmethod
    def play(path: Path, cancel: threading.Event) -> Result[bool, PlaybackFailed]:
        """Ok(True) when played to the end, Ok(False) when cancelled."""
        if cancel.is_set():
            return Ok(False)
        process = subprocess.Popen(["afplay", str(path)])
        while process.poll() is None:
            if cancel.wait(0.1):
                process.terminate()
                process.wait()
                return Ok(False)
        if process.returncode:
            failed = subprocess.CalledProcessError(process.returncode, process.args)
            return Err(PlaybackFailed(str(failed), failed))
        return Ok(True)


class Player(Protocol):
    """What plays audio files: Afplay, or a silent stand-in."""

    def play(self, path: Path, cancel: threading.Event) -> Result[bool, PlaybackFailed]: ...


JobFailed = SynthFailed | NoAudio | PlaybackFailed | SpeechFailed
Outcome = Result[bool, JobFailed]  # Ok(False): cancelled


def _save(path: Path, audio: np.ndarray) -> Result[None, SpeechFailed]:
    return catch(OSError, RuntimeError)(sf.write)(path, audio, RATE, subtype="PCM_16").map_err(_failed)


@dataclass(frozen=True)
class Status:
    active: str | None  # the kind of job running
    queued: int
    loaded: dict[str, list[str]]
    last_error: JobFailed | None


class Speech:
    """Owns the queue, the one worker thread that renders and plays, and what
    it plays with. Load queues behind other work; every other job replaces it."""

    def __init__(self, synth: Synth, player: Player, directory: Path):
        self.synth = synth
        self.player = player
        self.directory = directory
        self._lock = threading.Condition()
        self._pending: deque[Job] = deque()
        self._active: tuple[Job, threading.Event] | None = None
        self._stream: Stream | None = None
        self._last_error: JobFailed | None = None
        self._closed = False
        self._worker = threading.Thread(target=self._run, name="speech", daemon=True)
        self._worker.start()

    def submit(self, request: Script | Replay | Load | Unload) -> Result[None, SpeechFailed]:
        job: Job
        if isinstance(request, Script):
            created = Record.create(self.directory, request.requested, request.pause, estimate_seconds(request.lines))
            if not Ok.good(created):
                return Err(_failed(created.error))
            job = PlayScript(request, created.value)
        else:
            job = request
        return self._queue(job, replace=not isinstance(job, Load))

    def open_stream(self) -> Result[Stream, SpeechFailed]:
        """A stream for one reply; it replaces whatever is playing."""
        created = Record.create(self.directory, (), 0.0, 0.0)
        if not Ok.good(created):
            return Err(_failed(created.error))
        stream = Stream(created.value)
        return self._queue(PlayStream(stream), replace=True).map(lambda _: stream)

    def cancel_stream(self, stream: Stream) -> None:
        """Stop a reply's narration. Everything stops only while it is still
        the current stream; a stale one cannot stop its replacement."""
        with self._lock:
            dropped = self._clear()[0] if stream is self._stream else [stream]
        self._discard(dropped)

    def stop(self) -> bool:
        """Cancel queued and running speech; loaded models stay. True if there was any."""
        with self._lock:
            dropped, stopped = self._clear()
        self._discard(dropped)
        return stopped or bool(dropped)

    def status(self) -> Status:
        with self._lock:
            active = JOB_KINDS[type(self._active[0])] if self._active else None
            queued, last_error = len(self._pending), self._last_error
        return Status(active, queued, self.synth.loaded(), last_error)

    def close(self, timeout: float) -> bool:
        """Take no more work, stop, and wait for the worker before releasing
        models. False if a render is still stuck after `timeout`: its models
        stay with it until the process exits."""
        with self._lock:
            self._closed = True
            dropped, _ = self._clear()
            self._lock.notify_all()
        self._discard(dropped)
        self._worker.join(timeout)
        if self._worker.is_alive():
            return False
        self.synth.unload("all")
        return True

    def _queue(self, job: Job, replace: bool) -> Result[None, SpeechFailed]:
        with self._lock:
            if self._closed:
                dropped: list[Job | Stream] = [job]
            else:
                dropped = self._clear()[0] if replace else []
                self._pending.append(job)
                if isinstance(job, PlayStream):
                    self._stream = job.stream
                self._lock.notify_all()
        self._discard(dropped)
        if dropped and dropped[-1] is job:
            return Err(SpeechFailed("the speech service is closed", None))
        return Ok(None)

    def _clear(self) -> tuple[list[Job | Stream], bool]:
        """Under the lock: cancel the running job and take the queued ones,
        to be discarded outside it."""
        stopped = self._active is not None
        if self._active:
            self._active[1].set()
        dropped: list[Job | Stream] = list(self._pending)
        self._pending.clear()
        if self._stream is not None:
            dropped.append(self._stream)
            self._stream = None
        return dropped, stopped

    @staticmethod
    def _discard(dropped: Iterable[Job | Stream]) -> None:
        for item in dropped:
            match item:
                case Stream() as stream:
                    stream.cancel()
                case PlayStream(stream):
                    stream.cancel()
                    stream.record.finish("cancelled", None)
                case PlayScript(_, record):
                    record.finish("cancelled", None)

    def _run(self) -> None:
        while True:
            with self._lock:
                while not self._pending and not self._closed:
                    self._lock.wait()
                if not self._pending:
                    return
                # Taking a job and publishing it as active is one step, so a
                # stop always finds it.
                job = self._pending.popleft()
                cancel = job.stream.cancelled if isinstance(job, PlayStream) else threading.Event()
                self._active = (job, cancel)
                self._last_error = None
            try:
                failure = self._perform(job, cancel)
            except Exception as exc:  # the worker outlives any one job
                failure = _failed(exc)
            with self._lock:
                self._active = None
                if isinstance(job, PlayStream) and job.stream is self._stream:
                    self._stream = None
                if failure is not None:
                    self._last_error = failure

    def _perform(self, job: Job, cancel: threading.Event) -> JobFailed | None:
        match job:
            case Load(engine, voice):
                match self.synth.load(engine, voice):
                    case Err(unloaded):
                        return unloaded
            case Unload(engine):
                self.synth.unload(engine)
            case Replay(path):
                match self.player.play(path, cancel):
                    case Err(unplayed):
                        return unplayed
            case PlayScript(script, record):
                record.mark("rendering")
                if not script.lines:
                    outcome: Outcome = Err(SpeechFailed("no lines to narrate", None))
                elif any(line.engine == "qwen" for line in script.lines):
                    outcome = self._buffered(script.lines, cancel, record.audio)
                else:
                    outcome = self._streamed(script.lines, cancel, record.audio, STREAM_START_BUFFER_SECONDS)
                return self._finish(record, outcome, cancel, quiet_empty=False)
            case PlayStream(stream):
                stream.record.mark("rendering")
                outcome = self._streamed(stream, cancel, stream.record.audio, 0.0)
                return self._finish(stream.record, outcome, cancel, quiet_empty=not stream.appended)
        return None

    @staticmethod
    def _finish(record: Record, outcome: Outcome, cancel: threading.Event, quiet_empty: bool) -> JobFailed | None:
        """Record how the job ended; returns what made it fail. A record that
        can't be written is the failure only when nothing else failed."""
        failure: JobFailed | None = None
        match outcome:
            case _ if cancel.is_set() or outcome == Ok(False):
                status = "cancelled"
            case Err(NoAudio()) if quiet_empty:
                status = "completed"
            case Err(failed):
                status, failure = "failed", failed
            case _:
                status = "completed"
        match record.finish(status, failure.message if failure else None):
            case Err(unwritten) if failure is None:
                return _failed(unwritten)
            case Err(unwritten):
                log.warning("could not record %s: %s", record.path.name, unwritten, exc_info=unwritten)
        return failure

    def _segments(self, lines: Iterable[SpeechLine], cancel: threading.Event) -> Iterator[Result[np.ndarray, SynthFailed]]:
        """Each line's audio, with its pause before it unless it is the first
        heard; lines that render to nothing are skipped."""
        heard = False
        for line in lines:
            if cancel.is_set():
                return
            match self.synth.render(line):
                case Ok(audio):
                    if heard:
                        audio = np.concatenate([np.zeros(int(RATE * line.pause_before), dtype=np.float32), audio])
                    heard = True
                    yield Ok(audio)
                case Err(NoAudio() as skipped):
                    log.warning("Skipping unrenderable speech segment %r: %s", line.text[:80], skipped.message)
                case Err(SynthFailed() as failed):
                    yield Err(failed)
                    return

    def _buffered(self, lines: Iterable[SpeechLine], cancel: threading.Event, wav: Path) -> Outcome:
        """Render everything, then play: Qwen renders slower than it speaks."""
        parts = []
        for segment in self._segments(lines, cancel):
            if not Ok.good(segment):
                return segment
            parts.append(segment.value)
        if cancel.is_set():
            return Ok(False)
        if not parts:
            return Err(NoAudio("speech produced no audio"))
        return _save(wav, np.concatenate(parts)).and_then(lambda _: self.player.play(wav, cancel))

    def _streamed(self, lines: Iterable[SpeechLine], cancel: threading.Event, wav: Path, start_buffer: float) -> Outcome:
        """Play each line while later ones render, once `start_buffer` seconds
        are ready. Each segment is its own file and afplay process, so
        rendering in this process can't starve the audio output."""
        ready: queue.SimpleQueue[Result[tuple[np.ndarray, Path], SynthFailed | SpeechFailed] | None] = queue.SimpleQueue()

        def render() -> None:
            try:
                for index, segment in enumerate(self._segments(lines, cancel)):
                    if not Ok.good(segment):
                        ready.put(segment)
                        return
                    part = wav.with_name(f"seg_{wav.stem}_{index:03d}.wav")
                    if not Ok.good(saved := _save(part, segment.value)):
                        ready.put(saved)
                        return
                    ready.put(Ok((segment.value, part)))
            except Exception as exc:  # the playback loop reports it
                ready.put(Err(_failed(exc)))
            finally:
                ready.put(None)

        renderer = threading.Thread(target=render, name="speech-render", daemon=True)
        renderer.start()
        parts: list[np.ndarray] = []
        buffered: list[tuple[np.ndarray, Path]] = []
        finished = False
        try:
            # A heading can be much shorter than the line rendered behind it.
            while sum(len(audio) for audio, _ in buffered) / RATE < start_buffer:
                item = ready.get()
                if item is None:
                    finished = True
                    break
                if not Ok.good(item):
                    return item
                buffered.append(item.value)
            while buffered or not finished:
                if buffered:
                    audio, part = buffered.pop(0)
                else:
                    item = ready.get()
                    if item is None:
                        finished = True
                        continue
                    if not Ok.good(item):
                        return item
                    audio, part = item.value
                if cancel.is_set():
                    return Ok(False)
                parts.append(audio)
                match self.player.play(part, cancel):
                    case Ok(False):
                        return Ok(False)
                    case Err() as failed:
                        return failed
        finally:
            renderer.join()
            for part in wav.parent.glob(f"seg_{wav.stem}_*.wav"):
                part.unlink(missing_ok=True)
        if cancel.is_set():
            return Ok(False)
        if not parts:
            return Err(NoAudio("speech produced no audio"))
        return _save(wav, np.concatenate(parts)).map(lambda _: True)


def local_speech(directory: Path) -> Speech:
    """Speech on this machine's engines and speakers."""
    return Speech(Synth(), Afplay(), directory)


# The socket for the MCP tools process

TOOL_VOICE = DEFAULT_KOKORO_VOICE
TOOL_SPEED = 1.0


def tool_script(lines: object, pause: object) -> Script:
    """A speech tool's script: each line {"text", "pause_before"} and the
    speech options. Raises ValueError for what can't be spoken."""
    if not isinstance(lines, list):
        raise ValueError("lines must be a list")
    if not isinstance(pause, int | float):
        raise ValueError("pause must be a number")
    defaults = SpeechDefaults(TOOL_VOICE, TOOL_SPEED, float(pause))
    chunks = [script_chunk(line) for line in lines]
    requested = tuple(
        {**line, **validate_options({key: value for key, value in line.items() if key in SPEECH_FIELDS})}
        for line in lines
    )
    return Script(tuple(resolve_line(chunk, defaults) for chunk in chunks), defaults.pause, requested)


class SpeechSocket:
    """The Unix socket the MCP tools process reaches Speech through."""

    def __init__(self, speech: Speech, path: Path):
        self.speech = speech
        self.path = path
        self._closing = threading.Event()
        self._thread: threading.Thread | None = None

    @catch(OSError)
    def start(self) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.path.unlink(missing_ok=True)
        server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        try:
            server.bind(str(self.path))
            os.chmod(self.path, 0o600)
            server.listen()
            server.settimeout(0.2)
        except OSError:
            server.close()
            raise
        self._thread = threading.Thread(target=self._serve, args=(server,), name="speech-socket", daemon=True)
        self._thread.start()

    def close(self) -> None:
        self._closing.set()
        if self._thread:
            self._thread.join()
        self.path.unlink(missing_ok=True)

    def _serve(self, server: socket.socket) -> None:
        with server:
            while not self._closing.is_set():
                try:
                    connection, _ = server.accept()
                except TimeoutError:
                    continue
                with connection:
                    connection.settimeout(REQUEST_READ_SECONDS)
                    try:
                        received = connection.makefile().readline()
                    except TimeoutError:
                        continue  # a client that never finishes its request is dropped
                    try:
                        reply = self._handle(json.loads(received))
                    except Exception as exc:  # a bad request is answered, never fatal
                        reply = {"ok": False, "error": str(exc) or type(exc).__name__}
                    try:
                        connection.sendall(json.dumps(reply).encode())
                    except OSError:
                        pass  # the client went away

    def _handle(self, payload: dict) -> dict:
        match payload.get("command"):
            case "play":
                script = tool_script(payload.get("lines"), payload.get("pause"))
                return self._submitted(self.speech.submit(script), {
                    "seconds": estimate_seconds(script.lines), "engines": [line.engine for line in script.lines],
                })
            case "replay":
                return self._submitted(self.speech.submit(Replay(Path(payload["path"]))), {})
            case "stop":
                return {"ok": True, "stopped": self.speech.stop()}
            case "unload":
                return self._submitted(self.speech.submit(Unload("all")), {})
        return {"ok": False, "error": "unknown command"}

    @staticmethod
    def _submitted(result: Result[None, SpeechFailed], details: dict) -> dict:
        match result:
            case Ok(_):
                return {"ok": True, **details}
            case Err(failed):
                return {"ok": False, "error": failed.message}


@dataclass(frozen=True)
class Unavailable:
    """The MCP tools process has no harness to reach."""

    message: str
    cause: BaseException | None


def request(payload: dict) -> Result[dict, Unavailable]:
    """Send one command to the harness named by SOCKET_ENV."""
    target = os.environ.get(SOCKET_ENV)
    if not target:
        return Err(Unavailable("speech tools require a running agyspeak harness", None))
    try:
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
            client.settimeout(REQUEST_SECONDS)
            client.connect(target)
            client.sendall(json.dumps(payload).encode() + b"\n")
            data = b""
            while chunk := client.recv(4096):
                data += chunk
        return Ok(json.loads(data))
    except (OSError, ValueError) as exc:
        return Err(Unavailable("the agyspeak speech service is unavailable", exc))
