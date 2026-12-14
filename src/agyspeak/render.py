"""Terminal output: the shared console and how turns, tools and notices look."""

from __future__ import annotations

import json
import threading
import time
import traceback
from pathlib import Path
from typing import Protocol

from rich.console import Console
from rich.panel import Panel
from rich.text import Text

from agyspeak.providers.contract import AuthenticationRequired, ChatEvent, SelectionUnavailable, ToolProgress, Turn
from agyspeak.reply import TerminalMarkdown

console = Console()
# Full tracebacks behind the one-line errors shown in the chat.
ERROR_LOG = Path.home() / ".cache" / "agyspeak" / "errors.log"


class Failure(Protocol):
    """An expected failure, as an Err carries it."""

    @property
    def message(self) -> str: ...

    @property
    def cause(self) -> BaseException | None: ...


def show_error(failure: Failure | BaseException) -> None:
    """The one way an error reaches the terminal, for Err values and exceptions
    alike: one line, with the traceback of its cause appended to ERROR_LOG.
    Ctrl-C is shown as the cancellation it is."""
    if isinstance(failure, BaseException):
        cause = failure
        message = "cancelled" if isinstance(failure, KeyboardInterrupt) else f"{type(failure).__name__}: {failure}"
    else:
        message, cause = failure.message, failure.cause
    if isinstance(cause, KeyboardInterrupt):
        console.print(Text(message, style="dim"))
        return
    line = Text(f"✗ {message}", style="red")
    if cause is not None:
        try:
            ERROR_LOG.parent.mkdir(parents=True, exist_ok=True)
            with ERROR_LOG.open("a", encoding="utf-8") as log:
                log.write(f"\n{time.strftime('%Y-%m-%d %H:%M:%S')} {message}\n")
                log.write("".join(traceback.format_exception(cause)))
        except OSError as exc:
            line.append(f"  Could not save traceback ({exc})", style="dim")
            console.print(line)
            console.print(Text("".join(traceback.format_exception(cause))))
            return
        line.append(f"  {display_path(ERROR_LOG)}", style="dim")
    console.print(line)


def show_thread_error(failed: threading.ExceptHookArgs) -> None:
    """threading.excepthook: a background thread's crash is shown, not printed raw."""
    if failed.exc_value is not None and not isinstance(failed.exc_value, SystemExit):
        show_error(failed.exc_value)


def display_path(path: Path) -> str:
    """Shorten paths under the user's home directory for terminal output."""
    try:
        return str(Path("~") / path.relative_to(Path.home()))
    except ValueError:
        return str(path)


def render_turn(turn: Turn, provider: str) -> None:
    for note in turn.notes:
        console.print(f"[dim]{note}[/dim]")
    if turn.denied_actions:
        names = ", ".join(a.get("display_name", a.get("action", "?")) for a in turn.denied_actions)
        console.print(
            f"[yellow]{provider} tool use was denied ({names}).[/yellow]"
        )
    body = turn.response.strip()
    if not body:
        console.print("[red]empty response[/red]" + (f" (status {turn.status})" if turn.status else ""))
        return
    usage = turn.usage or {}
    subtitle = f"{turn.conversation.selection.model} · {turn.duration:.0f}s"
    if usage.get("total_tokens"):
        subtitle += f" · {usage['total_tokens']} tok"
    console.print(
        Panel(TerminalMarkdown(body), title=provider.lower(), subtitle=subtitle, border_style="blue")
    )


def tool_description(tool: ToolProgress) -> str:
    name = tool.title
    params = tool.arguments
    path = params.get("Path")
    if path:
        detail = display_path(Path(path))
        start, end = params.get("StartLine"), params.get("EndLine")
        if start is not None:
            detail += f" · lines {start}–{end}" if end is not None else f" · from line {start}"
        if params.get("ByteOffset") is not None:
            detail += f" · byte {params['ByteOffset']}"
    else:
        def brief(value) -> str:
            text = value if isinstance(value, str) else json.dumps(value, ensure_ascii=False)
            text = " ".join(text.split())
            return text if len(text) <= 140 else text[:139] + "…"

        if params.get("CommandLine"):
            detail = params["CommandLine"]
        else:
            # Show actual arguments for every tool, including tools we haven't
            # seen before. Put the stated purpose first when one is provided.
            detail = brief(params["toolSummary"]) if params.get("toolSummary") else ""
            arguments = "; ".join(
                f"{key}={brief(value)}"
                for key, value in params.items() if key != "toolSummary"
            )
            detail = "; ".join(part for part in (detail, arguments) if part)
    detail = " ".join(str(detail).split())
    if len(detail) > 240:
        detail = detail[:239] + "…"
    return f"{name} · {detail}" if detail else name


def agent_notice(event: ChatEvent) -> None:
    if isinstance(event, AuthenticationRequired):
        console.print(Text(f"Sign in to {event.provider} in your browser to continue.", style="dim"))
    elif isinstance(event, SelectionUnavailable):
        console.print(Text(f"{event.name} {event.wanted} is unavailable · using {event.using}", style="yellow"))
