import json
from pathlib import Path
from types import SimpleNamespace

import numpy as np
import pytest

from agyspeak import cli, models, recording, render, sessions, voice
from agyspeak.chat import Chat
from agyspeak.providers.contract import (
    AuthenticationRequired, Catalog, Conversation, Model, Selection, SendFailed, TextDelta, ToolProgress, Turn,
)
from agyspeak.result import Err, Ok
from agyspeak.speech import Load, SpeechFailed, Status, Unload


class FakeStream:
    def __init__(self):
        self.lines = []
        self.requested = []
        self.finished = False
        self.cancelled = False

    def append(self, lines, requested):
        assert not self.finished and not self.cancelled
        self.lines.extend(lines)
        self.requested.extend(requested)
        return Ok(True)

    def finish(self):
        self.finished = True


class FakeSpeech:
    """Takes speech requests without rendering or playing anything."""

    def __init__(self):
        self.submitted = []
        self.streams = []
        self.last_error = None

    def submit(self, request):
        self.submitted.append(request)
        return Ok(None)

    def open_stream(self):
        self.streams.append(FakeStream())
        return Ok(self.streams[-1])

    def cancel_stream(self, stream):
        stream.cancelled = True

    def stop(self):
        return True

    def status(self):
        return Status(None, 0, {'kokoro': ['a'], 'qwen': [], 'kokoro-sv': []}, self.last_error)

    def close(self, timeout):
        return True


def _mode(voice_name='bm_fable', enabled=False):
    return voice.VoiceMode(FakeSpeech(), voice_name, enabled)


class _Buffer:
    def __init__(self, text: str) -> None:
        self.text = text
        self.submitted = False

    def validate_and_handle(self) -> None:
        self.submitted = True


def _event(text: str) -> tuple[SimpleNamespace, _Buffer]:
    buffer = _Buffer(text)
    event = SimpleNamespace(app=SimpleNamespace(current_buffer=buffer))
    return event, buffer


def test_enter_on_empty_prompt_starts_audio() -> None:
    event, buffer = _event("")

    cli._submit_or_record(event)

    assert buffer.text == "/a"
    assert buffer.submitted


def test_enter_with_text_submits_text_unchanged() -> None:
    event, buffer = _event("hello")

    cli._submit_or_record(event)

    assert buffer.text == "hello"
    assert buffer.submitted


def test_display_path_shortens_home_directory() -> None:
    assert render.display_path(Path.home() / ".cache" / "agyspeak" / "clip.wav") == (
        "~/.cache/agyspeak/clip.wav"
    )
    assert render.display_path(Path("/tmp/clip.wav")) == "/tmp/clip.wav"


def test_cancelling_recording_leaves_no_background_stdin_reader(monkeypatch) -> None:
    class Recorder:
        sample_rate = 16000
        rms = 0.0
        elapsed = 0.1
        stopped = False

        def start(self):
            return Ok(None)

        def stop(self) -> np.ndarray:
            self.stopped = True
            return np.zeros(16000, dtype=np.float32)

    recorder = Recorder()
    monkeypatch.setattr(recording.sys, "stdin", SimpleNamespace(fileno=lambda: 42))
    monkeypatch.setattr(
        recording.select,
        "select",
        lambda *args: (_ for _ in ()).throw(KeyboardInterrupt),
    )

    assert recording.record(recorder) is None
    assert recorder.stopped


def test_recording_input_accepts_carriage_return(monkeypatch) -> None:
    monkeypatch.setattr(recording.select, "select", lambda *args: ([42], [], []))
    monkeypatch.setattr(recording.os, "read", lambda fd, size: b"\r")

    assert recording.recording_input(42, 0.05) == "stop"


def test_recording_input_accepts_ctrl_c_byte(monkeypatch) -> None:
    monkeypatch.setattr(recording.select, "select", lambda *args: ([42], [], []))
    monkeypatch.setattr(recording.os, "read", lambda fd, size: b"\x03")

    assert recording.recording_input(42, 0.05) == "cancel"


