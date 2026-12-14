"""Interactive terminal chat with Antigravity and Codex models."""

from __future__ import annotations

import json
import os
import threading
from collections.abc import Callable
from contextlib import ExitStack
from pathlib import Path

import typer
from prompt_toolkit import PromptSession
from prompt_toolkit.application import run_in_terminal
from prompt_toolkit.history import FileHistory
from prompt_toolkit.key_binding import KeyBindings
from prompt_toolkit.patch_stdout import patch_stdout
from rich.panel import Panel
from rich.prompt import Confirm
from rich.text import Text

from agyspeak import audio, models, sessions, voice as speech_voice
from agyspeak.audio import Recorder
from agyspeak.chat import Chat, audio_reference
from agyspeak.providers import antigravity, codex
from agyspeak.providers.antigravity import AgyClient
from agyspeak.providers.codex import CodexClient
from agyspeak.providers.contract import (
    AudioPart, Catalog, ChatEvent, Conversation, McpServer, Provider, TextDelta, ToolProgress, settle,
)
from agyspeak.recording import record
from agyspeak.render import (
    agent_notice, console, display_path, render_turn, show_error, show_thread_error, tool_description,
)
from agyspeak.result import Err, Ok, Result
from agyspeak.speech import MCP_SERVER, SPEECH_DIR, SpeechFailed, SpeechSocket, local_speech, mcp_launch
from agyspeak.voice import ReplyNarration, VoiceFailed, VoiceMode

app = typer.Typer(add_completion=False, rich_markup_mode="rich")

HISTORY = sessions.STATE_DIR / "history"
# How long closing waits for a line being rendered before leaving its model loaded.
SPEECH_CLOSE_SECONDS = 2.0

HELP = r"""
[bold]Commands[/bold]
  /a \[note]         record from the mic; Enter stops and sends immediately
  /rec, /r \[note]   record, then ask for a note before sending
  Enter             start recording when the prompt is empty
  /last \[note]      re-send the most recent recording
  /repeat           narrate the last model reply again
  /model \[name]     show model + effort, or switch the model (see /models)
  /effort \[level]   show or set the thinking level
  /models           list available models
  /new              start a fresh conversation
  /id               print the current conversation id
  /sessions         list saved sessions (resume with `agyspeak --conversation <id>`)
  /devices          list input devices
  /voice \[name]     show or select the Kokoro voice
  /voices           list available Kokoro voices
  /speech status    show loaded models and queued work
  /speech load \[kokoro \[voice]|kokoro-sv|qwen]
  /speech unload \[kokoro|kokoro-sv|qwen|all]
  /speech stop      stop current and queued speech
  Ctrl-X            stop speech; keep automatic voice replies enabled
  Tab               toggle automatic voice replies
  /help             this text
  /quit, /q         exit (ctrl+d also works)

Anything else is sent as a text message."""


def _confirm_force_stop() -> bool:
    console.print(Text("Antigravity is still shutting down and may be saving chat history.", style="yellow"))
    try:
        return Confirm.ask("Force stop? Recent chat history may not be saved", default=False, console=console)
    except (EOFError, KeyboardInterrupt):
        return False


def _show(result: Result[str, VoiceFailed]) -> None:
    match result:
        case Ok(message):
            console.print(message)
        case Err(failed):
            show_error(failed)


def _repeat_last(last_response: str, voice_mode: VoiceMode) -> Result[str, VoiceFailed]:
    if not last_response.strip():
        return Ok("[yellow]no model reply yet[/yellow]")
    if not voice_mode.enabled:
        return Ok("[yellow]voice mode is off[/yellow] (press Tab to enable it)")
    return voice_mode.narrate(last_response).map(lambda _: "[dim]replaying last model reply[/dim]")


def _print_sessions() -> None:
    saved = sessions.load_sessions()
    if not saved:
        console.print("[dim]no saved sessions[/dim]")
        return
    for entry in reversed(saved[-20:]):
        console.print(
            f"[bold]{entry.remote_id[:8]}[/bold]  {entry.updated}  "
            f"[dim]{entry.model}[/dim]  {entry.title}"
        )


