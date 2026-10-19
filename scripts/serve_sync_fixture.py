"""Local browser fixture: python3 scripts/serve_sync_fixture.py.
UI http://127.0.0.1:18762/#A; no real provider, credentials or session DB.
POST /api/test/A {"delta":"..."} or {"finish":true} drives a waiting run.
"""
import asyncio
import json
import os
from pathlib import Path
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]
TMP = tempfile.TemporaryDirectory()
os.environ.update(WEBUI_BUFFER_DIR=TMP.name, HERMES_API_KEY='fixture-only',
                  HERMES_API_URL='http://127.0.0.1:18761')
sys.path.insert(0, str(ROOT))
from aiohttp import web
import server
import stream_manager as sm

sessions = {sid: {'id': sid, 'title': 'Fixture ' + sid, 'profile': 'default',
                  'model': 'fixture', 'provider': 'fixture'} for sid in ('A', 'B')}
messages = {sid: [{'id': i, 'role': 'user' if i % 2 else 'assistant',
                  'content': f'{sid} history {i}\n\n' + 'Reading position test. ' * 20}
                 for i in range(1, 61)] for sid in sessions}
queues = {}


async def upstream(request):
    path = request.path
    if path == '/health':
        return web.json_response({'status': 'ok'})
    if path == '/api/sessions':
        return web.json_response({'items': list(sessions.values())})
    if path == '/api/config':
        return web.json_response({'model': 'fixture', 'provider': 'fixture'})
    if path == '/api/available-models':
        return web.json_response({'models': [{'id': 'fixture', 'name': 'Fixture'}], 'providers': [], 'provider': 'fixture'})
    if path == '/api/profiles':
        return web.json_response({'profiles': [{'id': 'default', 'name': 'default'}]})
    parts = path.split('/')
    if path.startswith('/api/test/'):
        sid = parts[3]
        body = await request.json()
        if 'messages' in body:
            messages[sid] = body['messages']
            return web.json_response({'ok': True})
        if body.get('disconnect'):
            stream = sm.STREAM_MANAGER._sessions[sid]
            for ws in list(stream._browsers):
                await ws.close()
        else:
            await queues[sid].put(body)
        return web.json_response({'ok': True})
    if len(parts) >= 4 and parts[2] == 'sessions':
        sid = parts[3]
        if len(parts) == 4:
            return web.json_response(sessions[sid])
        action = parts[4]
        if action == 'messages':
            rows = list(reversed(messages[sid]))
            offset, limit = int(request.query.get('offset', 0)), int(request.query.get('limit', 50))
            return web.json_response({'items': rows[offset:offset+limit], 'total': len(rows), 'lineage': [sid]})
        if action == 'subagents':
            return web.json_response({'subagents': []})
        if action == 'control':
            return web.json_response({'session_id': sid, 'control': {}})
        if action == 'inspector':
            return web.json_response({'session_id': sid, 'usage': {}, 'context': {}})
        if action == 'chat' and request.method == 'POST':
            body = await request.json()
            messages[sid].append({'id': len(messages[sid]) + 1, 'role': 'user', 'content': body['message']})
            queue = queues[sid] = asyncio.Queue()
            response = web.StreamResponse(headers={'Content-Type': 'text/event-stream'})
            await response.prepare(request)
            full = ''
            while True:
                data = await queue.get()
                if data.get('finish'):
                    messages[sid].append({'id': len(messages[sid]) + 1, 'role': 'assistant', 'content': full})
                    await response.write(b'event: run.completed\ndata: {}\n\n')
                    break
                if data.get('event'):
                    raw = json.dumps(data.get('data', {}), ensure_ascii=False)
                    await response.write(f"event: {data['event']}\ndata: {raw}\n\n".encode())
                    continue
                delta = data.get('delta', '')
                full += delta
                raw = json.dumps({'delta': delta}, ensure_ascii=False)
                await response.write(f'event: assistant.delta\ndata: {raw}\n\n'.encode())
            return response
    return web.json_response({})


async def main():
    provider = web.Application()
    provider.router.add_route('*', '/{path:.*}', upstream)
    sm.get_stream_manager(server.HERMES_API_URL, server._api_key, server._stream_manager_callbacks)
    runners = [web.AppRunner(provider), web.AppRunner(server.create_app())]
    for runner, port in zip(runners, (18761, 18762)):
        await runner.setup()
        await web.TCPSite(runner, '127.0.0.1', port).start()
    print('READY http://127.0.0.1:18762/#A', flush=True)
    try:
        await asyncio.Event().wait()
    finally:
        await sm.STREAM_MANAGER.close()
        for runner in reversed(runners):
            await runner.cleanup()


if __name__ == '__main__':
    asyncio.run(main())