def test_voice_mode_loads_narrates_and_unloads() -> None:
    mode = _mode()
    mode.toggle()
    mode.narrate("**Hello.** How are you?")
    mode.toggle()

    load, play, unload = mode.speech.submitted
    assert load == Load("kokoro", "bm_fable")
    assert [line.text for line in play.lines] == ["Hello. How are you?"]
    assert play.lines[0].speed == voice.VOICE_MODE_SPEED
    assert play.requested[0]["speed"] == voice.VOICE_MODE_SPEED
    assert play.requested[0]["pause_before"] == 0.0
    assert play.pause == 0.0
    assert unload == Unload("all")


def test_repeat_narrates_the_last_model_reply() -> None:
    mode = _mode("af_heart", True)

    result = cli._repeat_last("**Hello.** Still here.", mode)

    assert result == Ok("[dim]replaying last model reply[/dim]")
    [play] = mode.speech.submitted
    assert [line.text for line in play.lines] == ["Hello. Still here."]


def test_repeat_requires_a_reply_and_voice_mode() -> None:
    assert "no model reply" in cli._repeat_last("", _mode(enabled=True)).value
    assert "voice mode is off" in cli._repeat_last("Hello", _mode()).value


def test_narration_forwards_options_and_reports_malformed_scope() -> None:
    mode = _mode("af_heart", True)
    assert mode.narrate('<speak voice="Lars" speed="0.9">Hej</speak>') == Ok(None)
    [play] = mode.speech.submitted
    assert (play.lines[0].voice, play.lines[0].speed, play.lines[0].engine) == ("Lars", 0.9, "kokoro-sv")
    assert play.requested[0]["voice"] == "Lars"
    assert not Ok.good(mode.narrate("<speak>Hej"))
    assert len(mode.speech.submitted) == 1


def test_last_model_reply_survives_session_updates(monkeypatch, tmp_path) -> None:
    monkeypatch.setattr(sessions, "STATE_DIR", tmp_path)
    monkeypatch.setattr(sessions, "LAST_SESSION", tmp_path / "last_session.json")
    selection = Selection("antigravity", "gemini-test", "high")

    sessions.save(sessions.Change(selection, "conversation-1", "af_heart", True, "Last model reply"))
    sessions.save(sessions.Change(selection, "conversation-1", "am_echo", False, None))

    state = sessions.read_last_session()
    assert state.last_response == "Last model reply"
    assert state.voice == "am_echo"


def test_speech_commands_control_harness_models() -> None:
    mode = _mode()

    assert "loading kokoro" in mode.command("load").value
    assert "loading qwen" in mode.command("load qwen").value
    assert "unloading kokoro" in mode.command("unload kokoro").value
    assert "speech stopped" in mode.command("stop").value
    assert not Ok.good(mode.command("load typo"))
    assert mode.speech.submitted == [Load("kokoro", "bm_fable"), Load("qwen", "bm_fable"), Unload("kokoro")]


def test_speech_status_shows_loaded_models_and_error() -> None:
    mode = _mode()
    mode.speech.last_error = SpeechFailed("bad voice", None)

    result = mode.command("status").value

    assert "idle" in result
    assert "kokoro a" in result
    assert "last error" in result


def test_voice_mode_routes_swedish_and_returns_to_selected_voice() -> None:
    mode = _mode('bm_fable', True)
    assert mode.narrate('In Swedish: <swedish>bokstaven S</swedish>. Now English.') == Ok(None)
    [play] = mode.speech.submitted
    assert [(line['text'], line['voice']) for line in play.requested] == [
        ('In Swedish:', 'bm_fable'), ('bokstaven S', 'Klara'),
        ('. Now English.', 'bm_fable'),
    ]
    assert play.requested[1]['engine'] == 'auto'
    assert play.requested[1]['language'] == 'sv'
    assert [line.engine for line in play.lines] == ['kokoro', 'kokoro-sv', 'kokoro']


def test_tool_description_includes_file_and_read_range() -> None:
    path = Path.home() / '.cache/agyspeak/recordings/clip.wav'
    assert render.tool_description(ToolProgress('call', 'read_file', {
            'Path': str(path), 'StartLine': 1, 'EndLine': 20, 'ByteOffset': 500,
        })) == 'read_file · ~/.cache/agyspeak/recordings/clip.wav · lines 1–20 · byte 500'


def test_tool_description_shows_command_without_interpreting_markup() -> None:
    assert render.tool_description(ToolProgress('call', 'run_command', {'CommandLine': 'tail -n 20 [file]'})) == 'run_command · tail -n 20 [file]'
    assert render.tool_description(ToolProgress('call', 'read_file', {})) == 'read_file'


