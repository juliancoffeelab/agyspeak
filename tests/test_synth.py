from types import SimpleNamespace

import numpy as np
import pytest

from agyspeak import synth
from agyspeak.result import Ok
from agyspeak.synth import Engine, SpeechChunk, SpeechDefaults, SpeechLine, Synth, resolve_line

DEFAULTS = SpeechDefaults("bm_fable", 1.0, 0.4)


def chunk(text: str, **options) -> SpeechChunk:
    return SpeechChunk(
        text, options.get("pause_before"), options.get("language"), options.get("voice"),
        options.get("engine"), options.get("speed"), options.get("instruct"),
    )


def line(text: str, engine: Engine, voice: str) -> SpeechLine:
    return SpeechLine(text, engine, voice, "auto", 1.0, None, 0.0)


def test_kokoro_inlines_pronunciations_without_splitting_the_sentence(monkeypatch: pytest.MonkeyPatch) -> None:
    calls: list[str] = []

    def pipeline(text: str, voice: str, speed: float):
        calls.append(text)
        yield text, "", np.array([1.0], dtype=np.float32)

    kokoro = synth.Kokoro()
    monkeypatch.setattr(kokoro, "load", lambda voice: pipeline)
    monkeypatch.setattr(synth.Kokoro, "_voice_files", staticmethod(lambda voice: "voice.pt"))

    kokoro.render(
        "It is /ðɪs/, not [d̪ɪs]. Say /t/, [ɪ], and [fiːəl]. "
        "Stress /'ʤʌmpɪŋz/ and [ˌkwɪk]. "
        "Keep [optional], this/that, and don't change prose.",
        "bm_fable", 1.0,
    )

    assert calls == [
        "It is [ðɪs](/ðɪs/), not [d̪ɪs](/d̪ɪs/). "
        "Say tuh, ih, and [fiːəl](/fiːəl/). "
        "Stress [ʤʌmpɪŋz](/ʤʌmpɪŋz/) and [kwɪk](/kwɪk/). "
        "Keep [optional], this/that, and don't change prose."
    ]


@pytest.mark.parametrize(("options", "engine", "voice"), [
    ({"voice": "Ryan"}, "qwen", "Ryan"),
    ({"voice": "Ryan", "engine": "auto"}, "qwen", "Ryan"),
    ({"voice": "af_heart"}, "kokoro", "af_heart"),
    ({"engine": "qwen"}, "qwen", synth.DEFAULT_QWEN_SPEAKER),
    ({"voice": "Lars"}, "kokoro-sv", "Lars"),
    ({"language": "sv"}, "kokoro-sv", "Klara"),
    ({"voice": "Alva", "language": "sv", "engine": "say"}, "say", "Alva"),
])
def test_engine_and_voice_follow_the_chunk(options: dict, engine: str, voice: str) -> None:
    resolved = resolve_line(chunk("Hello.", **options), DEFAULTS)

    assert (resolved.engine, resolved.voice) == (engine, voice)


def test_line_pause_overrides_default_and_cannot_be_negative() -> None:
    assert resolve_line(chunk("a"), DEFAULTS).pause_before == 0.4
    assert resolve_line(chunk("a", pause_before=0.2), DEFAULTS).pause_before == 0.2
    assert resolve_line(chunk("a", pause_before=-1.0), DEFAULTS).pause_before == 0.0


def test_qwen_line_passes_its_instruction_and_language(monkeypatch: pytest.MonkeyPatch) -> None:
    calls = []
    engines = Synth()
    monkeypatch.setattr(engines.qwen, "render", lambda *args: calls.append(args) or np.ones(2, dtype=np.float32))

    resolved = resolve_line(chunk("Careful now.", voice="Ryan", instruct="whispering", language="English"), DEFAULTS)

    assert Ok.good(engines.render(resolved))
    assert calls == [("Careful now.", "Ryan", "whispering", "English")]


def test_swedish_uses_native_voice(monkeypatch: pytest.MonkeyPatch) -> None:
    calls = []
    engines = Synth()
    monkeypatch.setattr(engines.swedish, "render", lambda *args: calls.append(args) or np.ones(2, dtype=np.float32))

    engines.render(resolve_line(chunk("bokstaven S", language="sv", speed=0.9), DEFAULTS))

    assert calls == [("bokstaven S", "Klara", 0.9)]


def test_swedish_context_split_keeps_all_text_and_adds_no_silence(monkeypatch: pytest.MonkeyPatch) -> None:
    calls = []

    def synthesize(text, **kwargs):
        calls.append((text, kwargs))
        assert len(text) <= 510
        return np.ones(3, dtype=np.float32)

    model = SimpleNamespace(
        g2p=lambda text: text, model=SimpleNamespace(vocab={c: 1 for c in "Hej. \n"}), synthesize=synthesize,
    )
    swedish = synth.SwedishKokoro()
    monkeypatch.setattr(swedish, "load", lambda: model)
    source = "Hej. " * 200

    result = swedish.render(source, "Lars", 0.9)

    assert "".join(text for text, _ in calls) == source
    assert all(opts == {"voice": "Lars", "speed": 0.9} for _, opts in calls)
    assert len(result) == 3 * len(calls)


def test_qwen_registers_specific_transformers_config() -> None:
    from transformers import AutoConfig

    synth.register_qwen_config()

    assert AutoConfig.for_model("qwen3_tts").model_type == "qwen3_tts"


def test_trims_only_edge_silence(monkeypatch: pytest.MonkeyPatch) -> None:
    keep = int(synth.RATE * synth.EDGE_SILENCE_KEEP_SECONDS)
    audio = np.concatenate([
        np.zeros(2000, dtype=np.float32), np.ones(100, dtype=np.float32), np.zeros(500, dtype=np.float32),
        np.ones(100, dtype=np.float32), np.zeros(2000, dtype=np.float32),
    ])
    engines = Synth()
    monkeypatch.setattr(engines.kokoro, "render", lambda text, voice, speed: audio)

    trimmed = engines.render(line("Hello", "kokoro", "bm_fable")).value

    assert len(trimmed) == 700 + 2 * keep
    assert np.count_nonzero(trimmed) == 200


def test_does_not_trim_an_entirely_silent_segment(monkeypatch: pytest.MonkeyPatch) -> None:
    audio = np.zeros(100, dtype=np.float32)
    engines = Synth()
    monkeypatch.setattr(engines.kokoro, "render", lambda text, voice, speed: audio)

    assert engines.render(line("Hello", "kokoro", "bm_fable")).value is audio


def test_loaded_models_do_not_wait_for_a_load_in_progress() -> None:
    import threading

    models = synth._Models()
    building, release = threading.Event(), threading.Event()

    def build() -> object:
        building.set()
        assert release.wait(5)
        return object()

    loader = threading.Thread(target=models.get, args=("a", build))
    loader.start()
    try:
        assert building.wait(5)
        assert models.keys() == []
    finally:
        release.set()
        loader.join()
    assert models.keys() == ["a"]
