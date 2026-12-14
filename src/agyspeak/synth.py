"""Speech records and the local engines that synthesise them: Kokoro, Swedish
Kokoro, Qwen3-TTS and macOS `say`.

A SpeechChunk is what a reply's markup or a speech tool asked for; resolving it
gives a SpeechLine, concrete enough to synthesise. Each engine owns the models
it loaded; Synth holds one of each and renders lines at RATE."""

from __future__ import annotations

import gc
import logging
import math
import os
import re
import subprocess
import tempfile
import threading
import warnings
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import TYPE_CHECKING, Literal, get_args

import numpy as np
import soundfile as sf

from agyspeak.result import Err, Ok, Result

if TYPE_CHECKING:  # the engines' libraries import slowly; each loads on first use
    from kokoro import KPipeline
    from kokoro_sv import SwedishKokoro as SwedishModel
    from mlx_audio.tts.models.qwen3_tts.qwen3_tts import Model as QwenModel

Engine = Literal["kokoro", "kokoro-sv", "qwen", "say"]
ENGINES: tuple[Engine, ...] = get_args(Engine)
ENGINE_NAMES: dict[Engine, str] = {"kokoro": "kokoro", "kokoro-sv": "Swedish Kokoro", "qwen": "qwen", "say": "say"}
# The engines that hold models in memory.
MODEL_ENGINES: tuple[Engine, ...] = ("kokoro", "kokoro-sv", "qwen")


def engine_named(name: str | None, among: Sequence[Engine]) -> Engine | None:
    """The engine of `among` called `name`, if there is one."""
    return next((engine for engine in among if engine == name), None)

RATE = 24_000  # every engine's audio is brought to Kokoro's rate
EDGE_SILENCE_THRESHOLD = 0.001
EDGE_SILENCE_KEEP_SECONDS = 0.04

KOKORO_REPO = "hexgrad/Kokoro-82M"
# Kokoro voice prefixes: a=American, b=British English; then f/m for gender.
KOKORO_LANGS = {"a": "American English", "b": "British English"}
DEFAULT_KOKORO_VOICE = "bm_fable"
# Qwen3-TTS via mlx-audio (Apple Silicon). 0.6B 8-bit fits alongside Kokoro in 8 GB RAM.
QWEN_REPO = "mlx-community/Qwen3-TTS-12Hz-0.6B-CustomVoice-8bit"
QWEN_SPEAKERS = ("Vivian", "Serena", "Uncle_Fu", "Dylan", "Eric", "Ryan", "Aiden", "Ono_Anna", "Sohee")
DEFAULT_QWEN_SPEAKER = "Ryan"
SWEDISH_VOICES = ('Alice', 'Elsa', 'Ebba', 'Stina', 'Greta', 'Klara',
                  'Björn', 'Lars', 'Nils', 'Anton', 'Oskar', 'Viktor')
SWEDISH_LANGUAGES = {"sv", "sv-SE", "Swedish", "swedish"}
DEFAULT_SWEDISH_VOICE = "Klara"
DEFAULT_SAY_VOICE = "Samantha"
SWEDISH_SAY_VOICE = "Alva"

SPEECH_FIELDS = ("voice", "language", "speed", "engine", "instruct")

_PRONUNCIATION = re.compile(
    r"(?<![\w/])/(?P<slash>[^/\n]+)/(?![\w/])"
    r"|(?<!\w)\[(?P<bracket>[^\[\]\n]+)\](?!\()"
)
_SINGLE_PHONEME_SPELLINGS = {
    "p": "puh", "b": "buh", "t": "tuh", "d": "duh", "k": "kuh", "g": "guh",
    "f": "fuh", "v": "vuh", "θ": "thuh", "ð": "thuh", "s": "suh", "z": "zuh",
    "ʃ": "shuh", "ʒ": "zhuh", "h": "huh", "m": "muh", "n": "nuh", "ŋ": "nguh",
    "l": "luh", "r": "ruh", "ɹ": "ruh", "j": "yuh", "w": "wuh",
    "i": "ee", "ɪ": "ih", "e": "ay", "ɛ": "eh", "æ": "ah", "ə": "uh", "ʌ": "uh",
    "ɑ": "ah", "ɒ": "aw", "ɔ": "aw", "ʊ": "ooh", "u": "oo", "ɜ": "ur", "ɚ": "er",
    "a": "ah", "o": "oh",
}