def test_tool_description_shows_search_query_and_url() -> None:
    for tool, params in [
        ('search_web', {'query': 'Swedish pronunciation dvärgarnas'}),
        ('read_url_content', {'Url': 'https://example.com/svenska'}),
    ]:
        description = render.tool_description(ToolProgress('call', tool, params))
        assert next(iter(params.values())) in description


def test_unknown_tool_shows_arguments_and_bounds_multiline_details() -> None:
    description = render.tool_description(ToolProgress('call', 'new_tool', {
        'toolSummary': 'Look up a reference', 'request': {'term': 'hej'},
        'text': 'a long line\n' * 100,
    }))
    assert 'Look up a reference' in description
    assert 'request={"term": "hej"}' in description
    assert '\n' not in description
    assert len(description) <= len('new_tool · ') + 240
    assert description.endswith('…')


class FakeProvider:
    """A provider whose send is the test's function of (conversation, text, on_event, on_permission),
    returning the Result a provider's send would."""

    name = 'antigravity'
    label = 'Test'

    def __init__(self, reply):
        self.reply = reply
        self.sent = []

    def catalog(self, resume, on_event):
        raise AssertionError('not asked for its catalog')

    def send(self, conversation, text, audio, on_event, on_permission):
        self.sent.append((conversation, text))
        return self.reply(conversation, text, on_event, on_permission)

    def close(self):
        pass


def _turn(response, conversation):
    return Turn(response, 'end_turn', {}, (), (), 0.0, Path('turn.log'), conversation)


def _answered(response, remote_id='chat-1'):
    """A reply function answering `response` on remote conversation `remote_id`."""
    def reply(conversation, text, on_event, on_permission):
        return Ok(_turn(response, Conversation(conversation.selection, remote_id, True)))
    return reply


def _terminal(reply, voice_mode):
    provider = FakeProvider(reply)
    chat = Chat({'antigravity': provider}, Conversation(Selection('antigravity', 'test', None), None, False),
                voice_mode, '')
    return cli.Terminal(chat, None, None), provider


@pytest.fixture
def quiet_sessions(monkeypatch, tmp_path):
    monkeypatch.setattr(sessions, 'STATE_DIR', tmp_path)
    monkeypatch.setattr(sessions, 'LAST_SESSION', tmp_path / 'last.json')
    monkeypatch.setattr(sessions, 'SESSIONS', tmp_path / 'sessions.jsonl')
    return tmp_path


def test_send_asks_for_permission_once_defaulting_to_no(monkeypatch, quiet_sessions):
    choices = []
    def reply(conversation, text, on_event, on_permission):
        assert on_permission(ToolProgress('call', 'Read recording', {'Path': '/tmp/a.wav'}))
        return _answered('Hej!')(conversation, text, on_event, on_permission)
    terminal, _ = _terminal(reply, _mode())
    monkeypatch.setattr(cli.Confirm, 'ask', lambda *args, **kwargs: choices.append(kwargs) or True)
    monkeypatch.setattr(cli, 'render_turn', lambda *args: None)
    terminal.send('hello', None)
    assert terminal.chat.last_response == 'Hej!'
    assert choices[0]['default'] is False


def test_interrupted_first_send_keeps_its_conversation_and_never_resends(monkeypatch, quiet_sessions):
    """Interrupted just after the remote conversation was allocated, then again
    after the prompt was submitted: each next send targets the same id, the
    provider stays locked, and nothing is sent twice."""
    def interrupted(submitted):
        def reply(conversation, text, on_event, on_permission):
            binding = Conversation(conversation.selection, 'chat-1', submitted)
            return Err(SendFailed('Test', binding, submitted, KeyboardInterrupt()))
        return reply
    terminal, provider = _terminal(interrupted(False), _mode())
    chat = terminal.chat
    monkeypatch.setattr(cli, 'render_turn', lambda *args: None)

    terminal.send('first', None)
    assert chat.conversation == Conversation(Selection('antigravity', 'test', None), 'chat-1', False)
    assert chat.saved_id is None  # never prompted, so nothing to resume
    assert not (quiet_sessions / 'sessions.jsonl').exists()

    provider.reply = interrupted(True)
    terminal.send('second', None)
    assert provider.sent[-1][0].remote_id == 'chat-1'
    assert chat.conversation.prompted
    assert json.loads((quiet_sessions / 'last.json').read_text())['conversation_id'] == 'chat-1'
    assert [json.loads(line)['title'] for line in (quiet_sessions / 'sessions.jsonl').read_text().splitlines()] == [
        'second',
    ]

    provider.reply = _answered('Done.')
    terminal.send('third', None)
    assert [(conversation.remote_id, conversation.prompted, text) for conversation, text in provider.sent] == [
        (None, False, 'first'), ('chat-1', False, 'second'), ('chat-1', True, 'third'),
    ]
    # Locked to its provider all along.
    codex = {'codex': Catalog((Model('astra-test', ('low',), 'low'),), 'astra-test')}
    labels = {'antigravity': 'Test', 'codex': 'Codex'}
    assert models.select_model(chat.conversation, codex, labels, 'astra-test').error == models.Locked(
        'astra-test', 'Codex', 'Test',
    )


