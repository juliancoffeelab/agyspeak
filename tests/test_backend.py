import base64
import json
import sys
import time
from pathlib import Path

import pytest

from agyspeak.providers import antigravity as backend
from agyspeak.providers.acp import ConnectionState
from agyspeak.providers.antigravity import AgyClient
from agyspeak.providers.contract import (
    DEFAULT_VOICE_PROMPT, AudioPart, AuthenticationRequired, Catalog, Conversation, McpServer, Model, Selection,
    SelectionUnavailable, TextDelta, ToolProgress, Turn,
)
from agyspeak.result import Err, Ok

SPEECH = McpServer('agyspeak', sys.executable, ('-m', 'agyspeak.mcp_server'), {'AGYSPEAK_SPEECH_SOCKET': 'speech.sock'})
PREAMBLE = backend.DEFAULT_PREAMBLE
NEW = Conversation(Selection('antigravity', None, None), None, False)


def ignore(event):
    pass


def refuse(call):
    return False


def send(client, conversation, text, audio=None, on_event=ignore, on_permission=refuse):
    """The turn of a send expected to succeed."""
    match client.send(conversation, text, audio, on_event, on_permission):
        case Ok(turn):
            return turn
        case Err(failed):
            raise AssertionError(failed.message) from failed.cause


def failure(client, conversation, text, on_event=ignore, on_permission=refuse):
    """The SendFailed of a send expected to fail."""
    result = client.send(conversation, text, None, on_event, on_permission)
    assert isinstance(result, Err), result
    return result.error


def saved(remote_id, model=None, effort=None):
    return Conversation(Selection('antigravity', model, effort), remote_id, True)


def offline_client():
    return AgyClient(
        binary='/usr/bin/false', speech_tools=SPEECH, preamble=PREAMBLE, yolo=False, turn_timeout=None,
        on_force_stop=None,
    )


def turn(response, conversation):
    return Turn(response, 'end_turn', {}, (), (), 0.0, Path('turn.log'), conversation)


@pytest.fixture(autouse=True)
def isolated_backend(monkeypatch, tmp_path):
    monkeypatch.setattr(backend, 'TURN_LOG_DIR', tmp_path / 'turns')
    monkeypatch.setattr(backend, 'AGY_WORKSPACE', tmp_path / 'workspace')
    monkeypatch.setattr(backend, 'ACP_DIAGNOSTIC_LOG', tmp_path / 'acp.log')


@pytest.fixture
def fake_agent(tmp_path):
    clients = []
    def make(timeout=None, yolo=False, force_stop=lambda: True, **settings):
        script = tmp_path / f'agent-{len(clients)}'
        script.write_text(f'#!{sys.executable}\n' + (Path(__file__).parent / 'fixtures/acp_agent.py').read_text())
        script.chmod(0o755)
        script.with_suffix('.json').write_text(json.dumps(settings))
        # Tests explicitly authorize cleanup of their own fake processes.
        client = AgyClient(
            binary=str(script), speech_tools=SPEECH, preamble=PREAMBLE, yolo=yolo, turn_timeout=timeout,
            on_force_stop=force_stop,
        )
        clients.append(client)
        def requests():
            return [json.loads(line) for line in script.with_suffix('.jsonl').read_text().splitlines()]
        return client, requests
    yield make
    for client in clients:
        client.close()


def test_audio_prompt_requests_native_viewing_with_spaces(tmp_path):
    clip = tmp_path / 'recording with spaces.wav'
    prompt = AgyClient.build_prompt('hello', clip)
    assert prompt.startswith('hello\n\n')
    assert f'Audio recording: "{clip.resolve()}"' in prompt
    assert 'native file-viewing tool' in prompt
    assert 'Do not use shell commands' in prompt


def test_text_only_prompt_is_unmodified():
    assert AgyClient.build_prompt('  hello  ', None) == 'hello'


