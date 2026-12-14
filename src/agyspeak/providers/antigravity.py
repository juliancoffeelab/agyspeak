"""Voice chat through Google's official Antigravity ACP runtime."""

from __future__ import annotations

import base64
import json
import os
import shutil
import tempfile
import threading
import time
from collections.abc import Callable
from datetime import datetime
from pathlib import Path
from typing import ClassVar

import soundfile as sf

from agyspeak.providers.acp import AcpConnection, AcpError
from agyspeak.providers.acp_runtime import RUNTIME_BINARY
from agyspeak.providers.contract import (
    DEFAULT_VOICE_PROMPT, Attempt, AudioPart, AuthenticationRequired, Catalog, CatalogFailed, ChatEvent,
    Conversation, Failed, McpServer, Model, OnEvent, OnPermission, Selection, SelectionUnavailable,
    SendFailed, TextDelta, ToolProgress, Turn, preamble,
)
from agyspeak.result import Err, Ok, Result, catch

TURN_LOG_DIR = Path.home() / ".cache" / "agyspeak" / "turns"
AGY_WORKSPACE = Path.home() / ".cache" / "agyspeak" / "workspace"
ACP_DIAGNOSTIC_LOG = Path.home() / ".cache" / "agyspeak" / "acp.log"
# Keep each native-audio read small without lossy compression.
MODEL_AUDIO_SECONDS = 180
MODEL_AUDIO_BYTES = 12_000_000

DEFAULT_PREAMBLE = preamble(
    ", and you receive native audio attachments or a path to each recording. Listen to attached "
    "audio directly. For paths, open the recording with the native file-viewing tool "
    "(view_file, or read_file in some toolsets), which returns audio you can listen to."
)


def resolve_binary(requested: str | None) -> Result[str, Failed]:
    requested = requested or os.environ.get("AGYSPEAK_ACP_BINARY")
    if requested:
        found = shutil.which(str(Path(requested).expanduser()))
    else:
        found = shutil.which("agy_acp_server.par") or (
            str(RUNTIME_BINARY) if os.access(RUNTIME_BINARY, os.X_OK) else None
        )
    if not found:
        return Err(Failed(
            "Official Antigravity ACP runtime not found. Install it with "
            "`uv run python -m agyspeak.providers.acp_runtime` from the repository root, "
            "or set AGYSPEAK_ACP_BINARY to agy_acp_server.par.", None,
        ))
    return Ok(found)


def split_recording(path: Path) -> list[Path]:
    """Split long WAVs on sample boundaries; retain the full original."""
    if path.suffix.lower() != ".wav":
        return [path]
    with sf.SoundFile(path) as source:
        bytes_per_frame = source.channels * (2 if source.subtype == "PCM_16" else 8)
        frames_per_part = min(
            int(MODEL_AUDIO_SECONDS * source.samplerate),
            (MODEL_AUDIO_BYTES - 4096) // bytes_per_frame,
        )
        if source.frames <= frames_per_part:
            return [path]
        directory = path.parent / f"{path.stem}.parts"
        directory.mkdir(exist_ok=True)
        parts = []
        while source.tell() < source.frames:
            count = min(frames_per_part, source.frames - source.tell())
            target = directory / f"part-{len(parts) + 1:03d}.wav"
            if (target.exists() and target.stat().st_mtime_ns >= path.stat().st_mtime_ns
                    and sf.info(target).frames == count):
                source.seek(source.tell() + count)
            else:
                samples = source.read(count, dtype="float64", always_2d=True)
                sf.write(target, samples, source.samplerate, subtype=source.subtype)
            parts.append(target)
        return parts


def _select_values(options: list[dict]) -> list[str]:
    values = []
    for option in options:
        if "options" in option:
            values.extend(_select_values(option["options"]))
        elif "value" in option:
            values.append(option["value"])
    return values


def _tool(call: dict) -> ToolProgress:
    """A tool call as ACP describes it, with every update merged in."""
    arguments = call.get("rawInput") or {}
    if not isinstance(arguments, dict):
        arguments = {"input": arguments}
    return ToolProgress(call.get("toolCallId", ""), call.get("title", "tool"), arguments)