@dataclass(frozen=True)
class SpeechChunk:
    """What was asked for: None leaves a field to the engine's choice."""

    text: str
    pause_before: float | None
    language: str | None
    voice: str | None
    engine: str | None  # "auto" or one of ENGINES
    speed: float | None
    instruct: str | None


@dataclass(frozen=True)
class SpeechLine:
    """One line ready to synthesise."""

    text: str
    engine: Engine
    voice: str
    language: str
    speed: float
    instruct: str | None
    pause_before: float


@dataclass(frozen=True)
class SpeechDefaults:
    """What a source of speech uses for what its chunks leave open."""

    voice: str
    speed: float
    pause: float  # before every line but the first


def validate_options(options: Mapping) -> dict:
    """The speech options of a tag or script line; None values are left out."""
    result = {key: value for key, value in options.items() if value is not None}
    unknown = result.keys() - set(SPEECH_FIELDS)
    if unknown:
        raise ValueError(f"unknown speech attribute: {sorted(unknown)[0]}")
    if 'speed' in result:
        result['speed'] = float(result['speed'])
        if not math.isfinite(result['speed']) or not 0.5 <= result['speed'] <= 1.5:
            raise ValueError('speech speed must be between 0.5 and 1.5')
    if result.get('engine') not in (None, 'auto', *ENGINES):
        raise ValueError(f"unknown speech engine: {result['engine']}")
    for key in ('voice', 'language', 'instruct'):
        if key in result and (not isinstance(result[key], str) or not result[key].strip()):
            raise ValueError(f'speech {key} must be a non-empty string')
    return result


def script_chunk(line: object) -> SpeechChunk:
    """A line of a speech tool's script: {"text", "pause_before"} and the speech
    options; other keys are kept in history but have no effect."""
    if not isinstance(line, Mapping) or not isinstance(line.get("text"), str):
        raise ValueError("each speech line needs a text")
    options = validate_options({key: value for key, value in line.items() if key in SPEECH_FIELDS})
    pause = line.get("pause_before")
    return SpeechChunk(
        line["text"], None if pause is None else float(pause), options.get("language"), options.get("voice"),
        options.get("engine"), options.get("speed"), options.get("instruct"),
    )


def resolve_line(chunk: SpeechChunk, defaults: SpeechDefaults) -> SpeechLine:
    """Settle every choice a chunk left open."""
    voice = chunk.voice or (DEFAULT_SWEDISH_VOICE if chunk.language == "sv" else defaults.voice)
    swedish = chunk.language in SWEDISH_LANGUAGES
    engine = engine_named(chunk.engine, ENGINES)
    if engine is None:  # "auto", or left open
        engine = "kokoro-sv" if chunk.voice in SWEDISH_VOICES or swedish else (
            "qwen" if voice in QWEN_SPEAKERS else "kokoro"
        )
    match engine:
        case "kokoro-sv":
            voice = voice if voice in SWEDISH_VOICES else DEFAULT_SWEDISH_VOICE
        case "qwen":
            voice = voice if voice in QWEN_SPEAKERS else DEFAULT_QWEN_SPEAKER
        case "say" if not chunk.voice or "_" in voice or voice in QWEN_SPEAKERS or voice in SWEDISH_VOICES:
            voice = SWEDISH_SAY_VOICE if swedish else DEFAULT_SAY_VOICE
    return SpeechLine(
        chunk.text, engine, voice, chunk.language or "auto",
        float(chunk.speed if chunk.speed is not None else defaults.speed), chunk.instruct,
        max(0.0, chunk.pause_before if chunk.pause_before is not None else defaults.pause),
    )


@dataclass(frozen=True)
class NoAudio:
    """An engine rendered nothing for a line; the line is skipped."""

    message: str

    @property
    def cause(self) -> None:
        return None