def test_streaming_reuses_process_and_session_without_repeating_preamble(fake_agent):
    client, requests = fake_agent()
    events = []
    first = send(client, NEW, 'hello', on_event=events.append)
    process = client._connection.process
    second = send(client, first.conversation, 'again')
    assert first.response == second.response == 'Hej!'
    assert first.status == 'end_turn'
    assert first.usage['total_tokens'] == 42
    assert first.conversation == second.conversation == saved('acp-chat', 'other-model', 'high')
    assert client._connection.process is process
    methods = [r.get('method') for r in requests()]
    assert methods.count('initialize') == methods.count('session/new') == 1
    prompts = [r['params']['prompt'] for r in requests() if r.get('method') == 'session/prompt']
    assert PREAMBLE in prompts[0][0]['text']
    assert prompts[1] == [{'type': 'text', 'text': 'again'}]
    assert 'PRIVATE THOUGHT' not in first.response
    assert first.log_path != second.log_path
    assert 'agent_message_chunk' in first.log_path.read_text()
    assert [e.text for e in events if isinstance(e, TextDelta)] == ['Hej', '!']
    initialized = next(r for r in requests() if r.get('method') == 'initialize')
    assert initialized['params']['clientCapabilities'] == {}
    changes = [r['params'] for r in requests() if r.get('method') == 'session/set_config_option']
    # Nothing chosen: Antigravity's own model and thinking level are left alone.
    assert [(c['configId'], c['value']) for c in changes] == [('mode', 'default')]


def test_native_audio_is_sent_as_bytes_without_path_hack(fake_agent, tmp_path):
    client, requests = fake_agent()
    clip = tmp_path / 'recording with spaces.mp3'
    clip.write_bytes(b'fake audio')
    send(client, NEW, '', clip)
    blocks = next(r['params']['prompt'] for r in requests() if r.get('method') == 'session/prompt')
    assert blocks[1] == {'type': 'audio', 'mimeType': 'audio/mpeg', 'data': base64.b64encode(b'fake audio').decode()}
    assert 'Audio recording:' not in blocks[0]['text']
    assert DEFAULT_VOICE_PROMPT in blocks[0]['text']


def test_audio_capability_absent_uses_file_path(fake_agent, tmp_path):
    client, requests = fake_agent(audio=False)
    clip = tmp_path / 'clip.mp3'
    clip.write_bytes(b'fake')
    send(client, NEW, 'Listen', clip)
    blocks = next(r['params']['prompt'] for r in requests() if r.get('method') == 'session/prompt')
    assert len(blocks) == 1
    assert str(clip) in blocks[0]['text']
    assert 'native file-viewing tool' in blocks[0]['text']


@pytest.mark.parametrize('load', [False, True])
def test_saved_session_resumes_without_replaying_history_or_preamble(fake_agent, load):
    client, requests = fake_agent(load=load)
    assert send(client, saved('existing-chat'), 'Continue').response == 'Hej!'
    methods = [r.get('method') for r in requests()]
    assert ('session/load' if load else 'session/resume') in methods
    assert 'session/new' not in methods
    prompt = next(r['params'] for r in requests() if r.get('method') == 'session/prompt')
    assert prompt['sessionId'] == 'existing-chat'
    assert prompt['prompt'] == [{'type': 'text', 'text': 'Continue'}]


def test_missing_saved_session_is_not_silently_replaced(fake_agent):
    client, requests = fake_agent(missing=True)
    failed = failure(client, saved('missing-chat'), 'Continue')
    assert 'Session not found' in failed.message
    assert failed.binding == saved('missing-chat')
    assert not failed.submitted
    assert 'session/new' not in [r.get('method') for r in requests()]


def test_authentication_uses_native_personal_flow_once(fake_agent):
    client, requests = fake_agent(auth=True)
    send(client, NEW, 'hello')
    auth = [r for r in requests() if r.get('method') == 'authenticate']
    assert len(auth) == 1
    assert auth[0]['params'] == {'methodId': 'oauth-personal'}


@pytest.mark.parametrize('allow', [False, True])
def test_permission_response_uses_user_choice_and_does_not_retry_prompt(fake_agent, allow):
    client, requests = fake_agent(permission=True)
    turn = send(client, NEW, 'hello', on_permission=lambda params: allow)
    response = next(r for r in requests() if r.get('id') == 'permission-1')
    assert response['result']['outcome'] == {'outcome': 'selected', 'optionId': 'yes' if allow else 'no'}
    assert bool(turn.denied_actions) == (not allow)
    assert sum(r.get('method') == 'session/prompt' for r in requests()) == 1


