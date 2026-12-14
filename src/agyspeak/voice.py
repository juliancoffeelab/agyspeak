"""Voice mode: narrating model replies, and the /speech commands, over Speech.

Each operation returns its message for the terminal as Ok, or why it failed as Err."""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from typing import Literal

from agyspeak.reply import StreamingSpeech, narration_chunks
from agyspeak.result import Err, Ok, Result
from agyspeak.speech import Load, Script, Speech, SpeechFailed, Stream, Unload
from agyspeak.synth import (
    DEFAULT_KOKORO_VOICE, DEFAULT_SWEDISH_VOICE, MODEL_ENGINES, Engine, Kokoro, SpeechChunk, SpeechDefaults,
    SpeechLine, engine_named, resolve_line,
)

VOICE_MODE_SPEED = 1.08
DEFAULT_VOICE = DEFAULT_KOKORO_VOICE
USAGE = (
    r"[yellow]usage:[/yellow] /speech status|stop|load \[kokoro \[voice]|kokoro-sv|qwen]"
    r"|unload \[kokoro|kokoro-sv|qwen|all]"
)


@dataclass(frozen=True)
class VoiceFailed:
    message: str
    cause: BaseException | None


def voices() -> list[str]:
    """The Kokoro voices available locally."""
    return Kokoro.voices()


class VoiceMode:
    def __init__(self, speech: Speech, voice: str, enabled: bool):
        self.speech = speech
        self.voice = voice
        self.enabled = enabled

    def toggle(self) -> Result[str, VoiceFailed]:
        if self.enabled:
            self.speech.submit(Unload("all"))
            self.enabled = False
            return Ok("[dim]voice mode off · speech model unloaded[/dim]")
        match self.speech.submit(Load("kokoro", self.voice)):
            case Err(failed):
                return Err(VoiceFailed(f"could not start voice mode: {failed.message}", failed.cause))
        self.enabled = True
        return Ok(f"[green]voice mode on[/green] · Kokoro [bold]{self.voice}[/bold]")

    def select(self, voice: str) -> Result[str, VoiceFailed]:
        if voice not in voices():
            return Err(VoiceFailed(f"unknown Kokoro voice {voice!r} (try /voices)", None))
        if self.enabled and not Ok.good(loaded := self.speech.submit(Load("kokoro", voice))):
            return Err(VoiceFailed(f"could not load {voice!r}: {loaded.error.message}", loaded.error.cause))
        self.voice = voice
        return Ok(f"voice: [bold]{voice}[/bold]")

    def narrate(self, markdown: str) -> Result[None, VoiceFailed]:
        """Read a whole reply aloud, replacing what is playing."""
        try:
            chunks = narration_chunks(markdown)
        except ValueError as malformed:
            return Err(_malformed(malformed))
        if not chunks:
            return Ok(None)
        lines, requested = self.speech_lines(chunks)
        return self.speech.submit(Script(lines, 0.0, requested)).map_err(_narration_failed)

    def speech_lines(self, chunks: Sequence[SpeechChunk]) -> tuple[tuple[SpeechLine, ...], tuple[dict, ...]]:
        """The lines to speak, and as speech history records them."""
        defaults = SpeechDefaults(self.voice, VOICE_MODE_SPEED, 0.0)
        requested = tuple(
            {
                "text": chunk.text,
                "voice": chunk.voice or (DEFAULT_SWEDISH_VOICE if chunk.language == "sv" else self.voice),
                "language": chunk.language,
                "engine": chunk.engine or "auto",
                "speed": chunk.speed if chunk.speed is not None else VOICE_MODE_SPEED,
                "instruct": chunk.instruct,
                "pause_before": chunk.pause_before,
            }
            for chunk in chunks
        )
        return tuple(resolve_line(chunk, defaults) for chunk in chunks), requested

    def command(self, arguments: str) -> Result[str, VoiceFailed]:
        """One /speech command."""
        parts = arguments.split()
        action = parts[0] if parts else "status"
        if action == "status":
            state = self.speech.status()
            loaded = state.loaded
            result = (
                f"speech: [bold]{state.active or 'idle'}[/bold] · queued {state.queued} · "
                f"kokoro {', '.join(loaded['kokoro']) or 'none'} · qwen {', '.join(loaded['qwen']) or 'none'} · "
                f"kokoro-sv {', '.join(loaded['kokoro-sv']) or 'none'}"
            )
            if state.last_error:
                result += f"\n[red]last error:[/red] {state.last_error.message}"
            return Ok(result)
        if action == "stop" and len(parts) == 1:
            return Ok("[dim]speech stopped[/dim]" if self.speech.stop() else "[dim]nothing was playing[/dim]")
        if action == "load" and len(parts) <= 3:
            name = parts[1] if len(parts) >= 2 else "kokoro"
            if (engine := engine_named(name, MODEL_ENGINES)) is None:
                return Err(VoiceFailed(f"speech command failed: unknown speech engine {name!r}", None))
            submitted = self.speech.submit(Load(engine, parts[2] if len(parts) == 3 else self.voice))
            return submitted.map(lambda _: f"[dim]loading {engine} in the background[/dim]").map_err(_command_failed)
        if action == "unload" and len(parts) <= 2:
            name = parts[1] if len(parts) == 2 else "all"
            target: Engine | Literal["all"] | None = "all" if name == "all" else engine_named(name, MODEL_ENGINES)
            if target is None:
                return Err(VoiceFailed(f"speech command failed: unknown speech engine {name!r}", None))
            submitted = self.speech.submit(Unload(target))
            return submitted.map(lambda _: f"[dim]unloading {target} in the background[/dim]").map_err(_command_failed)
        return Ok(USAGE)