@dataclass(frozen=True)
class SynthFailed:
    message: str
    cause: Exception


def _leave_cores_free() -> None:
    """Leave cores for audio playback and the rest of the machine while rendering."""
    import torch

    torch.set_num_threads(max(1, (os.cpu_count() or 2) - 2))


def _snapshot(repo: str) -> Path:
    """Local directory for a Hub repo: cached copy if complete, else download."""
    from huggingface_hub import snapshot_download

    try:
        return Path(snapshot_download(repo, local_files_only=True))
    except Exception:  # not cached yet, or incomplete
        return Path(snapshot_download(repo))


class _Models[M]:
    """Models built on demand, at most once each. Reading which are loaded
    never waits for one being built."""

    def __init__(self) -> None:
        self._models: dict[str, M] = {}
        self._building = threading.Lock()
        self._state = threading.Lock()

    def get(self, key: str, build: Callable[[], M]) -> M:
        with self._building:
            with self._state:
                model = self._models.get(key)
            if model is None:
                model = build()
                with self._state:
                    self._models[key] = model
            return model

    def keys(self) -> list[str]:
        with self._state:
            return sorted(self._models)

    def clear(self) -> None:
        with self._building:  # after a load in progress, not under it
            with self._state:
                self._models.clear()


class Kokoro:
    def __init__(self) -> None:
        self.models: _Models[KPipeline] = _Models()

    @staticmethod
    def voices() -> list[str]:
        """Locally available voice ids."""
        return sorted(path.stem for path in (_snapshot(KOKORO_REPO) / "voices").glob("*.pt"))

    def load(self, voice: str) -> KPipeline:
        """The pipeline for `voice`'s language, after checking the voice exists."""
        self._voice_files(voice)
        lang_code = voice[0] if voice[:1] in KOKORO_LANGS else "a"
        return self.models.get(lang_code, lambda: self._pipeline(lang_code))

    @staticmethod
    def _pipeline(lang_code: str) -> KPipeline:
        logging.getLogger("httpx").setLevel(logging.WARNING)
        _leave_cores_free()
        from kokoro import KModel, KPipeline  # slow import, keep it lazy

        snap = _snapshot(KOKORO_REPO)
        model = KModel(
            repo_id=KOKORO_REPO, config=str(snap / "config.json"), model=str(snap / "kokoro-v1_0.pth"),
        ).eval()
        return KPipeline(lang_code=lang_code, model=model, repo_id=KOKORO_REPO)

    @staticmethod
    def _voice_files(voice: str) -> str:
        """A voice id, or a blend like "af_heart+bf_emma", as its local voice files."""
        voices_dir = _snapshot(KOKORO_REPO) / "voices"
        paths = []
        for name in (v.strip() for v in voice.split("+")):
            path = voices_dir / f"{name}.pt"
            if not path.exists():
                raise ValueError(f"unknown voice {name!r}")
            paths.append(str(path))
        return ",".join(paths)

    def render(self, text: str, voice: str, speed: float) -> np.ndarray:
        pipeline = self.load(voice)
        chunks = [np.asarray(audio) for _, _, audio in pipeline(
            pronunciations(text), voice=self._voice_files(voice), speed=speed,
        )]
        return np.concatenate(chunks) if chunks else np.zeros(0, dtype=np.float32)


def pronunciations(text: str) -> str:
    """Phonetic notation as Kokoro's inline pronunciation syntax."""
    def replace(match: re.Match) -> str:
        bracketed = match.group("bracket")
        phonemes = (match.group("slash") or bracketed).strip()
        phonemes = phonemes.translate(str.maketrans("", "", "'’ˈˌ"))
        has_ipa_symbol = any(
            "ɐ" <= char <= "˿" or "̀" <= char <= "ͯ" or char in "æçðøħŋœβθχ"
            for char in phonemes
        )
        if bracketed is not None and not (phonemes in _SINGLE_PHONEME_SPELLINGS or has_ipa_symbol):
            return match.group(0)
        if phonemes in _SINGLE_PHONEME_SPELLINGS:
            return _SINGLE_PHONEME_SPELLINGS[phonemes]
        return f"[{phonemes}](/{phonemes}/)"

    return _PRONUNCIATION.sub(replace, text)