class AcpTurn:
    """Collects one session/prompt: its text, tool calls, usage and refusals."""

    def __init__(
        self, session_id: str, config: list[dict], own_tools: str, yolo: bool,
        on_event: OnEvent, on_permission: OnPermission,
    ):
        self.session_id = session_id
        self.config = config  # replaced when the agent reports new options
        self.response = ""
        self.usage: dict = {}
        self.denied: list[dict] = []
        self._own_tools = own_tools
        self._yolo = yolo
        self._on_event = on_event
        self._on_permission = on_permission
        # Tool details arrive across updates; a permission request may carry only the id.
        self._calls: dict[str, dict] = {}

    def notify(self, method: str, params: dict) -> None:
        if method != "session/update" or params.get("sessionId") != self.session_id:
            return
        update = params.get("update", {})
        kind = update.get("sessionUpdate")
        if kind == "agent_message_chunk":
            content = update.get("content", {})
            if content.get("type") == "text":
                delta = content.get("text", "")
                self.response += delta
                self._on_event(TextDelta(delta))
        elif kind in {"tool_call", "tool_call_update"}:
            call = self._calls.setdefault(update.get("toolCallId", ""), {})
            call.update(update)
            self._on_event(_tool(call))
        elif kind == "usage_update":
            self.usage = {"total_tokens": update.get("used", 0), **update}
        elif kind == "config_option_update":
            self.config = update.get("configOptions", self.config)

    def answer(self, method: str, params: dict) -> dict:
        if method != "session/request_permission":
            raise AcpError({"code": -32601, "message": "Client method not supported"})
        call = params.get("toolCall", {})
        call = {**self._calls.get(call.get("toolCallId"), {}), **call}
        mcp = (call.get("_meta") or {}).get("mcp")
        # agyspeak's own speech tools never need the user's approval.
        own = isinstance(mcp, dict) and mcp.get("server") == self._own_tools
        allow = params.get("sessionId") == self.session_id and (
            self._yolo or own or self._on_permission(_tool(call))
        )
        kind = "allow_once" if allow else "reject_once"
        option = next((o for o in params.get("options", []) if o.get("kind") == kind), None)
        if not option:
            allow = False
        if not allow:
            self.denied.append({"action": call.get("title", "tool"), **call})
        outcome = {"outcome": "selected", "optionId": option["optionId"]} if option else {"outcome": "cancelled"}
        return {"outcome": outcome}