class LaunchCheck:
    """Reads the catalogs behind the prompt: the chat's provider first, which
    opens its session so the first message doesn't wait and reports an
    unavailable model up front, then the others for /models. It only warms
    the catalogs and shows notices; the chat settles its own selection."""

    def __init__(self, providers: dict[str, Provider], conversation: Conversation):
        self._providers = providers
        self._conversation = conversation
        self._thread = threading.Thread(target=self._run, daemon=True)
        self._thread.start()

    def _run(self) -> None:
        launched = self._conversation.selection
        resume = self._conversation.remote_id if self._conversation.prompted else None
        active = self._providers[launched.provider]
        match active.catalog(resume, agent_notice):
            case Ok(catalog):
                for notice in settle(launched, catalog)[1]:
                    agent_notice(notice)
            case Err(failed):
                show_error(failed)
        for other in self._providers.values():
            if other is not active and not Ok.good(found := other.catalog(None, agent_notice)):
                show_error(found.error)

    def join(self) -> None:
        self._thread.join()  # never close a provider under a session being opened


class Terminal:
    """The chat at the prompt; each slash command is one method."""

    def __init__(self, chat: Chat, prompt: PromptSession, recorder: Recorder):
        self.chat = chat
        self.prompt = prompt
        self.recorder = recorder
        self.last_clip: Path | None = None

    def bind_keys(self, bindings: KeyBindings) -> None:
        """Enter on an empty prompt records, Tab toggles voice mode, Ctrl-X stops speech."""
        bindings.add("enter")(_submit_or_record)
        bindings.add("tab")(lambda _event: run_in_terminal(lambda: _show(self.toggle_voice())))
        bindings.add("c-x")(lambda _event: run_in_terminal(lambda: _show(self.chat.voice_mode.command("stop"))))

    def greet(self) -> None:
        """The launch banner: the model, the conversation resumed and the voice state."""
        chat = self.chat
        selection, remote_id = chat.conversation.selection, chat.conversation.remote_id
        details = " · ".join(
            ([f"model [bold]{selection.model}[/bold]"] if selection.model else [])
            + ([f"resuming [dim]{remote_id}[/dim]"] if remote_id else [])
        )
        console.print(Panel(
            (f"{details}\n" if details else "")
            + f"[dim]Enter to talk · voice {('on' if chat.voice_mode.enabled else 'off')} "
            f"({chat.voice_mode.voice}) · Tab toggles · /help for commands[/dim]",
            title="agyspeak",
            border_style="green",
        ))

    def send(self, text: str, clip: Path | None) -> None:
        label = "voice" if clip else "text"
        shown_tools: set[str] = set()
        narration = ReplyNarration(self.chat.voice_mode)
        with console.status(f"[bold blue]thinking[/bold blue] [dim]({label})[/dim]") as status:

            def on_event(event: ChatEvent) -> None:
                agent_notice(event)
                if isinstance(event, AudioPart):
                    description = f"audio part {event.index}/{event.total} · {display_path(event.path)}"
                    console.print(Text(f"↳ {description}", style="dim"))
                    status.update(Text(description, style="blue"))
                elif isinstance(event, ToolProgress):
                    description = tool_description(event)
                    status.update(Text(f"tool · {description}", style="blue"))
                    if event.call_id not in shown_tools:
                        console.print(Text(f"↳ {description}", style="dim"))
                        shown_tools.add(event.call_id)
                elif isinstance(event, TextDelta):
                    status.update("[bold blue]responding[/bold blue]")
                    narration.feed(event.text)

            def permission(call: ToolProgress) -> bool:
                status.stop()
                try:
                    console.print(Text(call.title))
                    if call.arguments:
                        console.print(Text(json.dumps(call.arguments, ensure_ascii=False)))
                    return Confirm.ask("Allow this tool call once?", default=False, console=console)
                finally:
                    status.start()

            try:
                result = self.chat.send(text, clip, on_event, permission)
            except BaseException:
                narration.cancel()
                raise
        match result:
            case Err(failed):
                narration.cancel()
                show_error(failed)
            case Ok(turn):
                narrated = narration.finish(turn.response)
                render_turn(turn, self.chat.provider.label)
                match narrated:
                    case Err(unspoken):
                        show_error(unspoken)

    def toggle_voice(self) -> Result[str, VoiceFailed]:
        return self._voice_change(self.chat.voice_mode.toggle)

    def _voice_change(self, change: Callable[[], Result[str, VoiceFailed]]) -> Result[str, VoiceFailed]:
        mode = self.chat.voice_mode
        before = (mode.voice, mode.enabled)
        message = change()
        if (mode.voice, mode.enabled) != before:
            self.chat.voice_changed()
        return message

    def help(self, _rest: str) -> None:
        console.print(HELP.strip())

    def talk(self, note: str) -> None:
        if clip := record(self.recorder):
            self.last_clip = clip
            self.send(note, clip)

    def talk_with_note(self, note: str) -> None:
        clip = record(self.recorder)
        if clip is None:
            return
        self.last_clip = clip
        if not note:
            try:
                note = self.prompt.prompt("🎤 note (Enter to send as is) › ").strip()
            except (EOFError, KeyboardInterrupt):
                console.print("[dim]not sent[/dim]")
                return
        self.send(note, clip)

    def resend(self, note: str) -> None:
        if self.last_clip is None:
            latest = audio.RECORDINGS_DIR / "latest.wav"
            self.last_clip = latest.resolve() if latest.exists() else None
        if self.last_clip is None:
            console.print("[yellow]no recording yet[/yellow]")
            return
        self.send(note, self.last_clip)

    def repeat(self, _rest: str) -> None:
        _show(_repeat_last(self.chat.last_response, self.chat.voice_mode))

    def model(self, choice: str) -> None:
        if choice:
            self.select(choice)
            return
        match self.chat.current(agent_notice):
            case Ok(current):
                console.print(Text(f"model: {current.model} · effort: {current.effort}"))
            case Err(failed):
                show_error(failed)

    def effort(self, choice: str) -> None:
        match self.chat.set_effort(choice, agent_notice) if choice else self.chat.current(agent_notice):
            case Ok(selection):
                console.print(Text(f"effort: {selection.effort}"))
            case Err(failed):
                show_error(failed)

    def select(self, model: str) -> None:
        catalogs, failures = self.chat.catalogs(agent_notice)
        for failed in failures:
            show_error(failed)
        match self.chat.select_model(model, catalogs):
            case Ok(selection):
                console.print(Text(f"model: {selection.model} · effort: {selection.effort}"))
            case Err(refused):
                show_error(refused)

    def models(self, _rest: str) -> None:
        listing = self.chat.model_list(agent_notice)
        current = listing.current
        for failed in listing.failures:
            show_error(failed)
        rows = listing.rows
        model_width = max((len(row.model) for row in rows), default=0)
        provider_width = max((len(row.provider) for row in rows), default=0)
        last_locked = max((i for i, row in enumerate(rows) if row.locked_by), default=None)
        for i, row in enumerate(rows):
            chosen = current is not None and row.provider == current.provider and row.model == current.model
            line = Text(f" {'*' if chosen else ' '} {row.model:<{model_width}}  ")
            line.append(f"{row.provider:<{provider_width}}", style="dim")
            if row.locked_by:
                line.append(f"  locked · this chat uses {self.chat.label(row.locked_by)}")
                line.stylize("dim")
            console.print(line)
            if i == last_locked:
                indent = " " * (3 + model_width + 2 + provider_width + 2)
                console.print(Text(f"{indent}Run /new to start a chat with another provider."))

    def new(self, _rest: str) -> None:
        self.chat.new()
        console.print("[dim]new conversation[/dim]")

    def id(self, _rest: str) -> None:
        console.print(self.chat.conversation.remote_id or "[dim]none yet[/dim]")

    def sessions(self, _rest: str) -> None:
        _print_sessions()

    def devices(self, _rest: str) -> None:
        for idx, name in audio.list_input_devices():
            console.print(f" {'*' if idx == self.recorder.device else ' '} {idx}: {name}")

    def voice(self, name: str) -> None:
        mode = self.chat.voice_mode
        if name:
            _show(self._voice_change(lambda: mode.select(name)))
        else:
            console.print(f"voice: [bold]{mode.voice}[/bold] · mode {'on' if mode.enabled else 'off'}")

    def voices(self, _rest: str) -> None:
        console.print("  ".join(speech_voice.voices()))

    def speech(self, arguments: str) -> None:
        _show(self.chat.voice_mode.command(arguments))