class SwedishKokoro:
    PHONEME_LIMIT = 510  # the model's context

    def __init__(self) -> None:
        self.models: _Models[SwedishModel] = _Models()

    def load(self) -> SwedishModel:
        import torch

        device = "mps" if torch.backends.mps.is_available() else ("cuda" if torch.cuda.is_available() else "cpu")
        return self.models.get(device, lambda: self._model(device))

    @staticmethod
    def _model(device: str) -> SwedishModel:
        # The pronunciation model uses this supported but experimental Torch API.
        warnings.filterwarnings(
            "ignore", message=r"The PyTorch API of nested tensors is in prototype stage.*",
            category=UserWarning, module=r"torch\.nn\.modules\.transformer$",
        )
        _leave_cores_free()
        from kokoro_sv import SwedishKokoro as Model

        model = Model(device=device)
        model.g2p.preserve_line_breaks = True
        return model

    def render(self, text: str, voice: str, speed: float) -> np.ndarray:
        """Keep phrasing intact, splitting only at the model's phoneme limit."""
        model = self.load()
        vocab = model.model.vocab

        def pieces(part: str) -> list[str]:
            ipa = model.g2p(part).replace("ʏ", "y")
            count = sum(vocab.get(char) is not None for char in ipa)
            if count <= self.PHONEME_LIMIT:
                return [part] if count else []
            boundaries = [m.end() for m in re.finditer(r"[.!?;:,—]\s+|\n+", part) if m.end() < len(part)]
            if not boundaries:
                boundaries = [m.end() for m in re.finditer(r"\s+", part) if m.end() < len(part)]
            if not boundaries:
                raise ValueError("Swedish speech contains a word exceeding the model context")
            middle = min(boundaries, key=lambda index: abs(index - len(part) / 2))
            return pieces(part[:middle]) + pieces(part[middle:])

        audio = [model.synthesize(part, voice=voice, speed=speed) for part in pieces(text)]
        return np.concatenate(audio) if audio else np.zeros(0, dtype=np.float32)


class Qwen:
    """Follows a free-text `instruct` ("whispering, conspiratorial"), which Kokoro cannot."""

    def __init__(self) -> None:
        self.models: _Models[QwenModel] = _Models()

    def load(self) -> QwenModel:
        return self.models.get(QWEN_REPO, self._model)

    @staticmethod
    def _model() -> QwenModel:
        register_qwen_config()
        from mlx_audio.tts.utils import load_model  # slow import, keep it lazy

        return load_model(str(_snapshot(QWEN_REPO)))

    def render(self, text: str, speaker: str, instruct: str | None, language: str) -> np.ndarray:
        rate = RATE
        chunks: list[np.ndarray] = []
        for result in self.load().generate_custom_voice(
            text, speaker=speaker, language=language, instruct=instruct or None,
        ):
            chunks.append(np.asarray(result.audio, dtype=np.float32))
            rate = int(getattr(result, "sample_rate", rate) or rate)
        return resample(np.concatenate(chunks), rate, RATE) if chunks else np.zeros(0, dtype=np.float32)


def register_qwen_config() -> None:
    """Teach AutoTokenizer the checkpoint's actual model type."""
    from transformers import AutoConfig, PreTrainedConfig

    class Qwen3TTSConfig(PreTrainedConfig):
        model_type = "qwen3_tts"

    try:
        AutoConfig.register(Qwen3TTSConfig.model_type, Qwen3TTSConfig)
    except ValueError as exc:
        if "already used" not in str(exc):
            raise


