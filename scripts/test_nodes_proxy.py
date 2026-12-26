"""Exercise the actual read-only nodes proxy route, without a real backend."""
import asyncio
import importlib
import os
from pathlib import Path
import sys
import tempfile

from aiohttp import web
from aiohttp.test_utils import TestClient, TestServer

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))


async def main():
    server = importlib.import_module('server')
    calls = []
    status = 200
    async def nodes(request):
        calls.append(request.path)
        assert request.headers['Authorization'] == 'Bearer test-only'
        return web.json_response({'ok': True, 'nodes': [{'nodeId': 'main', 'platform': 'windows'}]}, status=status)
    backend_app = web.Application()
    backend_app.router.add_get('/v1/nodes', nodes)
    async with TestServer(backend_app) as backend:
        server.HERMES_API_URL = str(backend.make_url('')).rstrip('/')
        async with TestClient(TestServer(server.create_app())) as client:
            response = await client.get('/v1/nodes')
            assert response.status == 200
            body = await response.json()
            assert body['nodes'] == [{'nodeId': 'main', 'platform': 'windows'}]
            assert 'Authorization' not in response.headers
            assert (await client.post('/v1/nodes', json={})).status == 405
            host = await (await client.get('/api/webui/host')).json()
            assert host['cpus'] >= 1 and 0 < host['memory']['available'] <= host['memory']['total']
            assert 0 < host['disk']['free'] <= host['disk']['total']
            status = 503
            assert (await client.get('/v1/nodes')).status == 503
    assert calls == ['/v1/nodes', '/v1/nodes']
    print('PASS real Web UI proxy: local host stats, GET /v1/nodes, server-side auth, no write route, upstream errors')


if __name__ == '__main__':
    with tempfile.TemporaryDirectory(prefix='webui-nodes-') as folder:
        os.environ.update(WEBUI_BUFFER_DIR=folder, HERMES_API_KEY='test-only', PYTHON_DOTENV_DISABLED='1')
        asyncio.run(main())
