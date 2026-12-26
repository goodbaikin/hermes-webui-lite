#!/usr/bin/env python3
"""A turn the API server starts itself reaches an open browser and the running list, once."""
import asyncio
import json
import sys
import tempfile
from pathlib import Path
from aiohttp import web
from aiohttp.test_utils import TestClient, TestServer
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import stream_manager as sm


async def main():
    started, ended, replays, posts = [], [], [], []
    runs = []
    finish = asyncio.Event()

    def frame(n, event, **data):
        return f'id: {n}\nevent: {event}\ndata: {json.dumps(dict(run_id="run-1", **data))}\n\n'.encode()

    async def wakes(_req):
        return web.json_response({'runs': runs})

    async def status(_req):
        return web.json_response(dict(run_id='run-1', session_id='s', status='running', last_event_id=2))

    async def events(req):
        replays.append(int(req.query['after']))
        resp = web.StreamResponse(headers={'Content-Type': 'text/event-stream'})
        await resp.prepare(req)
        await resp.write(frame(1, 'assistant.delta', delta='the build passed'))
        await finish.wait()
        await resp.write(frame(2, 'run.completed'))
        return resp

    async def chat(req):
        posts.append(await req.json())
        return web.Response(status=500)

    app = web.Application()
    app.router.add_get('/api/session-wakes', wakes)
    app.router.add_get('/api/sessions/{sid}/run', status)
    app.router.add_get('/api/sessions/{sid}/run/events', events)
    app.router.add_post('/api/sessions/{sid}/chat/stream', chat)
    api = TestServer(app)
    await api.start_server()
    with tempfile.TemporaryDirectory() as directory:
        sm._BUFFER_DIR = Path(directory)
        manager = sm.StreamManager(str(api.make_url('')).rstrip('/'), 'fake', {
            'on_wake_start': lambda sid, notice: started.append((sid, notice)), 'on_stream_end': ended.append})
        bridge = web.Application()
        bridge.router.add_get('/ws/{sid}', lambda r: manager.handle_browser_ws(r, r.match_info['sid']))
        client = TestClient(TestServer(bridge))
        await client.start_server()
        try:
            ws = await client.ws_connect('/ws/s')  # an idle chat
            await manager.follow_wakes()
            assert not started
            runs.append({'run_id': 'run-1', 'session_id': 's', 'status': 'running', 'last_event_id': 1, 'notice': 'done: make'})
            await manager.follow_wakes()
            await manager.follow_wakes()
            event = await ws.receive_json(timeout=4)
            assert (event['event'], event['data']['delta']) == ('assistant.delta', 'the build passed')
            assert started == [('s', 'done: make')]
            finish.set()
            while (await ws.receive_json(timeout=4))['event'] != 'run.completed':
                pass
            await asyncio.wait_for(manager._sessions['s']._sse_task, 4)
            assert ended and set(ended) == {'s'}
            await manager.follow_wakes()  # still listed after it ended
            assert started == [('s', 'done: make')] and replays == [0] and not posts
            runs.clear()
            await manager.follow_wakes()
            assert not manager._followed_runs

            # The previous turn's stream is still closing: the run is picked up later, not lost.
            runs.append({'run_id': 'run-2', 'session_id': 's', 'status': 'running', 'last_event_id': 1, 'notice': 'next'})
            manager._sessions['s']._sse_active = True
            await manager.follow_wakes()
            assert len(started) == 1 and not manager._followed_runs
            manager._sessions['s']._sse_active = False
            await manager.follow_wakes()
            assert started[-1] == ('s', 'next')
        finally:
            finish.set()
            await manager.close()
            await client.close()
            await api.close()

        old = web.Application()  # an API server without the endpoint
        server = TestServer(old)
        await server.start_server()
        manager = sm.StreamManager(str(server.make_url('')).rstrip('/'), 'fake')
        try:
            looking = asyncio.ensure_future(manager.follow_wakes())
            await asyncio.sleep(.2)
            assert not looking.done()  # it asks again much later
            looking.cancel()
        finally:
            await manager.close()
            await server.close()
    print('PASS open chat, one attach per run, end, busy stream, older API')


asyncio.run(main())