@pytest.mark.parametrize('server', ['agyspeak', 'other'])
def test_only_agyspeaks_own_tools_run_without_asking(fake_agent, server):
    client, requests = fake_agent(permission=True, mcp_server=server)
    asked = []
    turn = send(client, NEW, 'say ok', on_permission=lambda call: asked.append(call.title) or False)
    response = next(r for r in requests() if r.get('id') == 'permission-1')
    own = server == 'agyspeak'
    assert asked == ([] if own else ['other_speak'])
    assert response['result']['outcome'] == {'outcome': 'selected', 'optionId': 'yes' if own else 'no'}
    assert bool(turn.denied_actions) is not own


def test_permissions_default_to_reject_and_unknown_client_methods_are_unsupported(fake_agent):
    client, requests = fake_agent(permission=True, unknown_request=True)
    assert send(client, NEW, 'hello').denied_actions
    reply = next(r for r in requests() if r.get('id') == 'unknown')
    assert reply['error']['code'] == -32601


def test_yolo_is_explicit_and_model_switch_uses_config(fake_agent):
    client, requests = fake_agent(permission=True, yolo=True)
    first = send(client, NEW, 'hello')
    assert not first.denied_actions
    send(client, saved('acp-chat', 'gemini-3.8-flash'), 'again')
    changes = [r['params'] for r in requests() if r.get('method') == 'session/set_config_option']
    assert any(c['configId'] == 'mode' and c['value'] == 'yolo' for c in changes)
    assert changes[-1]['value'] == 'gemini-3.8-flash'


def test_model_listing_runs_no_inference_and_is_asked_once(fake_agent):
    client, requests = fake_agent()
    assert client.catalog(None, ignore) == Ok(Catalog(
        models=tuple(
            Model(name, ('low', 'medium', 'high'), 'high') for name in ('gemini-3.8-flash', 'other-model')
        ),
        model='other-model',
    ))
    client.catalog(None, ignore)
    assert sum(r.get('method') == 'session/new' for r in requests()) == 1
    assert not any(r.get('method') == 'session/prompt' for r in requests())
    send(client, NEW, 'hello')  # takes the session the listing opened
    client.catalog(None, ignore)
    assert sum(r.get('method') == 'session/new' for r in requests()) == 1
    prompt = next(r for r in requests() if r.get('method') == 'session/prompt')
    assert PREAMBLE in prompt['params']['prompt'][0]['text']


def test_unavailable_selection_falls_back_to_antigravitys_own(fake_agent):
    client, requests = fake_agent()
    events = []
    turn = send(client, Conversation(Selection('antigravity', 'retired-model', 'low'), None, False), 'hello',
                on_event=events.append)
    assert SelectionUnavailable('model', 'retired-model', 'other-model') in events
    assert turn.conversation.selection == Selection('antigravity', 'other-model', 'low')


def test_new_conversation_starts_new_session_and_reapplies_preamble(fake_agent):
    client, requests = fake_agent()
    send(client, NEW, 'hello')
    send(client, NEW, 'new chat')
    assert sum(r.get('method') == 'session/new' for r in requests()) == 2
    prompts = [r['params']['prompt'] for r in requests() if r.get('method') == 'session/prompt']
    assert all(PREAMBLE in p[0]['text'] for p in prompts)


def test_timeout_kills_runtime_that_ignores_termination(fake_agent):
    client, requests = fake_agent(hang=True, timeout=0.1)
    assert isinstance(failure(client, NEW, 'hello').cause, TimeoutError)
    assert client._connection.process.poll() is not None


def test_callback_interruption_stops_runtime(fake_agent):
    client, requests = fake_agent()
    def interrupt(event):
        if isinstance(event, (TextDelta, ToolProgress)):
            raise KeyboardInterrupt
    failed = failure(client, NEW, 'hello', on_event=interrupt)
    assert failed.interrupted
    assert client._connection.process.poll() is not None
    # The prompt was out: the chat stays on its session and never resends it.
    assert failed.submitted
    assert failed.binding == saved('acp-chat', 'other-model', 'high')


def test_prompt_errors_are_not_retried(fake_agent):
    client, requests = fake_agent(prompt_error=True)
    failed = failure(client, NEW, 'hello')
    assert 'Model error' in failed.message
    assert failed.submitted
    assert sum(r.get('method') == 'session/prompt' for r in requests()) == 1


