"""What a chat provider offers the chat, independent of its protocol.

Everything here is a frozen value except Attempt, which records how far one
send got so a failure can say what it left behind. A provider's public
methods return expected failures as Err values; nothing raises past them."""

from __future__ import annotations

from collections.abc import Callable, Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import ClassVar, Protocol

from agyspeak.result import Result

DEFAULT_VOICE_PROMPT = "Listen to this voice message and respond to it."


_PREAMBLE = """\
You are a general multimodal assistant talking with the user in a terminal chat. \
This is not a coding session. The user may type or send voice recordings{audio} \
Do not use shell commands or external transcription tools to process recordings. \
A common use is language learning: transcribe or answer what was said, \
and when asked comment on pronunciation, accent, grammar, or word choice, with the \
level of detail the user asks for. Otherwise behave as a helpful conversational \
assistant on any topic. Do not use file or shell tools unless the user asks for \
something that needs them. If a `speak` tool is available, use it only when the \
user asks to hear something aloud. Output is rendered in a terminal Markdown \
viewer with no LaTeX support, so write formulas as plain text or Unicode instead \
of using LaTeX math delimiters or commands. Replies can be spoken automatically. \
Use scoped speech tags to select pronunciation and voices, for example \
<speak language="sv" voice="Klara">jag heter Anna</speak>. \
Attributes match the speak tool: voice, language, speed (0.5–1.5), engine, instruct. \
Swedish Kokoro voices include Klara and Viktor for ordinary prose, Elsa and Lars \
for literary readings. A Swedish voice name selects Swedish automatically. \
Use engine="say" voice="Alva" for the macOS Swedish voice. instruct is Qwen only. \
Keep English explanations outside Swedish scopes. Preserve poem line breaks \
inside a scope; use ordinary spelling, not IPA. For letter names give context, \
for example <speak language="sv">bokstaven S</speak>. Use IPA /.../ in English \
explanations for isolated sounds. Close every scope. Tags affect only their \
contents and are hidden in the text display; normal Markdown still works inside. \
Legacy <swedish>...</swedish> is also supported."""


def preamble(audio: str) -> str:
    """The instructions sent with a new conversation's first prompt. `audio`
    finishes the sentence on how this provider delivers recordings."""
    return _PREAMBLE.replace("{audio}", audio)


# Events a send reports while it runs.

@dataclass(frozen=True)
class TextDelta:
    text: str


@dataclass(frozen=True)
class ToolProgress:
    call_id: str
    title: str
    arguments: dict


@dataclass(frozen=True)
class AudioPart:
    index: int
    total: int
    path: Path


@dataclass(frozen=True)
class AuthenticationRequired:
    provider: str  # as shown to the user


@dataclass(frozen=True)
class SelectionUnavailable:
    """A chosen model or effort is not offered; the provider's selection is used."""

    name: str
    wanted: str
    using: str


ChatEvent = TextDelta | ToolProgress | AudioPart | AuthenticationRequired | SelectionUnavailable
OnEvent = Callable[[ChatEvent], None]
OnPermission = Callable[[ToolProgress], bool]


# Conversation state, owned by the chat.

@dataclass(frozen=True)
class Selection:
    """A provider, model and effort. A model or effort of None means nothing
    was chosen: the provider's own selection applies."""

    provider: str
    model: str | None
    effort: str | None


@dataclass(frozen=True)
class Conversation:
    """The chat's binding to one remote conversation. A remote id with
    `prompted` False was allocated but never sent a prompt: its preamble is
    still pending and nothing remote depends on it yet."""

    selection: Selection
    remote_id: str | None
    prompted: bool


@dataclass(frozen=True)
class Model:
    id: str
    efforts: tuple[str, ...]
    effort: str  # the effort used when none is chosen


@dataclass(frozen=True)
class Catalog:
    """What a provider offers, and the model it selects when none is chosen."""

    models: tuple[Model, ...]
    model: str

    def find(self, model: str | None) -> Model | None:
        return next((m for m in self.models if m.id == model), None)