class AgyClient:
    """One Antigravity ACP process and the session open on it."""

    name: ClassVar[str] = "antigravity"
    label: ClassVar[str] = "Antigravity"

    def __init__(
        self, binary: str, speech_tools: McpServer, preamble: str | None, yolo: bool,
        turn_timeout: float | None, on_force_stop: Callable[[], bool] | None,
    ):
        self._binary = binary
        self._speech_tools = speech_tools
        self._preamble = preamble
        self._yolo = yolo
        self._turn_timeout = turn_timeout
        self._on_force_stop = on_force_stop
        self._connection: AcpConnection | None = None
        self._capabilities: dict = {}
        self._open: str | None = None  # the session open on this process
        self._config: list[dict] = []  # its options, as last reported
        # A session opened for the catalog, never a conversation until a new
        # conversation's first send takes it; with its options.
        self._spare: tuple[str, list[dict]] | None = None
        # One ACP request at a time: a launch-time catalog() may overlap the first send.
        self._lock = threading.RLock()

    def __enter__(self) -> AgyClient:
        return self

    def __exit__(self, *_exc: object) -> None:
        self.close()

    def close(self) -> None:
        with self._lock:
            if self._connection:
                self._connection.close()
                self._connection = None
            self._open = None
            self._spare = None

    def _connect(self) -> AcpConnection:
        if self._connection and not self._connection.usable:
            self.close()
        if self._connection is None:
            AGY_WORKSPACE.mkdir(parents=True, exist_ok=True)
            self._connection = AcpConnection(self._binary, AGY_WORKSPACE, ACP_DIAGNOSTIC_LOG, self._on_force_stop)
            try:
                initialized = self._connection.request("initialize", {
                    "protocolVersion": 1, "clientCapabilities": {},
                    "clientInfo": {"name": "agyspeak", "version": "0.1.0"},
                }, 60, None)
                if initialized.get("protocolVersion") != 1:
                    raise RuntimeError("Antigravity ACP did not negotiate protocol v1")
                self._capabilities = initialized.get("agentCapabilities", {})
            except BaseException:
                self.close()
                raise
        return self._connection

    def _open_session(self, connection: AcpConnection, resume: str | None, on_event: OnEvent) -> str:
        """Open `resume`, or a new session; it becomes the one open here."""
        # Not eager: the tools stay behind call_mcp_tool and a schema file, so
        # models are less inclined to speak when nobody asked.
        tools = self._speech_tools
        params = {"cwd": str(AGY_WORKSPACE), "mcpServers": [{
            "name": tools.name, "command": tools.command, "args": list(tools.args),
            "env": [{"name": name, "value": value} for name, value in tools.env.items()],
        }]}
        if resume:
            capabilities = self._capabilities.get("sessionCapabilities", {})
            if "resume" in capabilities:
                method = "session/resume"
            elif self._capabilities.get("loadSession"):
                method = "session/load"
            else:
                raise RuntimeError("This ACP runtime cannot resume saved conversations")
            params["sessionId"] = resume
        else:
            method = "session/new"
        # No handler: loading a session may replay its history, which is not this turn.
        try:
            result = connection.request(method, params, 60, None)
        except AcpError as exc:
            if exc.code != -32000:  # ACP authentication required; never retry prompts.
                raise
            on_event(AuthenticationRequired(self.label))
            connection.request("authenticate", {"methodId": "oauth-personal"}, 300, None)
            result = connection.request(method, params, 60, None)
        self._open = resume or result["sessionId"]
        self._config = result.get("configOptions", [])
        return self._open

    def _session(self, connection: AcpConnection, conversation: Conversation, on_event: OnEvent) -> str:
        """The session this conversation's prompt goes to."""
        remote = conversation.remote_id
        if remote is not None and remote == self._open:
            return remote
        if remote is not None and conversation.prompted:
            return self._open_session(connection, remote, on_event)
        # A new conversation, or one bound to a session that never received a
        # prompt and is gone with its process: nothing remote is lost by
        # starting over, and resuming it isn't promised to work.
        if self._spare:
            (self._open, self._config), self._spare = self._spare, None
            return self._open
        return self._open_session(connection, None, on_event)

    def _option(self, category: str) -> dict:
        option = next((o for o in self._config if o.get("category") == category or o.get("id") == category), None)
        if option is None:
            raise RuntimeError(f"Antigravity ACP does not expose a {category} selector")
        return option

    def _configure(self, connection: AcpConnection, session: str, category: str, value: str) -> None:
        option = self._option(category)
        values = _select_values(option.get("options", []))
        if value not in values:
            raise ValueError(f"ACP {category} {value!r} is unavailable. Available: {', '.join(values)}")
        if option.get("currentValue") != value:
            result = connection.request("session/set_config_option", {
                "sessionId": session, "configId": option["id"], "value": value,
            }, 60, None)
            if "configOptions" in result:
                self._config = result["configOptions"]
            else:
                option["currentValue"] = value

    def _configure_selection(
        self, connection: AcpConnection, session: str, selection: Selection, on_event: OnEvent,
    ) -> Selection:
        """Apply the chosen model and effort; return what the session uses."""
        used = {}
        for name, category, wanted in (
            ("model", "model", selection.model), ("effort", "thought_level", selection.effort),
        ):
            option = self._option(category)
            if wanted in _select_values(option.get("options", [])):
                self._configure(connection, session, category, wanted)
            elif wanted is not None:
                on_event(SelectionUnavailable(name, wanted, option["currentValue"]))
            used[name] = self._option(category)["currentValue"]
        return Selection(selection.provider, used["model"], used["effort"])

    def catalog(self, resume: str | None, on_event: OnEvent) -> Result[Catalog, CatalogFailed]:
        """Models and thinking levels on offer, as the latest session reported
        them. Opens a session only when none has been opened yet; no inference."""
        return self._read_catalog(resume, on_event).map_err(lambda cause: CatalogFailed(self.label, cause))

    @catch(Exception)
    def _read_catalog(self, resume: str | None, on_event: OnEvent) -> Catalog:
        with self._lock:
            if not self._config:
                connection = self._connect()
                opened = self._open_session(connection, resume, on_event)
                if not resume:
                    self._spare = (opened, self._config)
            model, effort = self._option("model"), self._option("thought_level")
            efforts = tuple(_select_values(effort.get("options", [])))
            return Catalog(
                models=tuple(
                    Model(value, efforts, effort["currentValue"])
                    for value in _select_values(model.get("options", []))
                ),
                model=model["currentValue"],
            )

    @staticmethod
    def build_prompt(text: str, audio: Path | None) -> str:
        text = text.strip()
        if audio is None:
            return text
        if not text:
            text = DEFAULT_VOICE_PROMPT
        # Fallback for runtimes without native audio prompt capability.
        path = json.dumps(str(audio.resolve()), ensure_ascii=False)
        return (
            f"{text}\n\n"
            f"Audio recording: {path}\n"
            "For this recording, use the native file-viewing tool (view_file, or "
            "read_file in some toolsets) to open the file and listen to the "
            "returned native audio. This is an audio file, not text. Do not use "
            "shell commands, scripts, external transcription tools, or inspect "
            "the workspace. If the viewer cannot return audio, say so instead "
            "of guessing what was said."
        )

    def send(
        self, conversation: Conversation, text: str, audio: Path | None,
        on_event: OnEvent, on_permission: OnPermission,
    ) -> Result[Turn, SendFailed]:
        progress = Attempt(conversation)
        with self._lock:
            try:
                parts = split_recording(audio) if audio is not None and audio.is_file() else [audio]
                return Ok(self._send_parts(conversation, text, parts, on_event, on_permission, progress))
            except BaseException as exc:  # Ctrl-C included: the binding must reach the chat
                return Err(progress.failed(self.label, exc))

    def _send_parts(
        self, conversation: Conversation, text: str, parts: list[Path | None],
        on_event: OnEvent, on_permission: OnPermission, progress: Attempt,
    ) -> Turn:
        if len(parts) == 1:
            return self._send_once(conversation, text, parts[0], on_event, on_permission, progress)

        started = time.monotonic()
        request = text.strip() or DEFAULT_VOICE_PROMPT
        notes: tuple[str, ...] = ()
        for index, part in enumerate(parts, 1):
            on_event(AudioPart(index, len(parts), part))
            if index < len(parts):
                acknowledgment = f"Received part {index}/{len(parts)}."
                prompt = (
                    f"This is part {index}/{len(parts)} of one recording, in chronological order. "
                    f"The user's request for the full recording is: {request}\n"
                    "Listen and retain the content for the following parts. Do not answer yet; "
                    f"reply only with exactly: {acknowledgment}"
                )
            else:
                prompt = (
                    f"This is the final part {index}/{len(parts)} of the recording. "
                    "Listen, then answer the user's request using all parts in order:\n" + request
                )
            callback = on_event
            if index < len(parts):
                # Multipart acknowledgements are internal, not narration text.
                def callback(event: ChatEvent) -> None:
                    if not isinstance(event, TextDelta):
                        on_event(event)
            turn = self._send_once(conversation, prompt, part, callback, on_permission, progress)
            conversation = turn.conversation
            if index < len(parts) and turn.response.strip() != acknowledgment:
                notes = (f"Stopped at audio part {index}/{len(parts)}: no acknowledgment received.",)
                break
        return Turn(
            response=turn.response, status=turn.status, usage=turn.usage, denied_actions=turn.denied_actions,
            notes=turn.notes + notes, duration=time.monotonic() - started, log_path=turn.log_path,
            conversation=turn.conversation,
        )

    def _send_once(
        self, conversation: Conversation, text: str, audio: Path | None,
        on_event: OnEvent, on_permission: OnPermission, progress: Attempt,
    ) -> Turn:
        TURN_LOG_DIR.mkdir(parents=True, exist_ok=True)
        started = time.monotonic()
        with tempfile.NamedTemporaryFile(
            mode="w", encoding="utf-8", buffering=1,
            prefix=datetime.now().strftime("%Y%m%d-%H%M%S-"), suffix=".log",
            dir=TURN_LOG_DIR, delete=False,
        ) as raw_log:
            connection = self._connect()
            connection.log = raw_log
            try:
                session = self._session(connection, conversation, on_event)
                prompted = conversation.prompted and session == conversation.remote_id
                progress.bind(Conversation(conversation.selection, session, prompted))
                selection = self._configure_selection(connection, session, conversation.selection, on_event)
                progress.bind(Conversation(selection, session, prompted))
                self._configure(connection, session, "mode", "yolo" if self._yolo else "default")
                native_audio = audio is not None and self._capabilities.get("promptCapabilities", {}).get("audio", False)
                prompt = (text.strip() or DEFAULT_VOICE_PROMPT) if native_audio else self.build_prompt(text, audio)
                if self._preamble and not prompted:
                    prompt = f"{self._preamble}\n\n{prompt}"
                blocks = [{"type": "text", "text": prompt}]
                if native_audio:
                    mime = {
                        ".wav": "audio/wav", ".mp3": "audio/mpeg", ".m4a": "audio/mp4",
                        ".ogg": "audio/ogg", ".flac": "audio/flac",
                    }.get(audio.suffix.lower(), "application/octet-stream")
                    blocks.append({
                        "type": "audio", "mimeType": mime,
                        "data": base64.b64encode(audio.read_bytes()).decode("ascii"),
                    })
                collector = AcpTurn(
                    session, self._config, self._speech_tools.name, self._yolo, on_event, on_permission,
                )
                progress.submit()
                try:
                    result = connection.request("session/prompt", {
                        "sessionId": session, "prompt": blocks,
                    }, self._turn_timeout, collector)
                finally:
                    self._config = collector.config
            finally:
                connection.log = None
        return Turn(
            response=collector.response, status=result.get("stopReason", ""), usage=collector.usage,
            denied_actions=tuple(collector.denied), notes=(), duration=time.monotonic() - started,
            log_path=Path(raw_log.name), conversation=Conversation(selection, session, True),
        )