def test_effort_uses_separate_advertised_thinking_level(fake_agent):
    client, requests = fake_agent()
    first = send(client, NEW, 'hello')
    send(client, saved('acp-chat', None, 'low'), 'short answer please')
    last = send(client, saved('acp-chat', None, 'medium'), 'now think carefully')
    assert last.conversation.selection == Selection('antigravity', 'other-model', 'medium')
    assert first.conversation.selection.effort == 'high'
    config = [r['params'] for r in requests() if r.get('method') == 'session/set_config_option']
    assert [c['value'] for c in config if c['configId'] == 'thinking_level'] == ['low', 'medium']
    assert sum(r.get('method') == 'session/new' for r in requests()) == 1


def test_runtime_diagnostics_are_logged_without_becoming_ui_events(fake_agent):
    dump = 'Sign in status: {"url": "https://example.com", "account": "internal"}'
    client, requests = fake_agent(diagnostic=dump, auth=True)
    events = []
    send(client, NEW, 'hello', on_event=events.append)
    client.close()
    assert dump in backend.ACP_DIAGNOSTIC_LOG.read_text()
    assert dump not in repr(events)
    assert AuthenticationRequired('Antigravity') in events


def test_model_listing_logs_startup_diagnostics_without_inference(fake_agent):
    client, requests = fake_agent(diagnostic='account status https://example.com')
    client.catalog(None, ignore)
    client.close()
    assert 'account status https://example.com' in backend.ACP_DIAGNOSTIC_LOG.read_text()
    assert not any(r.get('method') == 'session/prompt' for r in requests())


def test_timeout_also_applies_while_agent_continuously_streams(fake_agent):
    client, requests = fake_agent(stream_forever=True, timeout=0.05)
    assert isinstance(failure(client, NEW, 'hello').cause, TimeoutError)
    assert client._connection.process.poll() is not None


def test_runtime_exit_is_reported_without_retry(fake_agent):
    client, requests = fake_agent(crash=True)
    failed = failure(client, NEW, 'hello')
    assert 'exited during session/prompt' in failed.message
    assert 'internal account info' not in failed.message
    assert str(backend.ACP_DIAGNOSTIC_LOG) in failed.message
    assert 'internal account info' in backend.ACP_DIAGNOSTIC_LOG.read_text()
    assert sum(r.get('method') == 'session/prompt' for r in requests()) == 1


def test_shutdown_stops_children_holding_pipes_after_parent_exits(fake_agent):
    approvals = []
    client, requests = fake_agent(linger_child=True, force_stop=lambda: approvals.append(True) or True)
    send(client, NEW, 'hello')
    connection = client._connection
    started = time.monotonic()
    client.close()
    assert time.monotonic() - started < 5
    assert connection.process.poll() is not None
    assert all(not thread.is_alive() for thread in connection.readers)
    assert approvals == [True]
    connection.close()  # Closing twice must not signal a reused process group.


@pytest.mark.parametrize('save_child', [False, True])
def test_orderly_shutdown_allows_parent_and_child_to_finish_saving(fake_agent, save_child):
    client, requests = fake_agent(save_on_eof=True, save_child=save_child)
    send(client, NEW, 'hello')
    connection = client._connection
    signals = []
    original_signal = connection._signal_group
    def signal_group(sig):
        signals.append(sig)
        original_signal(sig)
    connection._signal_group = signal_group
    binary = Path(client._binary)
    client.close()
    assert binary.with_suffix('.saved').read_text() == 'saved on orderly exit'
    if save_child:
        assert binary.with_suffix('.child-saved').read_text() == 'child save complete'
    assert signals == []


@pytest.mark.parametrize('with_prompt', [False, True])
def test_shutdown_keeps_waiting_without_explicit_force_approval(fake_agent, with_prompt):
    choices = []
    client, requests = fake_agent(
        save_on_eof=True, save_child=True, save_delay=2.3,
        force_stop=(lambda: choices.append(False) or False) if with_prompt else None,
    )
    send(client, NEW, 'hello')
    connection = client._connection
    signals = []
    original_signal = connection._signal_group
    def signal_group(sig):
        signals.append(sig)
        original_signal(sig)
    connection._signal_group = signal_group
    client.close()
    assert Path(client._binary).with_suffix('.child-saved').read_text() == 'child save complete'
    assert signals == []
    assert choices == ([False] if with_prompt else [])


