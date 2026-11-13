#!/usr/bin/env python3
"""Run: python3 scripts/test_stream_detail_state.py (aiohttp, python-dotenv)."""
import asyncio
import importlib
import json
import os
from pathlib import Path
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

async def check():
    from aiohttp import web
    from aiohttp.test_utils import TestClient, TestServer
    from stream_manager import SessionStream
    server = importlib.import_module('server')
    server._set_streaming_state('probe', is_streaming=True)
    stream = SessionStream('probe', 'http://unused', 'test', {
        'on_sse_event': server._update_streaming_from_sse_event,
    })
    frames = [
        ('reasoning.delta', {'delta': 'Reason'}),
        ('reasoning.delta', {'delta': 'ing'}),
        ('tool.arguments.delta', {'tool_call_id': 'c', 'tool_name': 'write_file', 'delta': '{"content":"part'}),
        ('tool.arguments.delta', {'tool_call_id': 'c', 'tool_name': 'write_file', 'delta': 'ial"}'}),
    ]
    for name, data in frames:
        await stream._parse_and_broadcast(f'event: {name}\ndata: {json.dumps(data)}\n\n')
    assert [event.event for event in stream.get_events_since(0)] == [name for name, _ in frames]
    server._streaming_states.clear()  # Force the actual persisted-state read path.
    app = web.Application()
    app.router.add_get('/api/sessions/{session_id}/stream-state', server.handle_stream_state)
    async with TestClient(TestServer(app)) as client:
        response = await client.get('/api/sessions/probe/stream-state')
        assert response.status == 200
        body = await response.json()
    items = body['stream_items']
    assert body['is_streaming'] is True
    assert items[0]['content'] == 'Reasoning'
    assert items[1]['content'] == '{"content":"partial"}'
    assert items[1]['tool_call_id'] == 'c'
    assert body['partial_response'] == '', 'reasoning must not leak into assistant answer text'
    for name, data in [('tool.started', {'tool_call_id': 'node', 'tool_name': 'node_computer_use', 'preview': 'Acquire main'}),
                       ('tool.progress', {'tool_name': 'node_computer_use', 'preview': 'Waiting for main', 'args': {'node_id': 'main'}})]:
        await stream._parse_and_broadcast(f'event: {name}\ndata: {json.dumps(data)}\n\n')
    server._streaming_states.clear()
    restored = server._get_streaming_state('probe')
    assert restored['tool_cards'][-1]['preview'] == 'Waiting for main'
    assert restored['tool_cards'][-1]['args']['node_id'] == 'main'
    print('PASS: SSE-to-WebSocket bridge, replay, persisted state and stream-state HTTP route')

if __name__ == '__main__':
    with tempfile.TemporaryDirectory(prefix='webui-stream-details-') as directory:
        os.environ['WEBUI_BUFFER_DIR'] = directory
        os.environ['HERMES_API_KEY'] = 'test-only'
        os.environ['PYTHON_DOTENV_DISABLED'] = '1'
        asyncio.run(check())
