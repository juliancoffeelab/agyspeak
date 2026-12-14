import json
import sys
from pathlib import Path

import pytest

from agyspeak.providers import codex
from agyspeak.providers.codex import CodexClient
from agyspeak.providers.contract import (
    DEFAULT_VOICE_PROMPT, AuthenticationRequired, Catalog, Conversation, McpServer, Model, Selection,
    SelectionUnavailable, TextDelta, ToolProgress,
)
from agyspeak.result import Err, Ok

SPEECH = McpServer('agyspeak', sys.executable, ('-m', 'agyspeak.mcp_server'), {'AGYSPEAK_SPEECH_SOCKET': 'speech.sock'})
NEW = Conversation(Selection('codex', None, None), None, False)


def ignore(event):
    pass


def send(client, conversation, text, audio=None, on_event=ignore, on_permission=lambda call: False):
    """The turn of a send expected to succeed."""
    match client.send(conversation, text, audio, on_event, on_permission):
        case Ok(turn):
            return turn
        case Err(failed):
            raise AssertionError(failed.message) from failed.cause


def failure(client, conversation, text):
    """The SendFailed of a send expected to fail."""
    result = client.send(conversation, text, None, ignore, lambda call: False)
    assert isinstance(result, Err), result
    return result.error


@pytest.fixture
def fake_codex(monkeypatch, tmp_path):
    for name in ('CODEX_HOME', 'CODEX_WORKSPACE', 'CODEX_DIAGNOSTIC_LOG', 'TURN_LOG_DIR'):
        monkeypatch.setattr(codex, name, tmp_path / name.lower())
    opened = []
    monkeypatch.setattr(codex.webbrowser, 'open', opened.append)
    clients = []
    def make(preamble=codex.DEFAULT_PREAMBLE, timeout=None, **settings):
        script = tmp_path / f'codex-{len(clients)}'
        script.write_text(f'#!{sys.executable}\n' + (Path(__file__).parent / 'fixtures/codex_app_server.py').read_text())
        script.chmod(0o755)
        script.with_suffix('.json').write_text(json.dumps(settings))
        client = CodexClient(
            binary=str(script), speech_tools=SPEECH, preamble=preamble, yolo=False, turn_timeout=timeout,
        )
        clients.append(client)
        def requests():
            return [json.loads(line) for line in script.with_suffix('.jsonl').read_text().splitlines()]
        return client, requests
    make.opened = opened
    yield make
    for client in clients:
        client.close()


def test_turn_streams_every_message_once_and_keeps_the_thread(fake_codex):
    client, requests = fake_codex()
    events = []
    first = send(client, NEW, 'hello', on_event=events.append)
    second = send(client, first.conversation, 'again')
    assert first.response == second.response == 'Hej from Codex\n\nDone.'
    assert ''.join(e.text for e in events if isinstance(e, TextDelta)) == first.response
    assert first.status == 'completed'
    assert first.usage['total_tokens'] == 42
    assert first.conversation == Conversation(Selection('codex', 'astra-test', 'low'), 'codex-thread', True)
    assert 'item/agentMessage/delta' in first.log_path.read_text()
    methods = [r.get('method') for r in requests()]
    assert methods.count('initialize') == methods.count('thread/start') == 1
    started = next(r['params'] for r in requests() if r.get('method') == 'thread/start')
    assert (started['sandbox'], started['approvalPolicy']) == ('read-only', 'untrusted')
    turns = [r['params'] for r in requests() if r.get('method') == 'turn/start']
    assert codex.DEFAULT_PREAMBLE in turns[0]['input'][0]['text']
    assert turns[1]['input'] == [{'type': 'text', 'text': 'again', 'text_elements': []}]
    assert (turns[0]['model'], turns[0]['effort']) == ('astra-test', 'low')


def test_recording_is_attached_by_path(fake_codex, tmp_path):
    clip = tmp_path / 'clip.wav'
    clip.write_bytes(b'RIFF')
    client, requests = fake_codex(preamble=None)
    send(client, NEW, '', clip)
    sent = next(r['params']['input'] for r in requests() if r.get('method') == 'turn/start')
    assert sent[0]['text'] == DEFAULT_VOICE_PROMPT
    assert sent[1] == {'type': 'localAudio', 'path': str(clip.resolve())}


