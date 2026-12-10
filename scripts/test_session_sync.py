"""Run: python3 scripts/test_session_sync.py (no real agent/provider)."""
import asyncio
import importlib.util
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
TMP = tempfile.TemporaryDirectory()
os.environ['WEBUI_BUFFER_DIR'] = TMP.name
os.environ['HERMES_API_KEY'] = 'local-test-only'
os.environ['UPLOAD_DIR'] = str(Path(TMP.name) / 'uploads')
sys.path.insert(0, str(ROOT))
import stream_manager as sm
from aiohttp import web, ClientSession
from aiohttp.test_utils import TestServer


class SyncTests(unittest.IsolatedAsyncioTestCase):
    async def test_replay_zero_and_terminal_survives_disconnect(self):
        manager = sm.StreamManager('http://unused', '')
        app = web.Application()
        app.router.add_get('/ws/{sid}', lambda r: manager.handle_browser_ws(r, r.match_info['sid']))
        async with TestServer(app) as server, ClientSession() as client:
            stream = await manager.get_or_create('replay')
            stream._append_event('assistant.delta', {'delta': 'a'})
            await stream._parse_and_broadcast('event: run.completed\ndata: {}')
            async with client.ws_connect(server.make_url('/ws/replay?since=0')) as ws:
                frames = [await ws.receive_json(timeout=1) for _ in range(2)]
                self.assertEqual([f['event'] for f in frames], ['assistant.delta', 'run.completed'])
                await ws.send_json({'type': 'ping'})
                self.assertNotIn('offset', await ws.receive_json(timeout=1))
        await manager.close()

    async def test_replay_cannot_interleave_with_live_broadcast(self):
        stream = sm.SessionStream('ordering', 'http://unused', '')
        stream._append_event('assistant.delta', {'delta': 'a'})
        entered, release = asyncio.Event(), asyncio.Event()
        class Browser:
            frames = []
            async def send_str(self, raw):
                frame = json.loads(raw)
                if frame['offset'] == 0:
                    entered.set()
                    await release.wait()
                self.frames.append(frame['offset'])
        browser = Browser()
        join = asyncio.create_task(stream.add_browser(browser, since=0))
        await asyncio.wait_for(entered.wait(), 1)
        live = asyncio.create_task(stream.broadcast_event('assistant.delta', {'delta': 'b'}))
        await asyncio.sleep(0)
        release.set()
        await asyncio.gather(join, live)
        self.assertEqual(browser.frames, [0, 1])

    async def test_snapshot_is_updated_before_socket_io(self):
        observed = []
        stream = sm.SessionStream('snapshot', 'http://unused', '', {
            'on_sse_event': lambda sid, name, data: observed.append(json.loads(data)['delta']),
        })
        class Browser:
            async def send_str(self, raw):
                self_snapshot = observed.copy()
                await asyncio.sleep(0)
                self.assertion = self_snapshot
        browser = Browser()
        await stream.add_browser(browser)
        await stream._parse_and_broadcast('event: assistant.delta\ndata: {"delta": "first"}')
        self.assertEqual(browser.assertion, ['first'])
        self.assertEqual(observed, ['first'])

    async def test_notification_subscribers_and_read_only_resume(self):
        spec = importlib.util.spec_from_file_location('webui_test_server', ROOT / 'server.py')
        assert spec is not None and spec.loader is not None
        server_module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(server_module)
        async with TestServer(server_module.create_app()) as server, ClientSession() as client:
            url = server.make_url('/ws/sync/shared')
            async with client.ws_connect(url) as a, client.ws_connect(url) as b:
                self.assertEqual((await a.receive_json(timeout=1))['session_id'], 'shared')
                await b.receive_json(timeout=1)
                server_module._set_streaming_state('shared', user_message='hello')
                for ws in (a, b):
                    self.assertEqual((await ws.receive_json(timeout=1))['session_id'], 'shared')
                # A viewer reconnect is never an instruction to clear live state.
                async with client.post(server.make_url('/api/sessions/shared/stream-state'), json={'is_streaming': True}) as response:
                    self.assertEqual(response.status, 200)
                self.assertEqual(server_module._get_streaming_state('shared')['user_message'], 'hello')
                server_module._clear_streaming_state('shared')
                for ws in (a, b):
                    await ws.receive_json(timeout=1)
            async with client.ws_connect(url) as reconnect:
                await reconnect.receive_json(timeout=1)  # Baseline notification after missed changes.
        self.assertFalse(server_module._session_watchers)

    async def test_sidebar_status_pushes_running_set(self):
        spec = importlib.util.spec_from_file_location('webui_status_server', ROOT / 'server.py')
        server_module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(server_module)
        async with TestServer(server_module.create_app()) as server, ClientSession() as client:
            async with client.ws_connect(server.make_url('/ws/sessions')) as ws:
                self.assertEqual((await ws.receive_json(timeout=1))['streaming'], [])
                server_module._set_streaming_state('run-a', is_streaming=True, user_message='hi')
                self.assertEqual((await ws.receive_json(timeout=1))['streaming'], ['run-a'])
                server_module._clear_streaming_state('run-a')
                self.assertEqual((await ws.receive_json(timeout=1))['streaming'], [])
        self.assertFalse(server_module._list_watchers)


if __name__ == '__main__':
    unittest.main()