def test_notices_show_only_structured_sign_in_message(monkeypatch):
    import io
    from rich.console import Console

    output = io.StringIO()
    monkeypatch.setattr(render, 'console', Console(file=output, width=120))
    render.agent_notice({'event': 'diagnostic', 'text': 'Sign in info https://example.com {account dump}'})
    assert output.getvalue() == ''
    render.agent_notice(AuthenticationRequired('Antigravity'))
    assert output.getvalue().strip() == 'Sign in to Antigravity in your browser to continue.'


def test_force_stop_prompt_defaults_to_waiting(monkeypatch):
    choices = []
    monkeypatch.setattr(cli.Confirm, 'ask', lambda *args, **kwargs: choices.append(kwargs) or False)
    assert cli._confirm_force_stop() is False
    assert choices[0]['default'] is False


def test_interrupted_force_stop_prompt_keeps_waiting(monkeypatch):
    def interrupt(*args, **kwargs):
        raise KeyboardInterrupt
    monkeypatch.setattr(cli.Confirm, 'ask', interrupt)
    assert cli._confirm_force_stop() is False


def _run_cli(monkeypatch, tmp_path, options, commands, saved=None):
    """Run the terminal chat against the offline ACP peer."""
    import sys
    from typer.testing import CliRunner
    from agyspeak.providers import antigravity as backend, codex

    script = tmp_path / 'agent'
    script.write_text(f'#!{sys.executable}\n' + (Path(__file__).parent / 'fixtures/acp_agent.py').read_text())
    script.chmod(0o755)
    script.with_suffix('.json').write_text('{}')
    last = tmp_path / 'last.json'
    if saved:
        last.write_text(json.dumps(saved))
    for name in ('TURN_LOG_DIR', 'AGY_WORKSPACE', 'ACP_DIAGNOSTIC_LOG'):
        monkeypatch.setattr(backend, name, tmp_path / name.lower())
    monkeypatch.setattr(sessions, 'STATE_DIR', tmp_path)
    monkeypatch.setattr(sessions, 'LAST_SESSION', last)
    monkeypatch.setattr(sessions, 'SESSIONS', tmp_path / 'sessions.jsonl')
    lines = iter([*commands, '/q'])
    monkeypatch.setattr(cli, 'PromptSession', lambda **kwargs: SimpleNamespace(prompt=lambda *args: next(lines)))
    monkeypatch.setattr(cli, 'local_speech', lambda directory: FakeSpeech())
    monkeypatch.setattr(cli, 'SpeechSocket', lambda speech, path: SimpleNamespace(
        path=tmp_path / 'speech.sock', start=lambda: Ok(None), close=lambda: None,
    ))
    monkeypatch.setattr(backend, 'resolve_binary', lambda requested: Ok(str(script)))
    monkeypatch.setattr(cli, 'AgyClient', lambda **kwargs: backend.AgyClient(**{**kwargs, 'on_force_stop': lambda: True}))
    codex_script = tmp_path / 'codex'
    codex_script.write_text(f'#!{sys.executable}\n' + (Path(__file__).parent / 'fixtures/codex_app_server.py').read_text())
    codex_script.chmod(0o755)
    codex_script.with_suffix('.json').write_text('{}')
    for name in ('CODEX_HOME', 'CODEX_WORKSPACE', 'CODEX_DIAGNOSTIC_LOG', 'TURN_LOG_DIR'):
        monkeypatch.setattr(codex, name, tmp_path / f'codex-{name.lower()}')
    monkeypatch.setattr(codex, 'resolve_binary', lambda requested: Ok(str(codex_script)))
    return CliRunner().invoke(cli.app, options), last