def test_catalog_lists_only_audio_models_without_sign_in_and_unavailable_selection_falls_back(fake_codex):
    client, requests = fake_codex(signed_out=True)
    assert client.catalog(None, ignore) == Ok(Catalog(
        models=(Model('astra-test', ('low', 'high', 'persistent'), 'low'),),
        model='astra-test',
    ))
    assert not any(r.get('method', '').startswith('account/') for r in requests())
    events = []
    send(client, Conversation(Selection('codex', 'retired', 'extreme'), None, False), 'hello',
         on_event=events.append)
    assert events[:3] == [
        SelectionUnavailable('model', 'retired', 'astra-test'),
        SelectionUnavailable('effort', 'extreme', 'low'),
        AuthenticationRequired('Codex'),
    ]
    assert fake_codex.opened == ['https://example.com/login']


def test_saved_thread_is_resumed_without_preamble_and_a_missing_one_is_not_replaced(fake_codex):
    client, requests = fake_codex()
    saved = Conversation(Selection('codex', 'astra-test', 'high'), 'saved-thread', True)
    assert send(client, saved, 'continue').conversation == saved
    turn = next(r['params'] for r in requests() if r.get('method') == 'turn/start')
    assert turn['input'][0]['text'] == 'continue'
    assert (turn['threadId'], turn['effort']) == ('saved-thread', 'high')
    assert not any(r.get('method') == 'thread/start' for r in requests())

    missing, requests = fake_codex(missing=True)
    gone = Conversation(Selection('codex', None, None), 'gone', True)
    failed = failure(missing, gone, 'continue')
    assert 'thread not found' in failed.message
    assert failed.binding == gone
    assert not any(r.get('method') in ('thread/start', 'turn/start') for r in requests())


@pytest.mark.parametrize('allow', [True, False])
def test_approval_request_uses_the_users_choice(fake_codex, allow):
    client, requests = fake_codex(approval=True)
    asked = []
    turn = send(client, NEW, 'list my home', on_permission=lambda call: asked.append(call) or allow)
    assert asked == [ToolProgress('call-1', 'shell', {'CommandLine': 'ls ~'})]
    reply = next(r for r in requests() if r.get('id') == 'approval-1')
    assert reply['result'] == {'decision': 'accept' if allow else 'decline'}
    assert bool(turn.denied_actions) is not allow



@pytest.mark.parametrize('allow', [True, False])
def test_mcp_tool_approval_uses_the_users_choice(fake_codex, allow):
    client, requests = fake_codex(mcp_approval='other')
    asked = []
    turn = send(client, NEW, 'say ok', on_permission=lambda call: asked.append(call) or allow)
    assert asked == [ToolProgress('', 'other_speak', {'text': 'ok'})]
    reply = next(r for r in requests() if r.get('id') == 'approval-2')
    assert reply['result'] == ({'action': 'accept', 'content': {}} if allow else {'action': 'decline'})
    assert bool(turn.denied_actions) is not allow


def test_agyspeaks_own_tools_run_without_asking(fake_codex):
    client, requests = fake_codex(mcp_approval='agyspeak')
    turn = send(client, NEW, 'say ok', on_permission=lambda call: pytest.fail('asked to approve a speech tool'))
    reply = next(r for r in requests() if r.get('id') == 'approval-2')
    assert reply['result'] == {'action': 'accept', 'content': {}}
    assert not turn.denied_actions

def test_failed_turn_is_reported_and_not_retried(fake_codex):
    client, requests = fake_codex(fail=True)
    assert 'usage limit reached' in failure(client, NEW, 'hello').message
    assert sum(r.get('method') == 'turn/start' for r in requests()) == 1


def test_timeout_interrupts_the_turn_and_the_thread_resumes_on_a_fresh_process(fake_codex):
    client, requests = fake_codex(hang=True, timeout=0.2)
    failed = failure(client, NEW, 'hello')
    assert isinstance(failed.cause, TimeoutError)
    assert client._server is None
    assert failed.submitted
    assert failed.binding == Conversation(Selection('codex', 'astra-test', 'low'), 'codex-thread', True)
    interrupt = next(r['params'] for r in requests() if r.get('method') == 'turn/interrupt')
    assert interrupt == {'threadId': 'codex-thread', 'turnId': 'turn-1'}


def test_a_thread_that_never_started_a_turn_is_replaced_not_resumed(fake_codex):
    client, requests = fake_codex()
    turn = send(client, Conversation(Selection('codex', None, None), 'unstarted', False), 'hello')
    assert turn.conversation.remote_id == 'codex-thread'
    methods = [r.get('method') for r in requests()]
    assert 'thread/resume' not in methods and methods.count('thread/start') == 1
    sent = next(r['params'] for r in requests() if r.get('method') == 'turn/start')
    assert codex.DEFAULT_PREAMBLE in sent['input'][0]['text']
