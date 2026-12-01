"""Real terminal route + relay against an in-process API; never opens a PTY."""
import asyncio
import base64
import importlib
import json
import os
from pathlib import Path
import sys
import tempfile
from unittest.mock import patch
from aiohttp import web, WSMsgType
from aiohttp.test_utils import TestClient, TestServer

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))


async def main():
    server = importlib.import_module('server')
    calls, terminals = [], []
    gate, entered = asyncio.Event(), asyncio.Event()
    connect_gate, connecting = asyncio.Event(), asyncio.Event()
    profiles = {'default': 'local', 'named-local': 'local', 'eng': 'lxc-207', 'win': 'dev-win01'}
    async def lookup(request):
        calls.append(request.path)
        assert request.headers['Authorization'] == 'Bearer test-only'
        name = request.match_info['name']
        if name == 'slow' and not entered.is_set():
            entered.set()
            await gate.wait()
        if name in ('missing', 'broken', 'timeout'):
            if name == 'timeout':
                raise asyncio.TimeoutError()
            return web.Response(status=404 if name == 'missing' else 200, text='not json')
        if '/sessions/' in request.path:
            profile = {'slow': 'default', 'session-default': 'default', 'profile-fails': 'missing', 'profile-broken': 'broken'}.get(name, name)
            return web.json_response({'session': {'profile': profile}})
        return web.json_response({'node_id': profiles.get(name), 'path_prefixes': ['/fixture']})
    async def terminal(request):
        assert request.query['token'] == 'test-only'
        terminals.append((request.match_info['node'], request.query['profile']))
        if request.query['profile'] == 'slowconnect' and not connecting.is_set():
            connecting.set()
            await connect_gate.wait()
        ws = web.WebSocketResponse()
        await ws.prepare(request)
        async for msg in ws:
            payload = json.loads(msg.data)
            if payload['type'] == 'input':
                await ws.send_json({'type': 'output', 'data': payload['data']})
            else:
                assert payload == {'type': 'resize', 'cols': 101, 'rows': 37}
                await ws.send_json({'type': 'output', 'data': base64.b64encode(b'resized').decode()})
        return ws
    backend_app = web.Application()
    backend_app.router.add_get('/api/sessions/{name}', lookup)
    backend_app.router.add_get('/api/profiles/{name}', lookup)
    backend_app.router.add_get('/ws/nodes/{node}/terminal', terminal)
    app = web.Application()
    app.router.add_get('/ws/terminal/{session_id}', server.terminal_websocket)
    async with TestServer(backend_app) as backend:
        server.HERMES_API_URL = str(backend.make_url('')).rstrip('/')
        async with TestClient(TestServer(app)) as client:
            for profile, node in profiles.items():
                sid = 'session-default' if profile == 'default' else profile
                ws = await client.ws_connect('/ws/terminal/' + sid + '?profile=win')
                assert 'Connected to ' + ('default' if node == 'local' else node) in (await ws.receive()).data
                assert terminals[-1] == ('default' if node == 'local' else node, profile)
                await ws.send_str('fixture-input')
                assert (await ws.receive()).data == 'fixture-input'
                await ws.send_bytes(b'fixture-binary')
                assert (await ws.receive()).data == 'fixture-binary'
                await ws.send_str('\x01RESIZE:101,37')
                assert (await ws.receive()).data == 'resized'
                await ws.close()
            # No-session default resolves its real profile, not an implicit host.
            ws = await client.ws_connect('/ws/terminal/default')
            assert 'Connected to default' in (await ws.receive()).data
            assert '/api/profiles/default' in calls
            await ws.close()
            for sid in ('missing', 'broken', 'timeout', 'unknown-profile', 'profile-fails', 'profile-broken'):
                before, start = len(terminals), len(calls)
                ws = await client.ws_connect('/ws/terminal/' + sid + '?profile=win')
                while (await ws.receive()).type == WSMsgType.TEXT:
                    pass
                assert len(terminals) == before and '/api/profiles/win' not in calls[start:]
                assert ws.close_code == 1008
            # Delayed lookups and upstream handshakes cannot erase a replacement.
            profiles['slowconnect'] = 'local'
            for sid, waiting, release in [('slow', entered, gate), ('slowconnect', connecting, connect_gate)]:
                old = await client.ws_connect('/ws/terminal/' + sid)
                await waiting.wait()
                reader = asyncio.create_task(old.receive())
                new = await client.ws_connect('/ws/terminal/' + sid)
                assert 'Connected to default' in (await new.receive()).data
                owner, before = server._terminal_processes[sid], len(terminals)
                release.set()
                await reader
                await asyncio.sleep(0.02)
                assert len(terminals) == before and server._terminal_processes[sid] is owner
                # Same-target reconnect is a fresh upstream, not a reader swap.
                reader = asyncio.create_task(new.receive())
                replacement = await client.ws_connect('/ws/terminal/' + sid)
                assert 'Connected to default' in (await replacement.receive()).data
                await reader
                await replacement.send_str('replacement-input')
                assert (await replacement.receive()).data == 'replacement-input'
                assert server._terminal_processes[sid] is not owner
                await replacement.close()
        await server._close_client_session()
    assert not server._terminal_processes
    print('PASS terminal routing, fail-closed resolution, relay, stale lookup, reconnect ownership')


if __name__ == '__main__':
    with tempfile.TemporaryDirectory(prefix='webui-terminal-', dir=os.environ['TMPDIR']) as folder:
        os.environ.update(WEBUI_BUFFER_DIR=folder, HERMES_API_KEY='test-only', PYTHON_DOTENV_DISABLED='1')
        with patch('pty.openpty', side_effect=AssertionError('WebUI PTY forbidden')):
            asyncio.run(asyncio.wait_for(main(), timeout=25))