@pytest.mark.parametrize('options,expected_model,expected_effort', [
    (['-c'], 'gemini-3.8-flash', 'low'),
    (['-c', '--model=other-model', '--effort', 'high'], 'other-model', 'high'),
])
def test_resume_reports_saved_preferences_and_honors_explicit_overrides(
    monkeypatch, tmp_path, options, expected_model, expected_effort,
):
    saved = {'provider': 'antigravity', 'conversation_id': 'existing-chat', 'model': 'gemini-3.8-flash', 'effort': 'low'}
    result, last = _run_cli(monkeypatch, tmp_path, options, ['/model', '/effort medium'], saved)
    assert result.exit_code == 0, result.exception
    assert f'model: {expected_model} · effort: {expected_effort}' in result.output
    assert json.loads(last.read_text())['effort'] == 'medium'


def test_new_chat_starts_on_antigravitys_own_selection(monkeypatch, tmp_path):
    result, _ = _run_cli(monkeypatch, tmp_path, [], ['/model', '/models'])
    assert result.exit_code == 0, result.exception
    assert 'model: other-model · effort: high' in result.output
    assert ' * other-model' in result.output
    assert 'unavailable' not in result.output


def test_saved_model_that_is_gone_falls_back_with_a_warning(monkeypatch, tmp_path):
    saved = {'provider': 'antigravity', 'conversation_id': 'existing-chat', 'model': 'retired-model', 'effort': 'extreme'}
    result, last = _run_cli(monkeypatch, tmp_path, ['-c'], ['hello', '/model'], saved)
    assert result.exit_code == 0, result.exception
    assert 'model retired-model is unavailable · using other-model' in result.output
    assert 'effort extreme is unavailable · using high' in result.output
    assert 'Hej!' in result.output
    assert 'model: other-model · effort: high' in result.output
    assert json.loads(last.read_text())['model'] == 'other-model'


def test_unavailable_selection_is_refused_and_not_saved(monkeypatch, tmp_path):
    saved = {'provider': 'antigravity', 'conversation_id': 'existing-chat', 'model': 'gemini-3.8-flash', 'effort': 'low'}
    result, last = _run_cli(monkeypatch, tmp_path, ['-c'], ['/model typo', '/effort extreme', '/model'], saved)
    assert result.exit_code == 0, result.exception
    assert 'model typo is unavailable. Available: gemini-3.8-flash, other-model' in result.output
    assert 'effort extreme is unavailable. Available: low, medium, high' in result.output
    assert 'model: gemini-3.8-flash · effort: low' in result.output
    assert {k: v for k, v in json.loads(last.read_text()).items() if k != 'selection'} == saved


def test_ctrl_c_during_startup_is_shown_and_everything_started_is_closed(monkeypatch, tmp_path):
    closed = []
    monkeypatch.setattr(FakeSpeech, 'close', lambda self, timeout: closed.append('speech') or True)
    def interrupted(*args):
        raise KeyboardInterrupt
    monkeypatch.setattr(cli, '_start', interrupted)
    result, _ = _run_cli(monkeypatch, tmp_path, [], [])
    assert result.exit_code == 1, result.exception
    assert 'cancelled' in result.output
    assert closed == ['speech']


def test_launch_opens_the_session_and_reports_an_unavailable_model(monkeypatch, tmp_path):
    result, _ = _run_cli(monkeypatch, tmp_path, ['--model', 'typo'], [])
    assert result.exit_code == 0, result.exception
    assert 'model typo is unavailable · using other-model' in result.output
    requests = [json.loads(line) for line in (tmp_path / 'agent.jsonl').read_text().splitlines()]
    assert sum(r.get('method') == 'session/new' for r in requests) == 1


@pytest.fixture
def live_narration(monkeypatch):
    monkeypatch.setattr(cli, 'render_turn', lambda *a: None)
    monkeypatch.setattr(sessions, 'save', lambda *a: None)
    monkeypatch.setattr(sessions, 'log_session', lambda *a: None)


