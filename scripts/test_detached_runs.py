#!/usr/bin/env python3
"""Real WebSocket bridge against a fake API with forced upstream transport loss."""
import asyncio
import json
import socket
import sys
import tempfile
from pathlib import Path
from aiohttp import web
from aiohttp.test_utils import TestClient, TestServer
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import stream_manager as sm


async def main():
    posts, stops, cursors, ended = [], [], [], []
    finish, release = asyncio.Event(), asyncio.Event()
    def frame(sid, n, event, **data):
        return f'id: {n}\r\nevent: {event}\r\ndata: {json.dumps(dict(run_id="run-" + sid, **data))}\r\n\r\n'.encode()
    async def chat(req):
        sid = req.match_info['sid']
        posts.append(await req.json())
        assert posts[-1]['background'] is True
        resp = web.StreamResponse(headers={'Content-Type': 'text/event-stream'})
        await resp.prepare(req)
        await resp.write(frame(sid, 1, 'assistant.delta', delta='first'))
        await resp.write(b'id: 2\nevent: assistant.delta\ndata: {"delta":"partial')
        req.transport.close()  # Actual UPSTREAM disconnect, not a browser detach.
        return resp
    async def status(req):
        sid = req.match_info['sid']
        return web.json_response(dict(run_id='run-' + sid, session_id=sid, status='running', last_event_id=3))
    async def events(req):
        sid, after = req.match_info['sid'], int(req.query['after'])
        assert req.query['run_id'] == 'run-' + sid
        cursors.append((sid, after))
        if sid == 'gap' and after == 1:
            return web.json_response(dict(error='replay_expired', earliest_event_id=3), status=409)
        resp = web.StreamResponse(headers={'Content-Type': 'text/event-stream'})
        await resp.prepare(req)
        if sid == 'normal':
            assert after == 1
            await resp.write(frame(sid, 2, 'assistant.delta', delta='second'))
            await finish.wait()
        if sid in ('normal', 'gap'):
            await resp.write(frame(sid, 3, 'run.completed'))
        else:
            await release.wait()
        return resp
    async def stop(req):
        stops.append(req.match_info['sid'])
        return web.json_response({'status': 'stopping'})
    app = web.Application()
    for method, path, handler in [('POST', 'chat/stream', chat), ('GET', 'run', status),
                                  ('GET', 'run/events', events), ('POST', 'run/stop', stop)]:
        app.router.add_route(method, '/api/sessions/{sid}/' + path, handler)
    api = TestServer(app)
    await api.start_server()
    managers, clients = [], []
    async def bridge(sid, since=None):
        manager = sm.StreamManager(str(api.make_url('')).rstrip('/'), 'fake', {'on_stream_end': ended.append})
        managers.append(manager)
        bridge_app = web.Application()
        bridge_app.router.add_get('/ws/{sid}', lambda r: manager.handle_browser_ws(r, r.match_info['sid']))
        client = TestClient(TestServer(bridge_app)); clients.append(client)
        await client.start_server()
        ws = await client.ws_connect('/ws/' + sid + (f'?since={since}' if since is not None else ''))
        if since is None:
            await ws.send_json(dict(type='chat', message='one input', attachments=[{'name': 'draft'}]))
        return manager, ws
    async def receive(ws, name):
        while True:
            event = await ws.receive_json(timeout=4)
            assert event['event'] != 'run.error', event
            if event['event'] == name:
                return event
    with tempfile.TemporaryDirectory() as directory:
        sm._BUFFER_DIR = Path(directory)
        try:
            manager, ws = await bridge('normal')
            assert (await receive(ws, 'assistant.delta'))['data']['delta'] == 'first'
            assert (await receive(ws, 'assistant.delta'))['data']['delta'] == 'second'
            await ws.close()
            assert (await manager.get_or_create('normal')).is_sse_active
            assert not stops and len(posts) == 1 and cursors == [('normal', 1)]
            finish.set()
            await asyncio.wait_for(manager._sessions['normal']._sse_task, 4)
            assert [e.event for e in manager._sessions['normal'].get_events_since(0)] == ['assistant.delta', 'assistant.delta', 'run.completed']
            for sid in ('stop', 'restart', 'gap'):
                manager, ws = await bridge(sid)
                await receive(ws, 'assistant.delta')
                if sid == 'stop':
                    await ws.send_json({'type': 'interrupt'})
                    assert (await receive(ws, 'run.interrupt_ack'))['data']['interrupted']
                    assert stops == ['stop']
                elif sid == 'restart':
                    await manager.close()
                    manager, ws = await bridge(sid, 1)
                    for _ in range(100):
                        if (sid, 1) in cursors: break
                        await asyncio.sleep(.01)
                    assert (sid, 1) in cursors
                else:
                    await receive(ws, 'run.replay_gap')
                    await receive(ws, 'run.completed')
                    assert ('gap', 2) in cursors
            assert len(posts) == 4 and stops == ['stop']
            probe = sm.SessionStream('tail-gap', str(api.make_url('')).rstrip('/'), 'fake')
            probe._run_id, probe._upstream_cursor = 'run-tail-gap', 1
            await probe._parse_and_broadcast('id: 8\nevent: error\ndata: ' + json.dumps({
                'run_id': 'run-tail-gap', 'error': 'replay_expired', 'earliest_event_id': 3}))
            assert probe._upstream_cursor == 2
            assert probe.get_events_since(0)[-1].event == 'run.replay_gap'
        finally:
            release.set()
            for manager in managers: await manager.close()
            for client in clients: await client.close()
            await api.close()
        assert stops == ['stop'] and 'restart' not in ended, 'Shutdown must preserve API execution and resume state'
    print('PASS forced upstream loss, same-run replay, no second POST, detach, explicit stop, restart cursor, replay gap, shutdown')


