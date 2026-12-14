"""Which models a chat may use: pure rules over the providers' catalogs.

A conversation stays with the provider that holds it. Until it has a remote id
(before the first message, or after /new) every offered model is selectable."""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass

from agyspeak.providers.contract import Catalog, Conversation, Failed, Model, Selection
from agyspeak.result import Err, Ok, Result
from agyspeak.sessions import SavedConversation


@dataclass(frozen=True)
class ModelChoice:
    provider: str
    model: str
    locked_by: str | None  # the provider whose conversation rules this model out


@dataclass(frozen=True)
class Locked:
    """The model is another provider's, and this conversation keeps its own."""

    model: str
    provider: str  # offers the model, as shown to the user
    owner: str  # holds the conversation, as shown to the user

    @property
    def message(self) -> str:
        return f"This chat uses {self.owner}. Run /new, then /model {self.model} to use {self.provider}."

    @property
    def cause(self) -> None:
        return None


@dataclass(frozen=True)
class Unknown:
    model: str
    offered: tuple[str, ...]

    @property
    def message(self) -> str:
        return f"model {self.model} is unavailable. Available: {', '.join(self.offered)}"

    @property
    def cause(self) -> None:
        return None


def owner(conversation: Conversation) -> str | None:
    """The provider a conversation is locked to; None before it has a remote id."""
    return conversation.selection.provider if conversation.remote_id is not None else None


def choices(conversation: Conversation, catalogs: Mapping[str, Catalog]) -> tuple[ModelChoice, ...]:
    locked_to = owner(conversation)
    return tuple(
        ModelChoice(provider, model.id, locked_to if locked_to not in (None, provider) else None)
        for provider, catalog in catalogs.items()
        for model in catalog.models
    )


def select_effort(model: Model, effort: str | None) -> str:
    """Keep an effort the model supports, otherwise take the model's default."""
    return effort if effort in model.efforts else model.effort


def select_model(
    conversation: Conversation, catalogs: Mapping[str, Catalog], labels: Mapping[str, str], model: str,
) -> Result[Selection, Locked | Unknown]:
    """The complete selection for choosing `model`. On a model id offered by
    several providers the current one wins, then catalog order. `labels` name
    the providers as shown to the user."""
    current = conversation.selection
    locked_to = owner(conversation)
    offering = {name: found for name, catalog in catalogs.items() if (found := catalog.find(model))}
    eligible = [name for name in offering if locked_to in (None, name)]
    if not eligible:
        if offering and locked_to is not None:
            return Err(Locked(model, labels[next(iter(offering))], labels[locked_to]))
        offered = tuple(row.model for row in choices(conversation, catalogs) if row.locked_by is None)
        return Err(Unknown(model, offered))
    chosen = current.provider if current.provider in eligible else eligible[0]
    # Another provider's thinking levels don't carry over.
    effort = current.effort if chosen == current.provider else None
    return Ok(Selection(chosen, model, select_effort(offering[chosen], effort)))


@dataclass(frozen=True)
class Start:
    conversation: Conversation
    warnings: tuple[str, ...]


def starting_point(
    providers: Mapping[str, str], model: str | None, effort: str | None,
    resume: Result[SavedConversation, Failed] | None, last: Result[Selection, Failed] | None,
    catalogs: Mapping[str, Catalog],
) -> Result[Start, Failed]:
    """The conversation a launch starts on. `providers` are the installed ones
    with their labels, the default first; `resume` is the conversation asked to
    be continued, and `last` the selection the previous chat ended on.
    `catalogs` are needed only with `model`: all providers' when resuming,
    otherwise the non-default ones'."""
    names = tuple(providers)
    match resume:
        case Err() as unreadable:
            return unreadable
        case Ok(saved):
            chosen = saved.selection
            if chosen.provider not in providers:
                return Err(Failed(f"saved session needs {chosen.provider}, which isn't installed", None))
            bound = Conversation(chosen, saved.remote_id, True)
            match select_model(bound, catalogs, providers, model) if model else None:
                case Err(Locked() as locked):
                    return Err(Failed(
                        f"This chat uses {locked.owner}, and {model} is a {locked.provider} model. "
                        "Start a new chat to use it.", None,
                    ))
            selection = Selection(chosen.provider, model or chosen.model, effort or chosen.effort)
            return Ok(Start(Conversation(selection, saved.remote_id, True), ()))
    warnings: tuple[str, ...] = ()
    match last:
        case _ if model:
            # The default's own check runs behind the prompt; the first later
            # provider that offers the model takes the chat.
            offering = (name for name in names[1:] if name in catalogs and catalogs[name].find(model))
            selection = Selection(next(offering, names[0]), model, effort)
        case Err(_):
            warnings = ("the saved model selection is malformed and was ignored",)
            selection = Selection(names[0], None, effort)
        case Ok(previous) if previous.provider in providers:
            # A fresh conversation starts on the model used last.
            selection = Selection(previous.provider, previous.model, effort or previous.effort)
        case _:
            selection = Selection(names[0], None, effort)
    return Ok(Start(Conversation(selection, None, False), warnings))