COMMANDS = {
    "/help": Terminal.help, "/?": Terminal.help,
    "/a": Terminal.talk, "/rec": Terminal.talk_with_note, "/r": Terminal.talk_with_note,
    "/last": Terminal.resend, "/repeat": Terminal.repeat,
    "/model": Terminal.model, "/effort": Terminal.effort, "/models": Terminal.models,
    "/new": Terminal.new, "/id": Terminal.id, "/sessions": Terminal.sessions,
    "/devices": Terminal.devices,
    "/voice": Terminal.voice, "/voices": Terminal.voices, "/speech": Terminal.speech,
}


def _submit_or_record(event) -> None:  # noqa: ANN001
    """Submit typed input, or turn an empty prompt into the audio command."""
    buffer = event.app.current_buffer
    if not buffer.text.strip():
        buffer.text = "/a"
    buffer.validate_and_handle()


def _providers(speech_tools: McpServer, preamble: str | None, yolo: bool, replace: bool) -> dict[str, Provider]:
    """The installed providers, the default first. `replace` sends `preamble`
    instead of each provider's own."""
    providers: dict[str, Provider] = {}
    missing = []
    launches = (
        (antigravity.resolve_binary(None), lambda binary: AgyClient(
            binary=binary, speech_tools=speech_tools,
            preamble=preamble if replace else antigravity.DEFAULT_PREAMBLE,
            yolo=yolo, turn_timeout=None, on_force_stop=_confirm_force_stop,
        )),
        (codex.resolve_binary("codex"), lambda binary: CodexClient(
            binary=binary, speech_tools=speech_tools,
            preamble=preamble if replace else codex.DEFAULT_PREAMBLE, yolo=yolo, turn_timeout=None,
        )),
    )
    for found, launch in launches:
        match found:
            case Ok(binary):
                provider = launch(binary)
                providers[provider.name] = provider
            case Err(failed):
                missing.append(failed)
    if not providers:
        for failed in missing:
            show_error(failed)
        raise typer.Exit(1)
    return providers