def test_live_narration_starts_during_generation_and_does_not_repeat(live_narration):
    source = 'First paragraph.\n\n<speak voice="Lars">Hej världen.</speak>\n\nFinal paragraph.'
    mode = _mode('af_heart', True)
    def reply(conversation, text, on_event, on_permission):
        [stream] = mode.speech.streams
        on_event(TextDelta('First paragraph.\n\n'))
        assert [line.text for line in stream.lines] == ['First paragraph.']
        on_event(TextDelta('<speak voice="Lars">Hej världen.</speak>\n\n'))
        assert stream.lines[-1].voice == 'Lars'
        on_event(TextDelta('Final paragraph.'))
        return _answered(source)(conversation, text, on_event, on_permission)
    terminal, _ = _terminal(reply, mode)
    terminal.send('hello', None)
    [stream] = mode.speech.streams
    assert terminal.chat.last_response == source
    assert [line.text for line in stream.lines] == ['First paragraph.', 'Hej världen.', 'Final paragraph.']
    assert stream.finished and not stream.cancelled
    assert mode.speech.submitted == []


def test_failed_model_turn_cancels_partial_narration(live_narration):
    mode = _mode(enabled=True)
    def reply(conversation, text, on_event, on_permission):
        on_event(TextDelta('Partial reply.\n\n'))
        return Err(SendFailed('Test', None, False, KeyboardInterrupt()))
    terminal, _ = _terminal(reply, mode)
    terminal.send('hello', None)
    [stream] = mode.speech.streams
    assert terminal.chat.last_response == ''
    assert stream.cancelled and not stream.finished


def test_speech_failure_does_not_abort_model_turn(live_narration):
    mode = _mode(enabled=True)
    def reply(conversation, text, on_event, on_permission):
        mode.speech.streams[0].append = lambda lines, requested: Err(SpeechFailed('disk full', None))
        on_event(TextDelta('Answer.\n\n'))
        return _answered('Answer.\n\n')(conversation, text, on_event, on_permission)
    terminal, _ = _terminal(reply, mode)
    terminal.send('hello', None)
    [stream] = mode.speech.streams
    assert terminal.chat.last_response == 'Answer.\n\n'
    assert stream.cancelled and not stream.finished


def test_narration_ends_quietly_once_its_stream_was_stopped() -> None:
    mode = _mode(enabled=True)
    narration = voice.ReplyNarration(mode)
    [stream] = mode.speech.streams
    stream.append = lambda lines, requested: Ok(False)

    narration.feed('First.\n\n')
    narration.feed('**unclosed')
    assert narration.finish('First.\n\n**unclosed') == Ok(None)
    assert not stream.finished and not stream.cancelled


def test_effort_for_a_model_that_is_gone_applies_to_the_fallback_and_is_saved(quiet_sessions):
    catalog = Catalog((Model('current', ('low', 'high'), 'low'),), 'current')
    provider = SimpleNamespace(name='antigravity', label='Test', catalog=lambda resume, on_event: Ok(catalog))
    chat = Chat({'antigravity': provider}, Conversation(Selection('antigravity', 'gone', 'low'), None, False),
                _mode(), '')
    notices = []

    assert chat.set_effort('medium', notices.append).error.message == 'effort medium is unavailable. Available: low, high'
    assert chat.conversation.selection == Selection('antigravity', 'gone', 'low') and notices == []
    assert chat.set_effort('high', notices.append) == Ok(Selection('antigravity', 'current', 'high'))
    assert len(notices) == 1
    saved = json.loads((quiet_sessions / 'last.json').read_text())
    assert (saved['model'], saved['effort']) == ('current', 'high')


RESUMED = {'provider': 'antigravity', 'conversation_id': 'existing-chat', 'model': 'gemini-3.8-flash', 'effort': 'low'}


def _requests(path, method):
    return [r for r in map(json.loads, path.read_text().splitlines()) if r.get('method') == method]


