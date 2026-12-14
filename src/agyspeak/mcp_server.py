"""MCP server exposing AGSpeak's local speech tools to the chat providers.

agyspeak passes it to every Antigravity session and Codex thread it opens, with
the harness's speech socket in the server's environment (see speech.mcp_launch).

Audio is rendered and played by the parent agyspeak harness because the agent may
restart this MCP server between turns.
"""

from __future__ import annotations

import json
import wave
from datetime import datetime
from pathlib import Path

from mcp.server.mcpserver import MCPServer

from agyspeak.audio import RECORDINGS_DIR
from agyspeak.result import Err, Ok
from agyspeak.speech import SPEECH_DIR, request
from agyspeak.synth import DEFAULT_KOKORO_VOICE, DEFAULT_SAY_VOICE, Say

server = MCPServer("agyspeak")


def _reason(text: str) -> str:
    if any(k in text for k in ("404", "Entry Not Found", "local cache")):
        return "unknown voice"
    return text.splitlines()[0] if text else "unknown error"


def _harness(payload: dict) -> dict:
    """The harness's answer; an unreachable harness answers as a refusal."""
    match request(payload):
        case Ok(response):
            return response
        case Err(unavailable):
            return {"ok": False, "error": unavailable.message, "unavailable": True}


@server.tool()
def speak(
    text: str,
    voice: str = DEFAULT_KOKORO_VOICE,
    speed: float = 1.0,
    engine: str = "auto",
    instruct: str | None = None,
    language: str = "auto",
) -> str:
    """Read text aloud on the user's machine with a local neural TTS voice.

    Only call this when the user explicitly asks to hear something spoken
    (for example "say that", "read it back", "pronounce this"). Never call it
    on your own initiative, and do not read out your whole reply unless asked.

    Swedish voice names (Klara, Viktor, Elsa, Lars, Alice, Ebba, Stina, Greta,
    Björn, Nils, Anton, Oskar) select local Swedish Kokoro with line-break phrasing.
    Kokoro (voices like af_heart) is fast and clear; intonation
    comes only from punctuation. Qwen (speakers Ryan, Vivian, Serena, Dylan,
    Eric, Aiden, Uncle_Fu, Ono_Anna, Sohee) renders several times slower than
    playback, but follows a free-text `instruct` such as "whispering,
    conspiratorial" or "barely holding back laughter". It speaks Chinese,
    Japanese, Korean, German, French, Russian, Portuguese, Spanish and Italian
    as well as English. Pick Qwen for a short line that needs emotion, a style,
    or another language. Use Kokoro for ordinary speech and longer passages.
    Playback starts in the background and this returns at once; do not call
    again to "retry" unless the user asks.

    Args:
        text: The exact text to speak. Keep it short, a phrase or a sentence or two.
        voice: Kokoro voice id (see narrate) or a Qwen speaker name. For engine
            "say" a macOS voice name.
        speed: Playback speed multiplier, 0.5 (slow, for learners) to 1.5.
        engine: "auto" (from the voice name), "kokoro", "kokoro-sv", "qwen", or "say"
            (macOS built-in, instant, robotic).
        instruct: Qwen only. Free-text emotion or style direction.
        language: Swedish selects kokoro-sv; otherwise Qwen only. Language name such as "Japanese", or "auto".
    """
    if engine == "say":
        say_voice = voice if "_" not in voice else DEFAULT_SAY_VOICE
        _harness({"command": "stop"})
        try:
            Say.speak(text, say_voice, int(175 * speed) if speed != 1.0 else None)
        except (OSError, RuntimeError) as exc:  # report to the model instead of crashing the server
            return f"speak failed ({engine}/{voice}): {_reason(str(exc))}"
        return f"spoke {len(text.split())} words with say/{say_voice}"
    line = {"text": text, "voice": voice, "speed": speed, "instruct": instruct, "language": language}
    if engine != "auto":
        line["engine"] = engine
    response = _harness({"command": "play", "lines": [line], "pause": 0.4})
    if not response.get("ok"):
        return f"speak failed ({engine}/{voice}): {_reason(response.get('error', ''))}"
    used = response["engines"][0]
    return f"speaking {len(text.split())} words with {used}/{voice}, about {response['seconds']:.0f}s"


@server.tool()
def narrate(lines: list[dict], pause: float = 0.4) -> str:
    """Read a multi-voice script aloud as one continuous performance.

    Use this instead of repeated speak() calls whenever the user asks for a
    story, dialogue, or anything with more than one speaker or line. A
    Kokoro-only script starts after its first line renders, then renders later
    lines during playback. A script containing Qwen renders completely before
    playback, which avoids pauses between lines. This tool still returns
    immediately; Qwen audio may start much later. Do not call it again to
    "retry". Starting a new narration stops the previous one. Same rule as
    speak: only when the user explicitly asks to hear it.

    Args:
        lines: Ordered segments, each {"text": str, "voice": str, "speed": float,
            "engine": str, "instruct": str, "language": str}. Only text is
            required; keep the same voice for the same character throughout.
            Kokoro voice ids:
            prefix a=American, b=British; then f=female, m=male. Good ones:
            af_heart, af_bella, am_michael, bf_emma, bm_george, bm_lewis; blend
            two with "+", e.g. "af_heart+bf_emma". A Qwen speaker name (Ryan,
            Vivian, Serena, Dylan, Eric, Aiden, Uncle_Fu, Ono_Anna, Sohee)
            selects the slower Qwen engine, which honours "instruct" (emotion
            or style) and "language" for that line. Mixing engines within one
            script is fine. Any Qwen line makes the whole script render before
            playback, so use Qwen for the few lines that need emotion, not for
            the narrator.
        pause: Silence between lines in seconds.
    """
    response = _harness({"command": "play", "lines": lines, "pause": pause})
    if not response.get("ok"):
        return f"narrate failed: {_reason(response.get('error', ''))}"
    voices = sorted({str(line.get("voice") or DEFAULT_KOKORO_VOICE) for line in lines})
    return (
        f"narrating {len(lines)} lines with voices {', '.join(voices)}; "
        f"playback runs in the background for about {response['seconds']:.0f}s"
    )


