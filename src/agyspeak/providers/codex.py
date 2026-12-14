"""Voice chat through OpenAI's Codex app server, kept in agyspeak's own Codex home."""

from __future__ import annotations

import json
import os
import queue
import shutil
import signal
import subprocess
import tempfile
import threading
import time
import webbrowser
from collections.abc import Callable
from datetime import datetime
from pathlib import Path
from typing import ClassVar, TextIO

from agyspeak.providers.contract import (
    DEFAULT_VOICE_PROMPT, Attempt, AuthenticationRequired, Catalog, CatalogFailed, Conversation, Failed, McpServer,
    Model, OnEvent, OnPermission, SendFailed, TextDelta, ToolProgress, Turn, preamble, settle,
)
from agyspeak.result import Err, Ok, Result, catch

# Its own home keeps the user's Codex instructions, MCP servers and history out
# of these conversations; it also holds a separate sign-in.
CODEX_HOME = Path.home() / ".cache" / "agyspeak" / "codex"
CODEX_WORKSPACE = Path.home() / ".cache" / "agyspeak" / "workspace"
CODEX_DIAGNOSTIC_LOG = Path.home() / ".cache" / "agyspeak" / "codex.log"
TURN_LOG_DIR = Path.home() / ".cache" / "agyspeak" / "turns"

DEFAULT_PREAMBLE = preamble(", attached as native audio. Listen to them directly.")

APPROVALS = {"item/commandExecution/requestApproval", "item/fileChange/requestApproval"}
# Codex asks before running an MCP tool through an elicitation of this kind.
MCP_TOOL_APPROVAL = "mcp_tool_call"


def resolve_binary(requested: str) -> Result[str, Failed]:
    found = shutil.which(requested)
    return Ok(found) if found else Err(Failed("Codex CLI not found; install it to use Codex models.", None))


class CodexError(RuntimeError):
    """The app server refused a request; the connection itself is still good."""