async def api_away():
    """A message sent while the API restarts goes out once when it is back, unless the user stopped it."""
    posts = []
    async def chat(req):
        posts.append((req.match_info['sid'], (await req.json())['message']))
        resp = web.StreamResponse(headers={'Content-Type': 'text/event-stream'})
        await resp.prepare(req)
        await resp.write(b'id: 1\nevent: run.completed\ndata: {"run_id": "r"}\n\n')
        return resp
    app = web.Application()
    app.router.add_post('/api/sessions/{sid}/chat/stream', chat)
    with socket.socket() as probe:
        probe.bind(('127.0.0.1', 0))
        port = probe.getsockname()[1]
    with tempfile.TemporaryDirectory() as directory:
        sm._BUFFER_DIR = Path(directory)
        manager = sm.StreamManager(f'http://127.0.0.1:{port}', 'fake')
        bridge_app = web.Application()
        bridge_app.router.add_get('/ws/{sid}', lambda r: manager.handle_browser_ws(r, r.match_info['sid']))
        async with TestClient(TestServer(bridge_app)) as client:
            kept, stopped = await client.ws_connect('/ws/kept'), await client.ws_connect('/ws/stopped')
            for ws in (kept, stopped):
                await ws.send_json(dict(type='chat', message='one input'))
            await asyncio.sleep(.2)
            await stopped.send_json({'type': 'interrupt'})
            assert (await stopped.receive_json(timeout=4))['event'] == 'run.interrupt_ack'
            runner = web.AppRunner(app)
            await runner.setup()
            await web.TCPSite(runner, '127.0.0.1', port).start()
            assert (await kept.receive_json(timeout=4))['event'] == 'run.completed'
            await asyncio.sleep(1)
            assert posts == [('kept', 'one input')], posts
            await manager.close()
            await runner.cleanup()
    print('PASS message kept while the API is away, sent once, not after Stop')


if __name__ == '__main__':
    asyncio.run(main())
    asyncio.run(api_away())
