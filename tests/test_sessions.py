import json
from pathlib import Path

import pytest

from agyspeak import sessions
from agyspeak.providers.contract import Failed, Selection
from agyspeak.result import Ok
from agyspeak.sessions import Change, SavedConversation, write_last_session


@pytest.fixture
def registry(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    path = tmp_path / "sessions.jsonl"
    rows = [
        {"id": "aaaa1111-x", "model": "m", "title": "", "started": "1", "updated": "1"},
        {"id": "aaaa2222-x", "model": "m", "title": "", "started": "2", "updated": "2"},
        {"id": "bbbb3333-x", "model": "m", "title": "", "started": "3", "updated": "3"},
    ]
    path.write_text("".join(json.dumps(r) + "\n" for r in rows))
    monkeypatch.setattr(sessions, "SESSIONS", path)
    return path


def test_unique_prefix_expands(registry: Path) -> None:
    assert sessions.resolve_conversation("bbbb").value.remote_id == "bbbb3333-x"


def test_unknown_prefix_is_refused(registry: Path) -> None:
    # the typo that bit us
    assert sessions.resolve_conversation("bbbbb3333").error == Failed("no saved session starts with 'bbbbb3333'", None)


def test_ambiguous_prefix_is_refused(registry: Path) -> None:
    assert sessions.resolve_conversation("aaaa").error == Failed("ambiguous prefix 'aaaa', matches 2 sessions", None)


def test_save_session_includes_voice_state(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    last_session = tmp_path / "last_session.json"
    monkeypatch.setattr(sessions, "LAST_SESSION", last_session)
    monkeypatch.setattr(sessions, "STATE_DIR", tmp_path)
    sessions.save(Change(Selection("antigravity", "model-id", "medium"), "conversation-id", "bm_fable", True, None))

    assert json.loads(last_session.read_text()) == {
        "provider": "antigravity",
        "conversation_id": "conversation-id",
        "model": "model-id",
        "effort": "medium",
        "selection": {"provider": "antigravity", "conversation_id": None, "model": "model-id", "effort": "medium"},
        "voice": "bm_fable",
        "voice_mode": True,
    }


def test_voice_change_before_first_turn_preserves_last_conversation(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    last_session = tmp_path / "last_session.json"
    last_session.write_text(json.dumps({"conversation_id": "keep-me", "model": "old"}))
    monkeypatch.setattr(sessions, "LAST_SESSION", last_session)
    monkeypatch.setattr(sessions, "STATE_DIR", tmp_path)
    sessions.save(Change(Selection("antigravity", "new", None), None, "am_echo", False, None))

    assert json.loads(last_session.read_text())["conversation_id"] == "keep-me"


def test_saved_conversation_is_read_as_written_or_refused(tmp_path, monkeypatch):
    monkeypatch.setattr(sessions, 'LAST_SESSION', tmp_path / 'last.json')
    def resume(record):
        sessions.LAST_SESSION.write_text(json.dumps(record))
        return sessions.read_last_session().resume
    record = {'provider': 'codex', 'conversation_id': 'chat', 'model': 'gemini-3.8-flash-high'}
    assert resume(record) == Ok(SavedConversation(Selection('codex', 'gemini-3.8-flash-high', None), 'chat'))
    assert 'malformed' in resume({**record, 'model': 7}).error.message
    assert 'no provider' in resume({'conversation_id': 'chat', 'model': 'gemini-3.8-flash'}).error.message


def test_failed_atomic_save_preserves_previous_record(monkeypatch, tmp_path):
    path = tmp_path / 'last.json'
    path.write_text('{"effort":"high"}')
    def fail_replace(*args):
        raise OSError('disk error')
    monkeypatch.setattr(sessions.os, 'replace', fail_replace)
    with pytest.raises(OSError, match='disk error'):
        write_last_session(path, {'effort': 'low'})
    assert json.loads(path.read_text()) == {'effort': 'high'}
    assert list(tmp_path.iterdir()) == [path]