def test_interrupted_shutdown_is_retryable_and_connection_cannot_be_reused(fake_agent, monkeypatch):
    client, requests = fake_agent()
    first = send(client, NEW, 'hello')
    connection = client._connection
    wait = connection._wait_for_group
    def interrupt(timeout):
        raise KeyboardInterrupt
    monkeypatch.setattr(connection, '_wait_for_group', interrupt)
    with pytest.raises(KeyboardInterrupt):
        client.close()
    assert connection.state is ConnectionState.CLOSING
    assert not connection.usable
    with pytest.raises(RuntimeError, match='closing'):
        connection.request('session/new', {}, 60, None)
    monkeypatch.setattr(connection, '_wait_for_group', wait)
    assert send(client, first.conversation, 'continue').response == 'Hej!'
    assert connection.state is ConnectionState.CLOSED
    assert client._connection is not connection
    assert any(r.get('method') == 'session/resume' for r in requests())


def test_context_manager_closes_client_even_when_job_fails(fake_agent):
    client, requests = fake_agent()
    connection = None
    with pytest.raises(ValueError, match='job failed'):
        with client:
            send(client, NEW, 'hello')
            connection = client._connection
            raise ValueError('job failed')
    assert client._connection is None
    assert connection.state is ConnectionState.CLOSED
    assert connection.process.poll() is not None


def test_timeout_cancels_active_prompt_before_orderly_shutdown(fake_agent):
    approvals = []
    client, requests = fake_agent(
        await_cancel=True, timeout=0.1, force_stop=lambda: approvals.append(True) or True,
    )
    failure(client, NEW, 'hello')
    assert any(r.get('method') == 'session/cancel' for r in requests())
    assert approvals == []


def test_interrupted_permission_prompt_returns_cancelled_outcome(fake_agent):
    client, requests = fake_agent(permission=True)
    def interrupt(params):
        raise KeyboardInterrupt
    assert failure(client, NEW, 'hello', on_permission=interrupt).interrupted
    messages = requests()
    reply = next(r for r in messages if r.get('id') == 'permission-1')
    assert reply['result']['outcome'] == {'outcome': 'cancelled'}
    assert any(r.get('method') == 'session/cancel' for r in messages)


def test_second_interrupt_during_cancellation_still_closes_connection(fake_agent, monkeypatch):
    client, requests = fake_agent()
    connection = client._connect()
    def interrupt_cancel(*args):
        raise KeyboardInterrupt
    monkeypatch.setattr(connection, 'cancel', interrupt_cancel)
    def fail_callback(event):
        if isinstance(event, ToolProgress):
            raise RuntimeError('callback failed')
    assert failure(client, NEW, 'hello', on_event=fail_callback).interrupted
    assert connection.state is ConnectionState.CLOSED
    assert not connection.usable
    assert connection.process.poll() is not None


def test_effort_survives_saving_and_resuming(fake_agent, monkeypatch, tmp_path):
    from agyspeak import sessions
    monkeypatch.setattr(sessions, 'STATE_DIR', tmp_path)
    monkeypatch.setattr(sessions, 'LAST_SESSION', tmp_path / 'last.json')
    monkeypatch.setattr(sessions, 'SESSIONS', tmp_path / 'sessions.jsonl')
    first, _ = fake_agent()
    with first:
        conversation = send(first, Conversation(Selection('antigravity', None, 'low'), None, False), 'hello').conversation
        sessions.save(sessions.Change(conversation.selection, conversation.remote_id, 'af_heart', False, None))
        sessions.log_session(conversation.selection, conversation.remote_id, 'test chat')
    resume = sessions.read_last_session().resume
    entry = sessions.load_sessions()[0]
    assert (entry.remote_id, entry.model) == ('acp-chat', 'other-model')
    assert entry.conversation == resume == Ok(sessions.SavedConversation(
        Selection('antigravity', 'other-model', 'low'), 'acp-chat',
    ))
    resumed, requests = fake_agent()
    with resumed:
        turn = send(resumed, Conversation(resume.value.selection, resume.value.remote_id, True), 'continue')
        assert turn.conversation.selection.effort == 'low'
        changes = [r['params'] for r in requests() if r.get('method') == 'session/set_config_option']
        assert [c['value'] for c in changes if c['configId'] == 'thinking_level'] == ['low']


