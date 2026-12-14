"""The running chat: the one owner of its conversation, saved as it changes.

Chat neither prints nor asks; every method returns what happened for the
terminal to show."""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path

from agyspeak import models, sessions
from agyspeak.providers.contract import (
    Catalog, CatalogFailed, Conversation, Failed, OnEvent, OnPermission, Provider, Selection, SendFailed, Turn, settle,
    settle_model,
)
from agyspeak.result import Err, Ok, Result
from agyspeak.voice import VoiceMode

AUDIO_SUFFIXES = {".wav", ".mp3", ".m4a", ".ogg", ".flac"}


def audio_reference(text: str) -> tuple[str, Path | None]:
    """Read a message that is only `@path/to/recording` as that recording."""
    reference = text.strip()
    if reference.startswith("@") and "\n" not in reference:
        candidate = Path(reference[1:].strip("\"'")).expanduser()
        if candidate.suffix.lower() in AUDIO_SUFFIXES and candidate.is_file():
            return "", candidate
    return text, None


@dataclass(frozen=True)
class ModelList:
    current: Selection | None  # None when the active provider's catalog failed, among `failures`
    rows: tuple[models.ModelChoice, ...]
    failures: tuple[CatalogFailed, ...]


class Chat:
    def __init__(
        self, providers: Mapping[str, Provider], conversation: Conversation, voice_mode: VoiceMode,
        last_response: str,
    ):
        self.providers = providers
        self.conversation = conversation
        self.voice_mode = voice_mode
        self.last_response = last_response

    @property
    def provider(self) -> Provider:
        return self.providers[self.conversation.selection.provider]

    def label(self, provider: str) -> str:
        return self.providers[provider].label

    @property
    def saved_id(self) -> str | None:
        """The remote id on disk: only a conversation that was sent a prompt is resumable."""
        return self.conversation.remote_id if self.conversation.prompted else None

    def save(self, last_response: str | None) -> None:
        """Update the last session; a None last_response keeps the saved one."""
        sessions.save(sessions.Change(
            self.conversation.selection, self.saved_id, self.voice_mode.voice, self.voice_mode.enabled,
            last_response,
        ))

    def log(self, title: str) -> None:
        """Note the conversation in the registry; a title only for a new one."""
        if self.saved_id:
            sessions.log_session(self.conversation.selection, self.saved_id, title)

    def catalog(self, name: str, on_event: OnEvent) -> Result[Catalog, CatalogFailed]:
        """What `name` offers; opens this conversation's own session ahead of its next send."""
        conversation = self.conversation
        resume = conversation.remote_id if conversation.prompted and conversation.selection.provider == name else None
        return self.providers[name].catalog(resume, on_event)

    def catalogs(self, on_event: OnEvent) -> tuple[dict[str, Catalog], tuple[CatalogFailed, ...]]:
        """Every provider's catalog; one that can't be read is reported and left out."""
        found, failed = {}, []
        for name in self.providers:
            match self.catalog(name, on_event):
                case Ok(catalog):
                    found[name] = catalog
                case Err(failure):
                    failed.append(failure)
        return found, tuple(failed)

    def current(self, on_event: OnEvent) -> Result[Selection, CatalogFailed]:
        """The model and effort in use. One that is no longer offered falls
        back, with a notice; nothing is saved until the next change."""
        return self.catalog(self.conversation.selection.provider, on_event).map(
            lambda catalog: self._settle(catalog, on_event),
        )

    def _settle(self, catalog: Catalog, on_event: OnEvent) -> Selection:
        selection, notices = settle(self.conversation.selection, catalog)
        for notice in notices:
            on_event(notice)
        self._select(selection)
        return selection

    def _select(self, selection: Selection) -> None:
        conversation = self.conversation
        self.conversation = Conversation(selection, conversation.remote_id, conversation.prompted)

    def set_effort(self, effort: str, on_event: OnEvent) -> Result[Selection, CatalogFailed | Failed]:
        """Set the thinking level of the model in use: one that is no longer
        offered is replaced by the provider's own, with a notice."""
        selection = self.conversation.selection
        catalog = self.catalog(selection.provider, on_event)
        if not Ok.good(catalog):
            return catalog
        resolved, notice = settle_model(selection, catalog.value)
        model = catalog.value.find(resolved.model)
        offered = model.efforts if model else ()
        if effort not in offered:
            return Err(Failed(f"effort {effort} is unavailable. Available: {', '.join(offered)}", None))
        if notice:
            on_event(notice)
        chosen = Selection(selection.provider, resolved.model, effort)
        self._select(chosen)
        self.save(None)
        self.log("")
        return Ok(chosen)

    def select_model(
        self, model: str, catalogs: Mapping[str, Catalog],
    ) -> Result[Selection, models.Locked | models.Unknown]:
        """Choose a model, with its effort, as one unit. The conversation is
        kept: another provider's model is only offered while there is none."""
        labels = {name: provider.label for name, provider in self.providers.items()}
        result = models.select_model(self.conversation, catalogs, labels, model)
        match result:
            case Ok(selection):
                self._select(selection)
                self.save(None)
                self.log("")
        return result

    def model_list(self, on_event: OnEvent) -> ModelList:
        """Every provider's models from one reading of the catalogs."""
        catalogs, failures = self.catalogs(on_event)
        active = catalogs.get(self.conversation.selection.provider)
        current = self._settle(active, on_event) if active else None
        return ModelList(current, models.choices(self.conversation, catalogs), failures)

    def new(self) -> None:
        """Start over on the same selection. The previous conversation stays
        the one -c continues until this one is sent a prompt."""
        self.conversation = Conversation(self.conversation.selection, None, False)
        self.last_response = ""
        self.save(self.last_response)

    def voice_changed(self) -> None:
        self.save(None)

    def send(
        self, text: str, audio: Path | None, on_event: OnEvent, on_permission: OnPermission,
    ) -> Result[Turn, SendFailed]:
        before = self.conversation
        title = text or "(voice message)"
        result = self.provider.send(before, text, audio, on_event, on_permission)
        match result:
            case Ok(turn):
                self.conversation = turn.conversation
                self.last_response = turn.response
                self.save(turn.response)
                if not before.prompted:
                    self.log(title)
            case Err(failed) if failed.binding is not None:
                # Keep what the send was bound to, so the next message goes
                # there and the provider stays locked. A prompt that may have
                # arrived is never sent again; its conversation becomes resumable.
                self.conversation = failed.binding
                if failed.submitted and not before.prompted:
                    self.save(None)
                    self.log(title)
        return result