def settle_model(selection: Selection, catalog: Catalog) -> tuple[Selection, SelectionUnavailable | None]:
    """Keep an offered model, otherwise take the catalog's own."""
    if catalog.find(selection.model):
        return selection, None
    notice = SelectionUnavailable("model", selection.model, catalog.model) if selection.model is not None else None
    return Selection(selection.provider, catalog.model, selection.effort), notice


def settle_effort(selection: Selection, catalog: Catalog) -> tuple[Selection, SelectionUnavailable | None]:
    """Keep an effort the model supports, otherwise take the model's default."""
    model = catalog.find(selection.model) or catalog.find(catalog.model)
    if selection.effort in model.efforts:
        return selection, None
    notice = SelectionUnavailable("effort", selection.effort, model.effort) if selection.effort is not None else None
    return Selection(selection.provider, selection.model, model.effort), notice


def settle(selection: Selection, catalog: Catalog) -> tuple[Selection, tuple[SelectionUnavailable, ...]]:
    """The model and effort a provider will use for `selection`, with a notice
    for each chosen value it doesn't offer."""
    selection, model_notice = settle_model(selection, catalog)
    selection, effort_notice = settle_effort(selection, catalog)
    return selection, tuple(notice for notice in (model_notice, effort_notice) if notice)


@dataclass(frozen=True)
class McpServer:
    """agyspeak's own MCP server, as each provider launches it."""

    name: str
    command: str
    args: tuple[str, ...]
    env: Mapping[str, str]


@dataclass(frozen=True)
class Turn:
    response: str
    status: str
    usage: Mapping[str, object]
    denied_actions: tuple[dict, ...]
    notes: tuple[str, ...]
    duration: float
    log_path: Path
    conversation: Conversation  # as the turn left it: remote id and the selection used


@dataclass(frozen=True)
class SendFailed:
    """A send that did not complete. `binding` is the remote conversation it
    left the chat bound to (None before one exists); `submitted` says the
    prompt may have reached the provider, so it must never be sent again on
    its own. `cause` is what stopped it: Ctrl-C arrives as a KeyboardInterrupt."""

    provider: str  # as shown to the user
    binding: Conversation | None
    submitted: bool
    cause: BaseException

    @property
    def interrupted(self) -> bool:
        return isinstance(self.cause, KeyboardInterrupt)

    @property
    def message(self) -> str:
        return "turn interrupted" if self.interrupted else f"{self.provider}: {self.cause}"


@dataclass(frozen=True)
class CatalogFailed:
    provider: str  # as shown to the user
    cause: Exception

    @property
    def message(self) -> str:
        return f"{self.provider}: {self.cause}"


@dataclass(frozen=True)
class Failed:
    """An expected failure that is only its message: a provider that isn't
    installed, a saved record that can't be used, a launch or a choice refused."""

    message: str
    cause: BaseException | None


class Attempt:
    """How far one send got: the remote conversation it is bound to and
    whether its prompt may have been submitted. A provider fills it in as its
    send proceeds and turns it into SendFailed when the send stops."""

    def __init__(self, conversation: Conversation):
        self.binding = conversation if conversation.remote_id is not None else None
        self.submitted = False

    def bind(self, conversation: Conversation) -> None:
        self.binding = conversation

    def submit(self) -> None:
        """Called before the prompt is written: from here it may have arrived."""
        self.submitted = True
        if self.binding is not None:
            self.binding = Conversation(self.binding.selection, self.binding.remote_id, True)

    def failed(self, provider: str, cause: BaseException) -> SendFailed:
        return SendFailed(provider, self.binding, self.submitted, cause)


class Provider(Protocol):
    """One provider's process. It holds only what its process owns; the
    conversation it works on is passed to every send."""

    name: ClassVar[str]  # the provider in saved sessions
    label: ClassVar[str]  # the provider in messages

    def catalog(self, resume: str | None, on_event: OnEvent) -> Result[Catalog, CatalogFailed]:
        """What is on offer. Without inference; may open `resume` (a prompted
        remote conversation) ahead of its next send."""
        ...

    def send(
        self, conversation: Conversation, text: str, audio: Path | None,
        on_event: OnEvent, on_permission: OnPermission,
    ) -> Result[Turn, SendFailed]:
        """Never raises: any exception, Ctrl-C included, comes back as
        SendFailed with the conversation the send was bound to."""
        ...

    def close(self) -> None: ...