class AppServer:
    """One `codex app-server` process exchanging JSON lines."""

    def __init__(self, binary: str, home: Path, cwd: Path, diagnostic_log: Path):
        for directory in (home, cwd, diagnostic_log.parent):
            directory.mkdir(parents=True, exist_ok=True)
        with diagnostic_log.open("ab") as diagnostics:
            self.process = subprocess.Popen(
                [binary, "app-server"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=diagnostics,
                cwd=cwd, env={**os.environ, "CODEX_HOME": str(home)}, text=True, start_new_session=True,
            )
        self.log: TextIO | None = None
        self.sequence = 0
        self.messages: queue.Queue[str | None] = queue.Queue()
        threading.Thread(target=self._read, daemon=True).start()

    def _read(self) -> None:
        for line in self.process.stdout:
            self.messages.put(line)
        self.messages.put(None)

    @property
    def usable(self) -> bool:
        return self.process.poll() is None

    def write(self, message: dict) -> None:
        try:
            self.process.stdin.write(json.dumps(message) + "\n")
            self.process.stdin.flush()
        except (BrokenPipeError, ValueError) as exc:
            raise RuntimeError(f"Codex app server exited. Details: {CODEX_DIAGNOSTIC_LOG}") from exc

    def receive(self, deadline: float | None) -> dict:
        remaining = deadline - time.monotonic() if deadline is not None else None
        try:
            if remaining is not None and remaining <= 0:
                raise queue.Empty
            line = self.messages.get(timeout=remaining)
        except queue.Empty:
            raise TimeoutError("Codex app server timed out") from None
        if line is None:
            raise RuntimeError(f"Codex app server exited. Details: {CODEX_DIAGNOSTIC_LOG}")
        if self.log:
            self.log.write(line)
        try:
            return json.loads(line)
        except json.JSONDecodeError as exc:
            raise RuntimeError("Invalid JSON from Codex app server") from exc

    def request(self, method: str, params: dict, timeout: float, on_message: Callable[[dict], None]) -> dict:
        """Send a request and return its result; other messages that arrive
        meanwhile go to on_message."""
        self.sequence += 1
        request_id = self.sequence
        self.write({"id": request_id, "method": method, "params": params})
        deadline = time.monotonic() + timeout
        while True:
            message = self.receive(deadline)
            if message.get("id") == request_id and "method" not in message:
                if "error" in message:
                    raise CodexError(message["error"].get("message", f"{method} failed"))
                return message.get("result") or {}
            on_message(message)

    def close(self) -> None:
        try:
            self.process.stdin.close()
        except (BrokenPipeError, ValueError):
            pass
        for sig in (None, signal.SIGTERM, signal.SIGKILL):
            if sig is not None:
                try:
                    os.killpg(self.process.pid, sig)
                except ProcessLookupError:
                    break
            try:
                self.process.wait(timeout=3)
                break
            except subprocess.TimeoutExpired:
                continue


def _tool(item: dict) -> ToolProgress:
    if item.get("command"):
        return ToolProgress(item.get("id", ""), "shell", {"CommandLine": item["command"]})
    details = {k: item[k] for k in ("server", "tool", "query", "path", "arguments") if item.get(k)}
    return ToolProgress(item.get("id", ""), item.get("type", "tool"), details)


class CodexTurn:
    """Collects one turn on a thread: its text, tool calls, usage and refusals."""

    def __init__(self, thread: str, own_tools: str, yolo: bool, on_event: OnEvent, on_permission: OnPermission):
        self.thread = thread
        self.response = ""
        self.status = ""
        self.error = ""
        self.usage: dict = {}
        self.denied: list[dict] = []
        self.done = False
        self._own_tools = own_tools
        self._yolo = yolo
        self._on_event = on_event
        self._on_permission = on_permission
        self._items: dict[str, dict] = {}
        self._streamed: set[str] = set()  # messages whose text arrives as deltas

    def _emit(self, delta: str) -> None:
        self.response += delta
        self._on_event(TextDelta(delta))

    def _allow(self, call: ToolProgress, own: bool) -> bool:
        allow = self._yolo or own or self._on_permission(call)
        if not allow:
            self.denied.append({"action": call.title, **call.arguments})
        return allow

    def answer(self, method: str, params: dict) -> dict:
        """The reply to the app server's request: a result, or an error."""
        if method in APPROVALS and params.get("threadId") == self.thread:
            call = _tool(self._items.get(params.get("itemId"), {"id": params.get("itemId", ""), **params}))
            return {"result": {"decision": "accept" if self._allow(call, False) else "decline"}}
        if (
            method == "mcpServer/elicitation/request" and params.get("threadId") == self.thread
            and (meta := params.get("_meta") or {}).get("codex_approval_kind") == MCP_TOOL_APPROVAL
        ):
            call = ToolProgress("", f"{params.get('serverName')}_{meta.get('tool_name')}", meta.get("tool_params") or {})
            # agyspeak's own speech tools never need the user's approval.
            allowed = self._allow(call, params.get("serverName") == self._own_tools)
            return {"result": {"action": "accept", "content": {}} if allowed else {"action": "decline"}}
        return {"error": {"code": -32601, "message": "Client method not supported"}}

    def notify(self, method: str, params: dict) -> None:
        if params.get("threadId") != self.thread:
            return
        item = params.get("item") or {}
        if method == "item/agentMessage/delta":
            self._streamed.add(params["itemId"])
            self._emit(params["delta"])
        elif method == "item/started":
            self._items[item.get("id", "")] = item
            if item.get("type") == "agentMessage":
                if self.response:
                    self._emit("\n\n")
            elif item.get("type") not in {"userMessage", "reasoning"}:
                self._on_event(_tool(item))
        elif method == "item/completed":
            if item.get("type") == "agentMessage" and item.get("id") not in self._streamed:
                self._emit(item.get("text", ""))
        elif method == "thread/tokenUsage/updated":
            self.usage = {"total_tokens": params["tokenUsage"]["total"]["totalTokens"]}
        elif method == "error":
            self.error = (params.get("error") or {}).get("message", "")
        elif method == "turn/completed":
            finished = params.get("turn") or {}
            self.status = finished.get("status", "")
            if self.status == "failed":
                self.error = (finished.get("error") or {}).get("message") or self.error
            self.done = True


def _ignore(message: dict) -> None:
    pass


class CodexClient:
    """One Codex app server and the thread open on it."""

    name: ClassVar[str] = "codex"
    label: ClassVar[str] = "Codex"

    def __init__(
        self, binary: str, speech_tools: McpServer, preamble: str | None, yolo: bool,
        turn_timeout: float | None,
    ):
        self._binary = binary
        self._speech_tools = speech_tools
        self._preamble = preamble
        # Approves every request to run something outside the read-only sandbox.
        self._yolo = yolo
        self._turn_timeout = turn_timeout
        self._server: AppServer | None = None
        self._open: str | None = None  # the thread open on this server
        self._catalog: Catalog | None = None
        # One request at a time: a launch-time catalog() may overlap the first send.
        self._lock = threading.RLock()

    def __enter__(self) -> CodexClient:
        return self

    def __exit__(self, *_exc: object) -> None:
        self.close()

    def close(self) -> None:
        with self._lock:
            if self._server:
                self._server.close()
                self._server = None
            self._open = None

    def _connect(self) -> AppServer:
        if self._server and not self._server.usable:
            self.close()
        if self._server is None:
            server = AppServer(self._binary, CODEX_HOME, CODEX_WORKSPACE, CODEX_DIAGNOSTIC_LOG)
            try:
                server.request("initialize", {
                    "clientInfo": {"name": "agyspeak", "title": "agyspeak", "version": "0.1.0"},
                    "capabilities": None,
                }, 60, _ignore)
                server.write({"method": "initialized"})
            except BaseException:
                server.close()
                raise
            self._server = server
        return self._server

    def _sign_in(self, server: AppServer, on_event: OnEvent) -> None:
        if self._open or server.request("account/read", {"refreshToken": False}, 60, _ignore).get("account"):
            return
        on_event(AuthenticationRequired(self.label))
        outcome: dict = {}

        def completed(message: dict) -> None:
            if message.get("method") == "account/login/completed":
                outcome.update(message["params"])

        login = server.request("account/login/start", {"type": "chatgpt"}, 60, completed)
        webbrowser.open(login["authUrl"])
        deadline = time.monotonic() + 300
        while not outcome:
            completed(server.receive(deadline))
        if not outcome.get("success"):
            raise RuntimeError(f"Codex sign-in failed: {outcome.get('error') or 'no reason given'}")

    def catalog(self, resume: str | None, on_event: OnEvent) -> Result[Catalog, CatalogFailed]:
        """Models that take recordings; asked once, without inference or signing in."""
        return self._read_catalog().map_err(lambda cause: CatalogFailed(self.label, cause))

    @catch(Exception)
    def _read_catalog(self) -> Catalog:
        with self._lock:
            if self._catalog is None:
                server = self._connect()
                listed: list[dict] = []
                cursor = None
                while True:
                    page = server.request("model/list", {"cursor": cursor}, 60, _ignore)
                    listed.extend(m for m in page.get("data", []) if "audio" in m["inputModalities"])
                    cursor = page.get("nextCursor")
                    if not cursor:
                        break
                if not listed:
                    raise RuntimeError("Codex offers no model that takes audio")
                self._catalog = Catalog(
                    models=tuple(
                        Model(
                            m["model"],
                            tuple(e["reasoningEffort"] for e in m["supportedReasoningEfforts"]),
                            m["defaultReasoningEffort"],
                        )
                        for m in listed
                    ),
                    model=next((m for m in listed if m.get("isDefault")), listed[0])["model"],
                )
            return self._catalog

    def _thread(self, server: AppServer, conversation: Conversation) -> str:
        """The thread this conversation's turn goes to; it becomes the one open here."""
        remote = conversation.remote_id
        if remote is not None and remote == self._open:
            return remote
        tools = self._speech_tools
        params = {
            "cwd": str(CODEX_WORKSPACE), "sandbox": "read-only", "approvalPolicy": "untrusted",
            # Per thread, so the user's own Codex config is never touched.
            "config": {"mcp_servers": {tools.name: {
                "command": tools.command, "args": list(tools.args), "env": dict(tools.env),
            }}},
        }
        if remote is not None and conversation.prompted:
            server.request("thread/resume", {**params, "threadId": remote}, 60, _ignore)
            self._open = remote
        else:
            # A thread without a started turn has no rollout to resume from:
            # one left by an earlier process is replaced, losing nothing.
            self._open = server.request("thread/start", params, 60, _ignore)["thread"]["id"]
        return self._open

    def send(
        self, conversation: Conversation, text: str, audio: Path | None,
        on_event: OnEvent, on_permission: OnPermission,
    ) -> Result[Turn, SendFailed]:
        progress = Attempt(conversation)
        with self._lock:
            try:
                return Ok(self._send(conversation, text, audio, on_event, on_permission, progress))
            except BaseException as exc:  # Ctrl-C included: the binding must reach the chat
                return Err(progress.failed(self.label, exc))

    def _send(
        self, conversation: Conversation, text: str, audio: Path | None,
        on_event: OnEvent, on_permission: OnPermission, progress: Attempt,
    ) -> Turn:
        TURN_LOG_DIR.mkdir(parents=True, exist_ok=True)
        started = time.monotonic()
        selection, notices = settle(conversation.selection, self._read_catalog().or_raise())
        for notice in notices:
            on_event(notice)

        with tempfile.NamedTemporaryFile(
            mode="w", encoding="utf-8", buffering=1,
            prefix=datetime.now().strftime("%Y%m%d-%H%M%S-"), suffix=".log",
            dir=TURN_LOG_DIR, delete=False,
        ) as raw_log:
            server = self._connect()
            server.log = raw_log
            turn_id = None
            try:
                self._sign_in(server, on_event)
                thread = self._thread(server, conversation)
                prompted = conversation.prompted and thread == conversation.remote_id
                progress.bind(Conversation(selection, thread, prompted))
                collector = CodexTurn(thread, self._speech_tools.name, self._yolo, on_event, on_permission)

                def handle(message: dict) -> None:
                    method, params = message.get("method"), message.get("params") or {}
                    if "id" in message:
                        server.write({"id": message["id"], **collector.answer(method, params)})
                    else:
                        collector.notify(method, params)

                prompt = text.strip() or (DEFAULT_VOICE_PROMPT if audio is not None else "")
                if self._preamble and not prompted:
                    prompt = f"{self._preamble}\n\n{prompt}"
                content = [{"type": "text", "text": prompt, "text_elements": []}]
                if audio is not None:
                    content.append({"type": "localAudio", "path": str(audio.resolve())})
                deadline = time.monotonic() + self._turn_timeout if self._turn_timeout is not None else None
                progress.submit()
                turn_id = server.request("turn/start", {
                    "threadId": thread, "input": content, "model": selection.model, "effort": selection.effort,
                }, 60, handle)["turn"]["id"]
                while not collector.done:
                    handle(server.receive(deadline))
            except CodexError:
                raise
            except BaseException:
                # Interrupted or broken mid-turn: stop the turn and drop a
                # process whose state is unknown. The thread resumes next time.
                try:
                    if turn_id:
                        server.write({"id": 0, "method": "turn/interrupt", "params": {
                            "threadId": thread, "turnId": turn_id,
                        }})
                finally:
                    self.close()
                raise
            finally:
                server.log = None
        if collector.status == "failed":
            raise RuntimeError(collector.error or "Codex turn failed")
        return Turn(
            response=collector.response, status=collector.status, usage=collector.usage,
            denied_actions=tuple(collector.denied), notes=(), duration=time.monotonic() - started,
            log_path=Path(raw_log.name), conversation=Conversation(selection, thread, True),
        )