class Say:
    """macOS speech, rendered to samples so it mixes with the other engines."""

    @staticmethod
    def render(text: str, voice: str, speed: float) -> np.ndarray:
        with tempfile.TemporaryDirectory(prefix="agyspeak-say-") as directory:
            path = Path(directory) / "speech.wav"
            result = subprocess.run(
                ["say", "-v", voice, "-r", str(round(175 * speed)),
                 "-o", str(path), "--file-format=WAVE", "--data-format=LEI16@24000", "-f", "-"],
                input=text, capture_output=True, text=True,
            )
            if result.returncode:
                raise RuntimeError(result.stderr.strip() or f"say exited {result.returncode}")
            audio, rate = sf.read(path, dtype="float32")
        if audio.ndim > 1:
            audio = audio.mean(axis=1)
        return resample(audio, rate, RATE)

    @staticmethod
    def speak(text: str, voice: str, rate: int | None) -> None:
        """Speak right away, outside any queue."""
        argv = ["say", "-v", voice]
        if rate:
            argv += ["-r", str(rate)]
        argv.append(text)
        result = subprocess.run(argv, capture_output=True, text=True)
        if result.returncode != 0:
            raise RuntimeError(result.stderr.strip() or f"say exited {result.returncode}")


def resample(audio: np.ndarray, src: int, dst: int) -> np.ndarray:
    if src == dst:
        return audio
    n = int(round(len(audio) * dst / src))
    x_old = np.linspace(0.0, 1.0, num=len(audio), endpoint=False)
    x_new = np.linspace(0.0, 1.0, num=n, endpoint=False)
    return np.interp(x_new, x_old, audio).astype(np.float32)


def trim_edge_silence(audio: np.ndarray) -> np.ndarray:
    """Trim an engine's padding while keeping a short cushion."""
    active = np.flatnonzero(np.abs(audio) >= EDGE_SILENCE_THRESHOLD)
    if not len(active):
        return audio
    keep = int(RATE * EDGE_SILENCE_KEEP_SECONDS)
    start = max(0, int(active[0]) - keep)
    end = min(len(audio), int(active[-1]) + keep + 1)
    return audio[start:end]


class Synth:
    """One of each engine. Rendering a line, and loading a model, touch the
    model files and subprocesses: their failures come back as Err."""

    def __init__(self) -> None:
        self.kokoro = Kokoro()
        self.swedish = SwedishKokoro()
        self.qwen = Qwen()
        self.say = Say()

    def render(self, line: SpeechLine) -> Result[np.ndarray, NoAudio | SynthFailed]:
        try:
            audio = self._render(line)
        except Exception as exc:  # a model, its files or `say` failed
            return Err(SynthFailed(str(exc) or type(exc).__name__, exc))
        if not audio.size:
            return Err(NoAudio(f"{ENGINE_NAMES[line.engine]} produced no audio"))
        return Ok(trim_edge_silence(audio))

    def _render(self, line: SpeechLine) -> np.ndarray:
        match line.engine:
            case "kokoro":
                return self.kokoro.render(line.text, line.voice, line.speed)
            case "kokoro-sv":
                return self.swedish.render(line.text, line.voice, line.speed)
            case "say":
                return self.say.render(line.text, line.voice, line.speed)
            case "qwen":
                audio = self.qwen.render(line.text, line.voice, line.instruct, line.language)
                return audio if line.speed == 1.0 else resample(audio, int(RATE * line.speed), RATE)

    def load(self, engine: Engine, voice: str) -> Result[None, SynthFailed]:
        """Load an engine's model ahead of use; `voice` picks Kokoro's language."""
        try:
            match engine:
                case "kokoro":
                    self.kokoro.load(voice)
                case "kokoro-sv":
                    self.swedish.load()
                case "qwen":
                    self.qwen.load()
        except Exception as exc:  # a model or its files failed
            return Err(SynthFailed(str(exc) or type(exc).__name__, exc))
        return Ok(None)

    def unload(self, engine: Engine | Literal["all"]) -> None:
        if engine in ("all", "kokoro"):
            self.kokoro.models.clear()
        if engine in ("all", "kokoro-sv"):
            self.swedish.models.clear()
        if engine in ("all", "qwen"):
            self.qwen.models.clear()
        gc.collect()

    def loaded(self) -> dict[str, list[str]]:
        """The models in memory, by engine, without waiting for one being loaded."""
        return {"kokoro": self.kokoro.models.keys(), "qwen": self.qwen.models.keys(),
                "kokoro-sv": self.swedish.models.keys()}