def _start(
    providers: dict[str, Provider], last: sessions.LastSession, model: str | None, effort: str | None,
    resume: bool, conversation: str | None,
) -> Conversation:
    """The conversation this launch starts on; exits when it can't start as asked."""
    saved = None
    if conversation:
        match sessions.resolve_conversation(conversation):
            case Ok(entry):
                saved = entry.conversation
            case Err(unresolved):
                show_error(unresolved)
                _print_sessions()
                raise typer.Exit(1)
    elif resume:
        if last.resume is None:
            console.print("[yellow]no previous session to continue[/yellow]")
        saved = last.resume
    names = tuple(providers)
    catalogs: dict[str, Catalog] = {}
    if model:
        # Only the providers after the first are asked for a new chat: the
        # first is the default, and its own check runs behind the prompt.
        match saved:
            case Ok(resumed) if resumed.selection.provider in providers:
                asked = {name: resumed.remote_id if name == resumed.selection.provider else None for name in names}
            case _:
                asked = dict.fromkeys(names[1:])
        for name, reopen in asked.items():
            match providers[name].catalog(reopen, agent_notice):
                case Ok(catalog):
                    catalogs[name] = catalog
                case Err(failed):
                    show_error(failed)
    labels = {name: provider.label for name, provider in providers.items()}
    match models.starting_point(labels, model, effort, saved, last.start, catalogs):
        case Err(refusal):
            show_error(refusal)
            raise typer.Exit(1)
        case Ok(start):
            for warning in start.warnings:
                console.print(Text(warning, style="yellow"))
            return start.conversation


def _run(terminal: Terminal, line: str) -> None:
    cmd, _, rest = line.partition(" ")
    if command := COMMANDS.get(cmd):
        command(terminal, rest.strip())
    elif cmd.startswith("/"):
        console.print(f"[yellow]unknown command {cmd}[/yellow] (try /help)")
    else:
        terminal.send(*audio_reference(line))


def _converse(terminal: Terminal) -> None:
    while True:
        try:
            # Keep diagnostics from background model loading above the active
            # prompt instead of letting them overwrite terminal UI state.
            with patch_stdout(raw=True):
                line = terminal.prompt.prompt("› ").strip()
        except (EOFError, KeyboardInterrupt):
            console.print("[dim]bye[/dim]")
            return
        if not line:
            continue
        if line.partition(" ")[0] in {"/quit", "/q", "/exit"}:
            return
        # The one handler for the unexpected: a command that fails, or is
        # cancelled with Ctrl-C, ends alone and the chat goes on.
        try:
            _run(terminal, line)
        except (Exception, KeyboardInterrupt) as exc:
            show_error(exc)


