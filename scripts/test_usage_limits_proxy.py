"""Exercise the real WebUI GET proxy and real API handler without provider traffic."""
import asyncio
import importlib
import json
import os
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace as NS
from unittest.mock import patch

from aiohttp import web
from aiohttp.test_utils import TestClient, TestServer


async def main():
    root = Path(__file__).resolve().parents[1]
    sys.path.insert(0, str(root))
    frontend = importlib.import_module('server')
    sys.path.insert(0, os.environ['HERMES_SOURCE'])
    from api_server.handlers.usage_limits import handle_get_session_usage_limits, handle_get_usage_limits, _payload
    from agent.account_usage import _fetch_codex_account_usage_read_only

    with patch('agent.account_usage._get_json', return_value={
        'plan_type': 'plus', 'rate_limit': {
            'primary_window': {'used_percent': 25, 'limit_window_seconds': 18000, 'reset_at': 1794758400},
            'secondary_window': {'used_percent': 90, 'limit_window_seconds': 604800, 'reset_at': 1795190400},
        },
    }):
        snapshot = _fetch_codex_account_usage_read_only('https://fixture.invalid/backend-api/codex', 'fixture-only')
    payload = _payload('openai-codex', snapshot)
    assert [(w['label'], w['used_percent']) for w in payload['windows']] == [('Session', 25), ('Weekly', 90)]
    adapter = NS(_check_auth=lambda req: None if req.headers.get('Authorization') == 'Bearer test-only'
                 else web.Response(status=401),
                 _ensure_session_db=lambda: NS(get_compression_tip=lambda sid: sid, get_session=lambda sid: {'id': sid}))
    backend_app = web.Application()
    backend_app['api_server_adapter'] = adapter
    backend_app.router.add_get('/api/sessions/{session_id}/usage-limits', handle_get_session_usage_limits)
    backend_app.router.add_get('/api/usage-limits', handle_get_usage_limits)
    with patch('api_server.handlers.usage_limits._fetch_session_limits', return_value=payload) as fetch:
        async with TestServer(backend_app) as backend:
            frontend.HERMES_API_URL = str(backend.make_url('')).rstrip('/')
            async with TestClient(TestServer(frontend.create_app())) as client:
                response = await client.get('/api/sessions/fixture/usage-limits')
                assert response.status == 200
                assert await response.json() == payload
                response = await client.post('/api/sessions/fixture/usage-limits', json={})
                assert response.status == 405
                response = await client.get('/api/usage-limits?profile=default&model=gpt-x&provider=openai-codex')
                assert response.status == 200 and await response.json() == payload
                session = fetch.call_args.args[1]
                assert session['profile'] == 'default'
                assert json.loads(session['model_config']) == {'model': 'gpt-x', 'provider': 'openai-codex'}
                assert 'api_key' not in payload and 'identity' not in payload and 'raw' not in payload
    await frontend._close_client_session()
    print('PASS provider normalization -> API handlers (session + landing query) -> real WebUI proxy GET; POST rejected')


if __name__ == '__main__':
    with tempfile.TemporaryDirectory(prefix='webui-limits-', dir=os.environ['TMPDIR']) as folder:
        os.environ.update(WEBUI_BUFFER_DIR=folder, HERMES_API_KEY='test-only', PYTHON_DOTENV_DISABLED='1')
        asyncio.run(asyncio.wait_for(main(), timeout=20))