def test_permission_includes_tool_details_from_previous_updates(fake_agent):
    client, requests = fake_agent(permission=True, partial_permission=True)
    choices = []
    send(client, NEW, 'hello', on_permission=lambda params: choices.append(params) or False)
    assert choices[0].title == 'Read recording'
    assert choices[0].arguments == {'Path': '/tmp/clip.wav'}


def test_audio_parts_are_sent_in_order_before_final_answer(monkeypatch, tmp_path: Path):
    original = tmp_path / 'long.wav'
    original.touch()
    parts = [tmp_path / f'part-{i}.wav' for i in range(3)]
    monkeypatch.setattr(backend, 'split_recording', lambda path: parts)
    client = offline_client()
    calls = []
    def send_part(conversation, text, audio, on_event, on_permission, progress):
        calls.append((text, audio, conversation.remote_id))
        response = f'Received part {len(calls)}/3.' if len(calls) < 3 else 'Full answer.'
        return turn(response, saved('same-chat'))
    monkeypatch.setattr(client, '_send_once', send_part)
    events = []
    result = send(client, NEW, 'Explain the Swedish words.', original, on_event=events.append)
    assert [call[1] for call in calls] == parts
    assert [call[2] for call in calls] == [None, 'same-chat', 'same-chat']
    assert 'final part 3/3' in calls[-1][0]
    assert 'Explain the Swedish words.' in calls[-1][0]
    assert result.response == 'Full answer.'
    assert result.conversation == saved('same-chat')
    assert [e.index for e in events if isinstance(e, AudioPart)] == [1, 2, 3]


def test_audio_part_failure_stops_remaining_parts(monkeypatch, tmp_path: Path):
    original = tmp_path / 'long.wav'
    original.touch()
    monkeypatch.setattr(backend, 'split_recording', lambda path: [Path('one.wav'), Path('two.wav')])
    client = offline_client()
    calls = []
    def send_part(*args):
        calls.append(args)
        return turn('This request was blocked by Gemini filters.', saved('same-chat'))
    monkeypatch.setattr(client, '_send_once', send_part)
    result = send(client, NEW, 'Listen.', original)
    assert len(calls) == 1
    assert 'Stopped at audio part 1/2' in result.notes[-1]


def test_multipart_audio_only_streams_final_answer_text(monkeypatch, tmp_path):
    clip = tmp_path / 'long.wav'
    clip.touch()
    monkeypatch.setattr(backend, 'split_recording', lambda path: [Path('one.wav'), Path('two.wav')])
    client = offline_client()
    calls = []
    def send_part(conversation, text, part, on_event, on_permission, progress):
        calls.append(part)
        response = 'Received part 1/2.' if len(calls) == 1 else 'Final answer.'
        on_event(TextDelta(response))
        return turn(response, saved('same-chat'))
    monkeypatch.setattr(client, '_send_once', send_part)
    events = []
    send(client, NEW, 'Listen', clip, on_event=events.append)
    assert [event.text for event in events if isinstance(event, TextDelta)] == ['Final answer.']


def test_interruption_before_submission_keeps_session_and_pending_preamble(fake_agent):
    client, requests = fake_agent()
    def interrupt(event):
        if isinstance(event, SelectionUnavailable):
            raise KeyboardInterrupt
    failed = failure(client, Conversation(Selection('antigravity', 'retired-model', None), None, False), 'hello',
                     on_event=interrupt)
    assert failed.interrupted and not failed.submitted
    binding = failed.binding
    assert (binding.remote_id, binding.prompted) == ('acp-chat', False)
    # Nothing was in flight, so the session is still open: the next send goes
    # there, with the preamble still pending.
    send(client, binding, 'hello')
    methods = [r.get('method') for r in requests()]
    assert methods.count('session/new') == 1
    assert 'session/resume' not in methods
    prompts = [r['params']['prompt'] for r in requests() if r.get('method') == 'session/prompt']
    assert len(prompts) == 1 and PREAMBLE in prompts[0][0]['text']