def _narration_failed(failed: SpeechFailed) -> VoiceFailed:
    return VoiceFailed(f"could not narrate reply: {failed.message}", failed.cause)


def _malformed(exc: ValueError) -> VoiceFailed:
    return VoiceFailed(f"could not narrate reply: {exc}", exc)


def _command_failed(failed: SpeechFailed) -> VoiceFailed:
    return VoiceFailed(f"speech command failed: {failed.message}", failed.cause)


class ReplyNarration:
    """Feed one model turn to speech without replaying its completed prefix.
    The narration ends at its first failure, or once its stream was stopped
    or replaced: from then on nothing is parsed. The turn goes on."""

    def __init__(self, mode: VoiceMode):
        self.mode = mode
        self.parser = StreamingSpeech()
        self.stream: Stream | None = None  # None once the narration has ended
        self.failure: VoiceFailed | None = None
        if mode.enabled:
            match mode.speech.open_stream():
                case Ok(stream):
                    self.stream = stream
                case Err(failed):
                    self.failure = _narration_failed(failed)

    def feed(self, text: str) -> None:
        if self.stream:
            try:
                chunks = self.parser.feed(text)
            except ValueError as malformed:
                self._fail(_malformed(malformed))
                return
            self._append(chunks)

    def finish(self, response: str) -> Result[None, VoiceFailed]:
        if self.stream and not self.parser.source:
            self.feed(response)
        if self.stream:
            try:
                chunks = self.parser.finish()
            except ValueError as malformed:
                self._fail(_malformed(malformed))
            else:
                self._append(chunks)
        if self.stream:
            self.stream.finish()
        return Err(self.failure) if self.failure else Ok(None)

    def cancel(self) -> None:
        if self.stream:
            self.mode.speech.cancel_stream(self.stream)
            self.stream = None

    def _append(self, chunks: Sequence[SpeechChunk]) -> None:
        if (stream := self.stream) is None:
            return
        match stream.append(*self.mode.speech_lines(chunks)):
            case Ok(False):  # stopped or replaced
                self.stream = None
            case Err(failed):
                self._fail(_narration_failed(failed))

    def _fail(self, failure: VoiceFailed) -> None:
        self.failure = failure
        self.cancel()
