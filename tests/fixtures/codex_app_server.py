"""Offline Codex app-server peer used by tests; never contacts a model provider."""
import json
import sys
import time
from pathlib import Path

settings = json.loads(Path(sys.argv[0]).with_suffix('.json').read_text())
trace = Path(sys.argv[0]).with_suffix('.jsonl')
signed_in = not settings.get('signed_out')
thread = 'codex-thread'
models = [
    {'model': 'astra-test', 'isDefault': True, 'inputModalities': ['text', 'audio'], 'defaultReasoningEffort': 'low',
     'supportedReasoningEfforts': [{'reasoningEffort': e} for e in ['low', 'high', 'persistent']]},
    {'model': 'text-only', 'isDefault': False, 'inputModalities': ['text'], 'defaultReasoningEffort': 'medium',
     'supportedReasoningEfforts': [{'reasoningEffort': e} for e in ['low', 'medium']]},
]


def read():
    line = sys.stdin.readline()
    if not line:
        sys.exit()
    message = json.loads(line)
    with trace.open('a') as out:
        out.write(json.dumps(message) + '\n')
    return message


def write(message):
    print(json.dumps(message), flush=True)


def notify(method, **params):
    write({'method': method, 'params': {'threadId': thread, **params}})


while True:
    message = read()
    method, params = message.get('method'), message.get('params', {})
    if 'id' not in message:
        continue
    result = {}
    if method == 'account/read':
        result = {'account': {'type': 'chatgpt'} if signed_in else None}
    elif method == 'account/login/start':
        signed_in = True
        write({'id': message['id'], 'result': {'type': 'chatgpt', 'loginId': 'login', 'authUrl': 'https://example.com/login'}})
        write({'method': 'account/login/completed', 'params': {'loginId': 'login', 'success': True, 'error': None}})
        continue
    elif method == 'model/list':
        # Two pages, to exercise the cursor.
        page = models[1:] if params.get('cursor') else models[:1]
        result = {'data': page, 'nextCursor': None if params.get('cursor') else 'next'}
    elif method == 'thread/start':
        result = {'thread': {'id': thread}}
    elif method == 'thread/resume':
        if settings.get('missing'):
            write({'id': message['id'], 'error': {'code': -32600, 'message': 'thread not found'}})
            continue
        thread = params['threadId']
        result = {'thread': {'id': thread}}
    elif method == 'turn/start':
        write({'id': message['id'], 'result': {'turn': {'id': 'turn-1', 'status': 'inProgress'}}})
        notify('turn/started', turn={'id': 'turn-1'})
        notify('item/started', item={'type': 'reasoning', 'id': 'thinking'})
        if settings.get('hang'):
            read()  # nothing more until the client gives up and interrupts
            time.sleep(30)
        if settings.get('approval'):
            notify('item/started', item={'type': 'commandExecution', 'id': 'call-1', 'command': 'ls ~'})
            write({'id': 'approval-1', 'method': 'item/commandExecution/requestApproval',
                   'params': {'threadId': thread, 'turnId': 'turn-1', 'itemId': 'call-1'}})
            read()
        if settings.get('mcp_approval'):  # as codex-cli 0.177 asks before an MCP tool call
            write({'id': 'approval-2', 'method': 'mcpServer/elicitation/request', 'params': {
                'threadId': thread, 'turnId': 'turn-1', 'serverName': settings['mcp_approval'], 'mode': 'form',
                'message': f'Allow the {settings["mcp_approval"]} MCP server to run tool "speak"?',
                'requestedSchema': {'type': 'object', 'properties': {}},
                '_meta': {'codex_approval_kind': 'mcp_tool_call', 'tool_name': 'speak', 'tool_params': {'text': 'ok'}},
            }})
            read()
        if settings.get('fail'):
            notify('error', error={'message': 'usage limit reached'}, willRetry=False, turnId='turn-1')
            notify('turn/completed', turn={'id': 'turn-1', 'status': 'failed', 'error': {'message': 'usage limit reached'}})
            continue
        write({'method': 'item/agentMessage/delta', 'params': {'threadId': 'another-thread', 'itemId': 'x', 'delta': 'NOT OURS'}})
        notify('item/started', item={'type': 'agentMessage', 'id': 'm1', 'text': '', 'phase': 'commentary'})
        notify('item/agentMessage/delta', itemId='m1', delta='Hej ')
        notify('item/agentMessage/delta', itemId='m1', delta='from Codex')
        notify('item/completed', item={'type': 'agentMessage', 'id': 'm1', 'text': 'Hej from Codex'})
        notify('item/started', item={'type': 'agentMessage', 'id': 'm2', 'text': '', 'phase': 'final_answer'})
        notify('item/completed', item={'type': 'agentMessage', 'id': 'm2', 'text': 'Done.'})
        notify('thread/tokenUsage/updated', turnId='turn-1', tokenUsage={'total': {'totalTokens': 42}})
        notify('turn/completed', turn={'id': 'turn-1', 'status': 'completed', 'error': None})
        continue
    write({'id': message['id'], 'result': result})