@app.command()
def main(
    context: typer.Context,
    model: str | None = typer.Option(None, "--model", "-m", help="model id (see /models)"),
    effort: str | None = typer.Option(None, "--effort", help="thinking level"),
    resume: bool = typer.Option(False, "--continue", "-c", help="resume the last conversation"),
    conversation: str | None = typer.Option(None, "--conversation", help="resume a conversation by id"),
    yolo: bool = typer.Option(False, "--yolo", help="approve tool permission requests without asking"),
    device: int | None = typer.Option(None, "--device", "-d", help="input device index (see /devices)"),
    list_sessions: bool = typer.Option(False, "--list", "-l", help="list saved sessions and exit"),
    system: str | None = typer.Option(None, "--system", help="replace the preamble sent on a new conversation"),
    no_system: bool = typer.Option(False, "--no-system", help="send no preamble at all"),
    voice: str = typer.Option(speech_voice.DEFAULT_VOICE, "--voice", help="Kokoro voice for voice mode"),
) -> None:
    """Voice + text chat with Gemini (Antigravity) and Astra (Codex) models."""
    if list_sessions:
        _print_sessions()
        raise typer.Exit()
    threading.excepthook = show_thread_error
    voice_given = context.get_parameter_source("voice").name == "COMMANDLINE"
    try:
        chat = _chat(model, effort, resume, conversation, yolo, device, system, no_system, voice, voice_given)
    except (typer.Exit, typer.Abort):
        raise
    except (Exception, KeyboardInterrupt) as exc:  # startup or shutdown failed, or was cancelled
        show_error(exc)
        raise typer.Exit(1)
    if saved := chat.saved_id:
        chat.log("")
        console.print(
            f"[dim]session saved as [bold]{saved[:8]}[/bold]. "
            f"Resume with[/dim] agyspeak -c [dim]or[/dim] "
            f"agyspeak --conversation {saved[:8]}"
        )


def _chat(
    model: str | None, effort: str | None, resume: bool, conversation: str | None, yolo: bool,
    device: int | None, system: str | None, no_system: bool, voice: str, voice_given: bool,
) -> Chat:
    """Start everything, run the chat at the prompt, and close everything in
    reverse: the launch check, the providers (and their MCP servers), the
    speech socket, then speech. Returns the chat as it ended."""
    with ExitStack() as stack:
        speech = local_speech(SPEECH_DIR)
        stack.callback(speech.close, SPEECH_CLOSE_SECONDS)
        # Before any provider: their sessions launch the MCP server that reaches it.
        speech_socket = SpeechSocket(speech, SPEECH_DIR / f"harness-{os.getpid()}.sock")
        if not Ok.good(started := speech_socket.start()):
            show_error(SpeechFailed("could not start the agyspeak speech service", started.error))
            raise typer.Exit(1)
        stack.callback(speech_socket.close)
        command, args, env = mcp_launch(speech_socket.path)
        speech_tools = McpServer(MCP_SERVER, command, tuple(args), env)
        providers = _providers(speech_tools, None if no_system else system, yolo, no_system or bool(system))
        for provider in providers.values():
            stack.enter_context(provider)

        last = sessions.read_last_session()
        chat = Chat(
            providers, _start(providers, last, model, effort, resume, conversation),
            VoiceMode(speech, voice if voice_given else last.voice or voice, False),
            last.last_response or "",
        )
        check = LaunchCheck(providers, chat.conversation)
        stack.callback(check.join)

        sessions.STATE_DIR.mkdir(parents=True, exist_ok=True)
        bindings = KeyBindings()
        prompt: PromptSession[str] = PromptSession(
            history=FileHistory(str(HISTORY)),
            key_bindings=bindings,
            prompt_continuation=lambda width, _line, _wrap: " " * width,
        )
        terminal = Terminal(chat, prompt, Recorder(device))
        terminal.bind_keys(bindings)
        restored = terminal.toggle_voice() if last.voice_mode else None
        if not last.voice_mode and voice_given:
            chat.save(None)
        terminal.greet()
        match restored:
            case Err(failed):
                show_error(failed)
        _converse(terminal)
    return chat


if __name__ == "__main__":
    app()