def test_another_providers_model_is_locked_and_refusing_it_changes_nothing(monkeypatch, tmp_path):
    result, last = _run_cli(monkeypatch, tmp_path, ['-c'], ['/models', '/model astra-test'], RESUMED)
    assert result.exit_code == 0, result.exception
    assert ' * gemini-3.8-flash  antigravity' in result.output
    assert '   astra-test        codex        locked · this chat uses Antigravity' in result.output
    assert ' '.join(result.output.split()).count('Run /new to start a chat with another provider.') == 1
    assert 'This chat uses Antigravity. Run /new, then /model astra-test to use Codex.' in result.output
    assert json.loads(last.read_text()) == RESUMED

    result, _ = _run_cli(monkeypatch, tmp_path, ['-c'], ['/model astra-test', 'hello'], RESUMED)
    assert result.exit_code == 0, result.exception
    assert [r['params']['sessionId'] for r in _requests(tmp_path / 'agent.jsonl', 'session/prompt')] == ['existing-chat']
    assert not _requests(tmp_path / 'codex.jsonl', 'thread/start')


def test_same_provider_model_keeps_the_conversation(monkeypatch, tmp_path):
    result, last = _run_cli(monkeypatch, tmp_path, ['-c'], ['/model other-model', 'hello'], RESUMED)
    assert result.exit_code == 0, result.exception
    assert 'model: other-model · effort: low' in result.output
    assert [r['params']['sessionId'] for r in _requests(tmp_path / 'agent.jsonl', 'session/prompt')] == ['existing-chat']
    assert not _requests(tmp_path / 'agent.jsonl', 'session/new')
    assert json.loads(last.read_text())['conversation_id'] == 'existing-chat'


def test_new_chat_can_move_to_another_provider(monkeypatch, tmp_path):
    result, last = _run_cli(monkeypatch, tmp_path, ['-c'], ['/new', '/model astra-test', 'hello', '/id'], RESUMED)
    assert result.exit_code == 0, result.exception
    assert 'model: astra-test · effort: low' in result.output
    assert 'Hej from Codex' in result.output
    assert 'codex-thread' in result.output
    assert json.loads(last.read_text())['provider'] == 'codex'
    # Both providers run agyspeak's speech tools against this harness's socket.
    socket = str(tmp_path / 'speech.sock')
    agy = [r for m in ('session/new', 'session/resume', 'session/load') for r in _requests(tmp_path / 'agent.jsonl', m)]
    assert agy
    assert all(r['params']['mcpServers'][0]['env'] == [{'name': 'AGYSPEAK_SPEECH_SOCKET', 'value': socket}] for r in agy)
    codex_thread = _requests(tmp_path / 'codex.jsonl', 'thread/start')[0]['params']
    assert codex_thread['config']['mcp_servers']['agyspeak']['env'] == {'AGYSPEAK_SPEECH_SOCKET': socket}


def test_resuming_with_another_providers_model_exits_without_saving(monkeypatch, tmp_path):
    result, last = _run_cli(monkeypatch, tmp_path, ['-c', '--model', 'astra-test'], [], RESUMED)
    assert result.exit_code == 1
    assert 'This chat uses Antigravity, and astra-test is a Codex model.' in result.output
    assert json.loads(last.read_text()) == RESUMED


def test_model_flag_picks_the_provider_that_offers_it(monkeypatch, tmp_path):
    result, _ = _run_cli(monkeypatch, tmp_path, ['--model', 'astra-test'], ['/model'])
    assert result.exit_code == 0, result.exception
    assert 'model: astra-test · effort: low' in result.output


def test_session_saved_without_a_provider_is_not_resumed(monkeypatch, tmp_path):
    saved = {'conversation_id': 'existing-chat', 'model': 'gemini-3.8-flash', 'effort': 'low'}
    result, last = _run_cli(monkeypatch, tmp_path, ['-c'], [], saved)
    assert result.exit_code == 1
    assert 'names no provider' in result.output
    assert json.loads(last.read_text()) == saved


def test_fresh_launch_starts_on_the_model_used_last(monkeypatch, tmp_path):
    saved = {'provider': 'antigravity', 'conversation_id': 'existing-chat', 'model': 'gemini-3.8-flash', 'effort': 'low'}
    _run_cli(monkeypatch, tmp_path, [], ['/model astra-test', '/effort high'], saved)
    result, last = _run_cli(monkeypatch, tmp_path, [], ['/model'])
    assert result.exit_code == 0, result.exception
    assert 'model astra-test' in result.output.splitlines()[1]
    assert 'model: astra-test · effort: high' in result.output
    assert json.loads(last.read_text())['conversation_id'] == 'existing-chat'