@server.tool()
def stop_speaking() -> str:
    """Stop any speech or narration currently playing. Call when the user asks
    to stop, pause, or be quiet. Models remain loaded. If a line is currently
    rendering, it finishes silently before the harness accepts more speech."""
    return "stopped" if _harness({"command": "stop"}).get("stopped") else "nothing was playing"


@server.tool()
def list_audio(kind: str = "all", limit: int = 10) -> str:
    """List recent microphone recordings and generated speech in agyspeak's cache.

    Call when the user asks what audio is available, or before replaying an
    older item. `kind` is "all", "recording", or "speech". Returns newest first.
    """
    try:
        return json.dumps(cached_audio(kind, limit, RECORDINGS_DIR, SPEECH_DIR), ensure_ascii=False)
    except ValueError as exc:
        return f"list audio failed: {_reason(str(exc))}"


@server.tool()
def replay_audio(kind: str, audio_id: str = "latest") -> str:
    """Replay saved agyspeak audio on the user's machine.

    Only call when the user explicitly asks to hear a recording or generated
    speech. `kind` is "recording" or "speech". Use an id from list_audio(), or
    "latest". Playback runs in the background and replaces current speech.
    """
    try:
        path = resolve_audio(kind, audio_id, RECORDINGS_DIR, SPEECH_DIR)
    except ValueError as exc:
        return f"replay failed: {_reason(str(exc))}"
    response = _harness({"command": "replay", "path": str(path)})
    if not response.get("ok"):
        return f"replay failed: {_reason(response.get('error', ''))}"
    return f"replaying {kind}/{audio_id}"


@server.tool()
def unload_speech() -> str:
    """Stop speech and unload all speech models from memory.

    Call only when the user asks to unload, shut down, or free speech-model
    memory. The harness remains available, so a later speech call reloads it.
    """
    response = _harness({"command": "unload"})
    if response.get("ok"):
        return "speech models queued for unloading"
    if response.get("unavailable"):
        return "speech service was not running"
    return f"unload failed: {_reason(response.get('error', ''))}"


# The audio cache

def _duration(path: Path) -> float | None:
    try:
        with wave.open(str(path), "rb") as wav:
            return round(wav.getnframes() / wav.getframerate(), 2)
    except (OSError, EOFError, wave.Error, ZeroDivisionError):
        return None


def cached_audio(kind: str, limit: int, recordings: Path, speech: Path) -> list[dict]:
    if kind not in {"all", "recording", "speech"}:
        raise ValueError("kind must be all, recording, or speech")
    entries: list[dict] = []
    if kind in {"all", "recording"}:
        for path in recordings.glob("clip_*.wav"):
            entries.append(
                {
                    "kind": "recording",
                    "id": path.stem.removeprefix("clip_"),
                    "created_at": datetime.fromtimestamp(path.stat().st_mtime)
                    .astimezone()
                    .isoformat(),
                    "duration_seconds": _duration(path),
                }
            )
    if kind in {"all", "speech"}:
        for path in speech.glob("speech_*.json"):
            try:
                metadata = json.loads(path.read_text())
            except (OSError, json.JSONDecodeError):
                continue
            entries.append(
                {
                    "kind": "speech",
                    "id": metadata.get("id", path.stem.removeprefix("speech_")),
                    "created_at": metadata.get("created_at"),
                    "duration_seconds": metadata.get("duration_seconds"),
                    "status": metadata.get("status", "unknown"),
                    "voices": sorted(
                        {
                            str(line.get("voice") or DEFAULT_KOKORO_VOICE)
                            for line in metadata.get("lines", [])
                        }
                    ),
                }
            )
    entries.sort(key=lambda entry: entry.get("created_at") or "", reverse=True)
    return entries[: max(1, min(limit, 50))]


def resolve_audio(kind: str, audio_id: str, recordings: Path, speech: Path) -> Path:
    if kind == "recording":
        root = recordings
        if audio_id == "latest":
            path = root / "latest.wav"
        else:
            stem = audio_id if audio_id.startswith("clip_") else f"clip_{audio_id}"
            path = root / f"{stem}.wav"
    elif kind == "speech":
        root = speech
        if audio_id == "latest":
            candidates = []
            for metadata_path in root.glob("speech_*.json"):
                try:
                    metadata = json.loads(metadata_path.read_text())
                except (OSError, json.JSONDecodeError):
                    continue
                audio_path = metadata_path.with_suffix(".wav")
                if metadata.get("status") == "completed" and audio_path.exists():
                    candidates.append(audio_path)
            candidates.sort(key=lambda item: item.stat().st_mtime)
            if not candidates:
                raise ValueError("no generated speech found")
            path = candidates[-1]
        else:
            stem = audio_id if audio_id.startswith("speech_") else f"speech_{audio_id}"
            path = root / f"{stem}.wav"
    else:
        raise ValueError("kind must be recording or speech")

    try:
        resolved = path.resolve(strict=True)
    except OSError as exc:
        raise ValueError(f"audio not found: {kind}/{audio_id}") from exc
    if resolved.parent != root.resolve():
        raise ValueError("audio id points outside the agyspeak cache")
    return resolved


def main() -> None:
    server.run()


if __name__ == "__main__":
    main()
