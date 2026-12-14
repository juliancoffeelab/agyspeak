"""Saved sessions: the last session's state and the registry of past conversations.

Both files are read and written only here; no other module knows their keys."""

from __future__ import annotations

import json
import os
import tempfile
import time
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path

from agyspeak.providers.contract import Failed, Selection
from agyspeak.result import Err, Ok, Result

STATE_DIR = Path.home() / ".cache" / "agyspeak"
LAST_SESSION = STATE_DIR / "last_session.json"
SESSIONS = STATE_DIR / "sessions.jsonl"

# The conversation the last session can continue, at the top level of its file.
_CONVERSATION_KEYS = ("provider", "conversation_id", "model", "effort")


@dataclass(frozen=True)
class SavedConversation:
    """A remote conversation that can be continued, with its selection."""

    selection: Selection
    remote_id: str


def _selection(record: Mapping) -> Result[Selection, Failed]:
    provider = record.get("provider")
    if not isinstance(provider, str):
        return Err(Failed("saved session names no provider, so it can't be resumed", None))
    model, effort = record.get("model"), record.get("effort")
    if any(value is not None and not isinstance(value, str) for value in (model, effort)):
        return Err(Failed("saved session has a malformed conversation, model, or effort", None))
    return Ok(Selection(provider, model, effort))


def _conversation(record: Mapping, remote_id: object) -> Result[SavedConversation, Failed]:
    if not isinstance(remote_id, str):
        return Err(Failed("saved session has a malformed conversation, model, or effort", None))
    return _selection(record).map(lambda selection: SavedConversation(selection, remote_id))


@dataclass(frozen=True)
class LastSession:
    """The last session's state: what -c continues, what a fresh launch starts
    on, the voice settings and the last reply."""

    # The conversation fields as stored, kept as they are until a newer
    # conversation replaces them.
    conversation: Mapping[str, object]
    start: Result[Selection, Failed] | None
    voice: str | None
    voice_mode: bool
    last_response: str | None  # None: never saved

    @property
    def resume(self) -> Result[SavedConversation, Failed] | None:
        """The conversation -c continues; None when there is nothing to continue."""
        remote_id = self.conversation.get("conversation_id")
        return _conversation(self.conversation, remote_id) if remote_id else None


@dataclass(frozen=True)
class Change:
    """One update to the last session. A conversation without a remote id
    keeps the stored one resumable; a last_response of None keeps the saved one."""

    selection: Selection
    remote_id: str | None
    voice: str
    voice_mode: bool
    last_response: str | None


def read_last_session() -> LastSession:
    try:
        record = json.loads(LAST_SESSION.read_text())
    except (OSError, json.JSONDecodeError):
        record = {}
    if not isinstance(record, dict):
        record = {}
    start = record.get("selection")
    voice, last_response = record.get("voice"), record.get("last_response")
    return LastSession(
        conversation={key: record[key] for key in _CONVERSATION_KEYS if key in record},
        start=None if "selection" not in record else (
            _selection(start) if isinstance(start, dict) else Err(Failed("malformed selection", None))
        ),
        voice=str(voice) if voice else None,
        voice_mode=bool(record.get("voice_mode")),
        last_response=None if last_response is None else str(last_response),
    )


def updated(previous: LastSession, change: Change) -> LastSession:
    """The last session after `change`."""
    conversation = previous.conversation
    if change.remote_id or not conversation.get("conversation_id"):
        conversation = {
            "provider": change.selection.provider, "conversation_id": change.remote_id,
            "model": change.selection.model, "effort": change.selection.effort,
        }
    return LastSession(
        conversation=conversation,
        # What a fresh launch starts on, even while an older conversation is the one to resume.
        start=Ok(change.selection),
        voice=change.voice, voice_mode=change.voice_mode,
        last_response=previous.last_response if change.last_response is None else change.last_response,
    )


def _record(last: LastSession) -> dict:
    record: dict = dict(last.conversation)
    match last.start:
        case Ok(start):
            record["selection"] = {
                "provider": start.provider, "conversation_id": None, "model": start.model, "effort": start.effort,
            }
    record["voice"] = last.voice
    record["voice_mode"] = last.voice_mode
    if last.last_response is not None:
        record["last_response"] = last.last_response
    return record


def write_last_session(path: Path, record: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent, delete=False) as output:
            temporary = Path(output.name)
            json.dump(record, output, ensure_ascii=False)
            output.flush()
            os.fsync(output.fileno())
        os.replace(temporary, path)
    finally:
        if temporary:
            temporary.unlink(missing_ok=True)


def save(change: Change) -> None:
    """Apply `change` to the last session on disk."""
    STATE_DIR.mkdir(parents=True, exist_ok=True)
    write_last_session(LAST_SESSION, _record(updated(read_last_session(), change)))


@dataclass(frozen=True)
class Entry:
    """A conversation in the registry, with its lines merged."""

    remote_id: str
    updated: str
    model: object  # as logged; only shown
    title: str
    conversation: Result[SavedConversation, Failed]


def load_sessions() -> list[Entry]:
    """Read the append-only registry and merge lines by id (later lines win)."""
    try:
        lines = SESSIONS.read_text().splitlines()
    except OSError:
        return []
    merged: dict[str, dict] = {}
    for line in lines:
        try:
            entry = json.loads(line)
        except json.JSONDecodeError:
            continue
        if entry.get("id") in merged:
            merged[entry["id"]].update({k: v for k, v in entry.items() if v})
        else:
            merged[entry["id"]] = entry
    return [
        Entry(entry["id"], entry.get("updated", ""), entry.get("model"), entry.get("title", ""),
              _conversation(entry, entry["id"]))
        for entry in sorted(merged.values(), key=lambda e: e.get("updated", ""))
    ]


def log_session(selection: Selection, remote_id: str, title: str) -> None:
    """Append one line to the registry; a title is only given for new sessions."""
    now = time.strftime("%Y-%m-%d %H:%M")
    entry = {
        "id": remote_id, "provider": selection.provider, "model": selection.model,
        "effort": selection.effort, "updated": now,
    }
    if title:
        entry["started"] = now
        entry["title"] = title[:60]
    STATE_DIR.mkdir(parents=True, exist_ok=True)
    with SESSIONS.open("a") as fh:
        fh.write(json.dumps(entry) + "\n")


def resolve_conversation(prefix: str) -> Result[Entry, Failed]:
    """The saved conversation whose id starts with `prefix` (as shown by /sessions)."""
    matches = [e for e in load_sessions() if e.remote_id.startswith(prefix)]
    if len(matches) == 1:
        return Ok(matches[0])
    # Only resolve known saved conversations; do not guess at a mistyped prefix.
    if not matches:
        return Err(Failed(f"no saved session starts with {prefix!r}", None))
    return Err(Failed(f"ambiguous prefix {prefix!r}, matches {len(matches)} sessions", None))
