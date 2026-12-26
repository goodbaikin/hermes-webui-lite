#!/usr/bin/env python3
"""Hermes WebUI Lite -- aiohttp proxy + static file server + streaming state."""
import asyncio
import json
import os
import logging
import shutil
import time
import uuid
from pathlib import Path
from datetime import datetime
import aiohttp
from aiohttp import web

import organizer

# Load .env file if present
from dotenv import load_dotenv
load_dotenv()

logging.basicConfig(level=logging.INFO)
logger = logging.getLogger(__name__)

PORT = int(os.environ.get("PORT", 8080))
HERMES_API_URL = os.environ.get("HERMES_API_URL", "http://localhost:8642")
_api_key = os.environ.get("HERMES_API_KEY", "")
if not _api_key:
    raise SystemExit("HERMES_API_KEY environment variable is required. See .env.example")

UPLOAD_DIR = Path(__file__).parent / "uploads"
UPLOAD_DIR.mkdir(exist_ok=True)

import subprocess

def _get_git_hash():
    try:
        # Use timestamp for cache busting — changes on every server restart
        override = Path(__file__).parent / '.version_override'
        if override.exists():
            return override.read_text().strip()
        return subprocess.check_output(
            ['git', 'rev-parse', '--short', 'HEAD'],
            cwd=Path(__file__).parent,
            stderr=subprocess.DEVNULL
        ).decode().strip()
    except Exception:
        # Fallback: use timestamp for cache busting when git fails
        return str(int(time.time()))

def _get_build_version():
    """Dynamic version for cache busting — reads .version_override on every call."""
    return _get_git_hash()

_BUILD_TIME = datetime.now().isoformat()

# ============================================================================
# File-based Buffer Backend — append-only JSON Lines for streaming state + events
# ============================================================================
_BUFFER_DIR = Path(os.environ.get("WEBUI_BUFFER_DIR", Path.home() / ".hermes" / "webui-buffer"))
_BUFFER_DIR.mkdir(parents=True, exist_ok=True)

_STREAM_STATE_TTL = 600  # 10 minutes
_QUESTION_STATE_TTL = 2400  # a run that waits for the user is silent for up to 30 minutes
_MAX_STREAM_ITEMS = 2000  # Max items per session to prevent memory bloat
_MAX_PARTIAL_RESPONSE_LEN = 100000  # Max chars for partial_response (100KB)
_MAX_SSE_BUFFER_SIZE = 100  # In-memory cache: only recent events for fast path

# In-memory cache (fast path) — file is the source of truth for replay
_streaming_states = {}
_sse_event_buffers = {}
_session_watchers = {}
_list_watchers = set()


def _state_expired(state, now):
    ttl = _QUESTION_STATE_TTL if state.get("asking") else _STREAM_STATE_TTL
    return now - state.get("updated_at", 0) > ttl


def _notify_list_changed():
    for queue in _list_watchers:
        if queue.empty():
            queue.put_nowait(None)


def _notify_session_changed(session_id):
    # Coalesce invalidations, not transcript content. The HTTP snapshot is truth.
    for queue in (*_session_watchers.get(session_id, ()), *_list_watchers):
        if queue.empty():
            queue.put_nowait(None)


async def websocket_sessions_status(request):
    """Push the running-session set to sidebars whenever a run starts or ends."""
    ws = web.WebSocketResponse(heartbeat=20)
    await ws.prepare(request)
    queue = asyncio.Queue(maxsize=1)
    _list_watchers.add(queue)
    queue.put_nowait(None)

    async def publish():
        while not ws.closed:
            await queue.get()
            streaming = _get_all_streaming_sessions()
            asking = [sid for sid in streaming if _streaming_states.get(sid, {}).get("asking")]
            await ws.send_json({'streaming': streaming, 'asking': asking})

    task = asyncio.create_task(publish())
    try:
        async for _ in ws:
            pass
    finally:
        _list_watchers.discard(queue)
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
    return ws


async def websocket_session_sync(request):
    session_id = request.match_info['session_id']
    ws = web.WebSocketResponse(heartbeat=20)
    await ws.prepare(request)
    queue = asyncio.Queue(maxsize=1)
    watchers = _session_watchers.setdefault(session_id, set())
    watchers.add(queue)
    queue.put_nowait(None)  # Subscribe before asking the browser to read baseline.

    async def publish():
        while not ws.closed:
            await queue.get()
            await ws.send_json({'session_id': session_id})

    task = asyncio.create_task(publish())
    try:
        async for _ in ws:
            pass  # Observation only: this socket never accepts agent commands.
    finally:
        watchers.discard(queue)
        if not watchers:
            _session_watchers.pop(session_id, None)
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
    return ws


def _events_path(session_id):
    """Path to the append-only events file for a session."""
    return _BUFFER_DIR / f"{session_id}.events"


def _state_path(session_id):
    """Path to the JSON state file for a session."""
    return _BUFFER_DIR / f"{session_id}.state"


def _append_sse_event(session_id, event_name, event_data):
    """Update in-memory SSE event cache (file persist is handled by stream_manager)."""
    if session_id not in _sse_event_buffers:
        _sse_event_buffers[session_id] = []
    buf = _sse_event_buffers[session_id]
    offset = len(buf)
    buf.append({
        "name": event_name,
        "data": event_data,
        "offset": offset,
        "timestamp": time.time(),
    })
    if len(buf) > _MAX_SSE_BUFFER_SIZE:
        _sse_event_buffers[session_id] = buf[-_MAX_SSE_BUFFER_SIZE:]
        for i, ev in enumerate(_sse_event_buffers[session_id]):
            ev["offset"] = i


def _get_sse_events_since(session_id, since_offset):
    """Get SSE events from since_offset to latest (file + memory merge)."""
    path = _events_path(session_id)
    events = []
    if path.exists():
        import fcntl
        with open(path, "r", encoding="utf-8") as f:
            fcntl.flock(f.fileno(), fcntl.LOCK_SH)
            try:
                for i, line in enumerate(f):
                    if i < since_offset:
                        continue
                    line = line.strip()
                    if not line:
                        continue
                    try:
                        ev = json.loads(line)
                        ev["offset"] = i
                        events.append(ev)
                    except json.JSONDecodeError:
                        continue
            finally:
                fcntl.flock(f.fileno(), fcntl.LOCK_UN)
    return events


def _get_last_sse_offset(session_id):
    """Get the last offset (line count) for a session."""
    path = _events_path(session_id)
    if not path.exists():
        return 0
    # Fast line count
    import fcntl
    with open(path, "r", encoding="utf-8") as f:
        fcntl.flock(f.fileno(), fcntl.LOCK_SH)
        try:
            count = sum(1 for _ in f)
        finally:
            fcntl.flock(f.fileno(), fcntl.LOCK_UN)
    return count


def _clear_sse_buffer(session_id):
    """Clear SSE event buffer for a session."""
    path = _events_path(session_id)
    if path.exists():
        path.unlink()
    _sse_event_buffers.pop(session_id, None)


def _set_streaming_state(session_id, run_id=None, partial_response=None, tool_cards=None, user_message=None, is_streaming=True, stream_items=None, notice=None, asking=False):
    """Update streaming state for a session (write JSON file)."""
    now = time.time()
    state = {
        "run_id": run_id,
        "partial_response": partial_response or "",
        "tool_cards": tool_cards or [],
        "user_message": user_message or "",
        "notice": notice or "",
        "asking": asking,
        "started_at": now,
        "updated_at": now,
        "is_streaming": is_streaming,
        "stream_items": stream_items or [],
    }
    path = _state_path(session_id)
    import fcntl
    with open(path, "w", encoding="utf-8") as f:
        fcntl.flock(f.fileno(), fcntl.LOCK_EX)
        try:
            json.dump(state, f, ensure_ascii=False)
        finally:
            fcntl.flock(f.fileno(), fcntl.LOCK_UN)
    # Update in-memory cache; notify only on a transition into streaming.
    was_streaming = session_id in _streaming_states
    _streaming_states[session_id] = state
    if not was_streaming:
        _notify_session_changed(session_id)


def _clear_streaming_state(session_id):
    """Clear streaming state when stream ends."""
    path = _state_path(session_id)
    if path.exists():
        path.unlink()
    if _streaming_states.pop(session_id, None) is not None:
        _notify_session_changed(session_id)


def _get_streaming_state(session_id):
    """Get streaming state for a session (file first, then memory cache)."""
    # Check in-memory cache first (fast path)
    state = _streaming_states.get(session_id)
    if state is not None:
        if _state_expired(state, time.time()):
            _streaming_states.pop(session_id, None)
            _clear_streaming_state(session_id)
            return None
        return state
    # Read from file
    path = _state_path(session_id)
    if not path.exists():
        return None
    import fcntl
    with open(path, "r", encoding="utf-8") as f:
        fcntl.flock(f.fileno(), fcntl.LOCK_SH)
        try:
            state = json.load(f)
        finally:
            fcntl.flock(f.fileno(), fcntl.LOCK_UN)
    if _state_expired(state, time.time()):
        _clear_streaming_state(session_id)
        return None
    _streaming_states[session_id] = state
    return state


def _is_streaming(session_id):
    """Check if a session is currently streaming."""
    state = _get_streaming_state(session_id)
    return state is not None and state.get("is_streaming", False)


def _get_all_streaming_sessions():
    """Return list of session IDs that are currently streaming."""
    now = time.time()
    streaming = []
    stale = []
    # Check in-memory first
    for sid, state in list(_streaming_states.items()):
        if _state_expired(state, now):
            stale.append(sid)
        elif state.get("is_streaming", False):
            streaming.append(sid)
    for sid in stale:
        _streaming_states.pop(sid, None)
    # Also scan files for states not in memory
    try:
        for path in _BUFFER_DIR.glob("*.state"):
            sid = path.stem
            if sid in _streaming_states:
                continue
            try:
                import fcntl
                with open(path, "r", encoding="utf-8") as f:
                    fcntl.flock(f.fileno(), fcntl.LOCK_SH)
                    try:
                        state = json.load(f)
                    finally:
                        fcntl.flock(f.fileno(), fcntl.LOCK_UN)
                if _state_expired(state, now):
                    path.unlink()
                    continue
                if state.get("is_streaming", False):
                    streaming.append(sid)
                    _streaming_states[sid] = state
            except Exception:
                continue
    except Exception:
        pass
    return streaming


def _update_streaming_from_sse_event(session_id, event_name, event_data):
    """Parse SSE event and update streaming state (in-memory + file persist)."""
    state = _get_streaming_state(session_id)
    if state is None:
        return
    try:
        parsed = json.loads(event_data) if event_data else {}
        stream_items = state.get("stream_items", [])
        # Update partial response from delta events
        if event_name == "assistant.delta" and "delta" in parsed:
            current = state.get("partial_response", "")
            delta = parsed["delta"]
            # Limit partial_response size to prevent memory bloat
            if len(current) + len(delta) > _MAX_PARTIAL_RESPONSE_LEN:
                head_len = _MAX_PARTIAL_RESPONSE_LEN // 2
                tail_len = _MAX_PARTIAL_RESPONSE_LEN // 2 - 3
                state["partial_response"] = current[:head_len] + "..." + delta[-tail_len:] if len(delta) > tail_len else current[:head_len] + "..." + delta
            else:
                state["partial_response"] = current + delta
            # Append text item to stream_items for chronological reconstruction
            item_delta = delta[:500] + "..." if len(delta) > 500 else delta
            stream_items.append({"type": "text", "content": item_delta})
        if event_name in ("reasoning.delta", "tool.arguments.delta") and parsed.get("delta"):
            item_type = "reasoning" if event_name == "reasoning.delta" else "tool_arguments"
            tool_call_id = parsed.get("tool_call_id", "")
            last = stream_items[-1] if stream_items else {}
            if last.get("type") == item_type and last.get("tool_call_id", "") == tool_call_id:
                last["content"] = (last.get("content", "") + parsed["delta"])[-_MAX_PARTIAL_RESPONSE_LEN:]
            else:
                stream_items.append({"type": item_type, "content": parsed["delta"][-_MAX_PARTIAL_RESPONSE_LEN:],
                                     "tool_call_id": tool_call_id, "tool_name": parsed.get("tool_name", "")})
        if event_name.startswith("steer."):
            stream_items.append({"type": "steer", "event": event_name[len("steer."):],
                                 "steer_id": parsed.get("steer_id", ""), "text": parsed.get("text", "")})
        if event_name.startswith("question."):
            state["asking"] = event_name == "question.asked"
            if not state["asking"]:
                stream_items.append({"type": "question", **{key: parsed.get(key) for key in ("questions", "answers", "outcome")}})
        # Track tool cards
        if event_name == "tool.started":
            tool_cards = state.get("tool_cards", [])
            tool_card = {
                "tool_call_id": parsed.get("tool_call_id", ""),
                "tool_name": parsed.get("tool_name", ""),
                "preview": parsed.get("preview", ""),
                "args": parsed.get("args"),
                "completed": False,
            }
            tool_cards.append(tool_card)
            state["tool_cards"] = tool_cards
            stream_items.append({"type": "tool", "event": "started", "tool_call_id": parsed.get("tool_call_id", ""), "tool_name": parsed.get("tool_name", "")})
        if event_name == "tool.progress":
            tool_id = parsed.get("tool_call_id")
            for tc in reversed(state.get("tool_cards", [])):
                if not tc.get("completed") and ((tool_id and tc.get("tool_call_id") == tool_id) or
                        (not tool_id and tc.get("tool_name") == parsed.get("tool_name"))):
                    tc["preview"] = parsed.get("preview", tc.get("preview", ""))
                    tc["args"] = parsed.get("args", tc.get("args"))
                    break
            stream_items.append({"type": "tool", "event": "progress", "tool_call_id": parsed.get("tool_call_id", ""), "tool_name": parsed.get("tool_name", "")})
        if event_name == "tool.completed":
            tool_cards = state.get("tool_cards", [])
            tool_call_id = parsed.get("tool_call_id", "")
            matched = False
            for tc in tool_cards:
                if tool_call_id and tc.get("tool_call_id") == tool_call_id:
                    tc["completed"] = True
                    tc["result_preview"] = parsed.get("result_preview", "")
                    matched = True
                    break
            if not matched:
                for tc in tool_cards:
                    if not tc.get("completed") and tc.get("tool_name") == parsed.get("tool_name"):
                        tc["completed"] = True
                        tc["result_preview"] = parsed.get("result_preview", "")
                        break
            state["tool_cards"] = tool_cards
            stream_items.append({"type": "tool", "event": "completed", "tool_call_id": parsed.get("tool_call_id", ""), "tool_name": parsed.get("tool_name", "")})
        # Trim stream_items to prevent unbounded growth
        if len(stream_items) > _MAX_STREAM_ITEMS:
            stream_items = stream_items[:100] + stream_items[-(_MAX_STREAM_ITEMS - 100):]
        # Mark done on completion events
        if event_name in ("run.completed", "run.failed", "run.cancelled", "run.error", "done"):
            state["is_streaming"] = False
        state["stream_items"] = stream_items
        state["updated_at"] = time.time()
        # Persist to file immediately (fast append, no Redis overhead)
        _set_streaming_state(
            session_id,
            run_id=state.get("run_id"),
            partial_response=state.get("partial_response"),
            tool_cards=state.get("tool_cards"),
            user_message=state.get("user_message"),
            is_streaming=state.get("is_streaming"),
            stream_items=state.get("stream_items"),
            notice=state.get("notice"),
            asking=state.get("asking", False),
        )
        if event_name.startswith("question."):
            _notify_list_changed()
    except (json.JSONDecodeError, Exception):
        pass


# ============================================================================
# Shared ClientSession (connection pooling) — managed via app cleanup context
# ============================================================================
async def _client_session_ctx(app):
    """aiohttp application cleanup context for ClientSession."""
    connector = aiohttp.TCPConnector(
        limit=100,
        limit_per_host=20,
        ttl_dns_cache=300,
        use_dns_cache=True,
        enable_cleanup_closed=True,
    )
    session = aiohttp.ClientSession(connector=connector)
    app['client_session'] = session
    yield
    await session.close()

async def _get_session(app=None):
    if app is None:
        # Fallback: try to get from current request's app
        from aiohttp.web import Application
        # This is a hack — proper way is to pass app around
        pass
    return app['client_session']

# ============================================================================
# CORS Middleware
# ============================================================================
@web.middleware
async def cors_middleware(request, handler):
    if request.method == "OPTIONS":
        response = web.Response(status=204)
    else:
        response = await handler(request)
    response.headers["Access-Control-Allow-Origin"] = "*"
    response.headers["Access-Control-Allow-Methods"] = "GET, POST, PATCH, DELETE, OPTIONS"
    response.headers["Access-Control-Allow-Headers"] = "Content-Type, Authorization"
    return response

# ============================================================================
# Stream Manager (WebSocket + SSE bridge)
# ============================================================================
from stream_manager import get_stream_manager, STREAM_MANAGER

# Pass server-side state management callbacks to StreamManager
_stream_manager_callbacks = {
    'on_sse_event': _update_streaming_from_sse_event,
    'on_stream_end': _clear_streaming_state,
    'on_stream_start': lambda sid, msg: _set_streaming_state(sid, is_streaming=True, user_message=msg),
    'on_wake_start': lambda sid, notice: _set_streaming_state(sid, is_streaming=True, notice=notice),
}

# ============================================================================
# API Proxy (HTTP + SSE streaming)
# ============================================================================
# ============================================================================
# Differential SSE Serving (Phase 3: cross-device sync)
# ============================================================================
async def _serve_buffered_events(request, session_id, since_offset):
    """Serve buffered SSE events from since_offset for differential fetching.
    
    The proxy() function keeps reading from API Server even after client
    disconnect, buffering events to disk. Clients can reconnect with since=N
    to catch up on missed events.
    """
    response = web.StreamResponse(status=200)
    response.headers["Content-Type"] = "text/event-stream"
    response.headers["Cache-Control"] = "no-cache"
    await response.prepare(request)
    
    events = _get_sse_events_since(session_id, since_offset)
    event_count = len(events)
    
    # Send buffered events
    for event in events:
        event_str = f"event: {event['name']}\ndata: {event['data']}\n\n"
        await response.write(event_str.encode("utf-8"))
    
    # Send done marker
    await response.write(b"event: done\ndata: [DONE]\n\n")
    
    await response.write_eof()
    logger.debug(f"Served {event_count} buffered events for session {session_id} since offset {since_offset}")
    return response


async def proxy(request):
    """Proxy all API requests to Hermes API Server with Bearer auth.
    
    For SSE streaming endpoints, intercepts events to maintain server-side
    streaming state per session.
    """
    path = request.path
    if path.startswith('/'):
        path = path[1:]
    target_url = f"{HERMES_API_URL}/{path}"
    
    headers = {"Authorization": f"Bearer {_api_key}"}
    ct = request.headers.get("Content-Type")
    if ct:
        headers["Content-Type"] = ct
    
    body = await request.read() if request.can_read_body else None
    
    # Detect session ID from path for streaming state tracking
    session_id = None
    path_parts = path.strip('/').split('/')
    if len(path_parts) >= 2 and path_parts[0] == 'api' and path_parts[1] == 'sessions':
        if len(path_parts) >= 3:
            session_id = path_parts[2]
    
    # CRITICAL: Pass session ID to API Server via header
    if session_id:
        headers["X-Hermes-Session-Id"] = session_id
    
    # Phase 3: Differential SSE — serve buffered events since offset
    since_offset = request.query.get("since")
    if since_offset is not None and session_id:
        try:
            since_offset = int(since_offset)
        except ValueError:
            since_offset = None
    
    if since_offset is not None and session_id:
        return await _serve_buffered_events(request, session_id, since_offset)
    
    # Intercept /api/sessions/{id}/status — return empty response (not in API Server)
    is_status_endpoint = (
        len(path_parts) >= 4
        and path_parts[0] == 'api'
        and path_parts[1] == 'sessions'
        and path_parts[3] == 'status'
        and request.method == 'GET'
    )
    
    if is_status_endpoint:
        return web.json_response({
            "last_message_id": None,
            "message_count": 0,
        })
    
    # Intercept /api/streaming-sessions — return empty list (not in API Server)
    is_streaming_sessions_endpoint = (
        len(path_parts) >= 2
        and path_parts[0] == 'api'
        and path_parts[1] == 'streaming-sessions'
        and request.method == 'GET'
    )
    
    if is_streaming_sessions_endpoint:
        return web.json_response({"streaming_sessions": []})
    
    # Intercept /api/workspaces — proxy to API Server or return empty list
    is_workspaces_endpoint = (
        len(path_parts) >= 2
        and path_parts[0] == 'api'
        and path_parts[1] == 'workspaces'
        and request.method == 'GET'
    )
    
    if is_workspaces_endpoint:
        try:
            session = request.app['client_session']
            async with session.request(
                request.method, f"{HERMES_API_URL}/api/workspaces",
                headers=headers,
                timeout=aiohttp.ClientTimeout(total=30)
            ) as resp:
                body = await resp.read()
                return web.Response(
                    body=body,
                    status=resp.status,
                    content_type=resp.content_type or "application/json"
                )
        except Exception:
            # Fallback: return empty list if API Server doesn't support workspaces yet
            return web.json_response({"workspaces": []})
    
    try:
        session = request.app['client_session']
        async with session.request(
            request.method, target_url,
            headers=headers, data=body,
            params=request.query,
            timeout=aiohttp.ClientTimeout(total=300)
        ) as resp:
            content_type = resp.content_type or ""
            is_streaming = (
                "text/event-stream" in content_type
                or resp.headers.get("Transfer-Encoding") == "chunked"
            )
            
            if is_streaming:
                response = web.StreamResponse(status=resp.status)
                response.headers["Content-Type"] = content_type
                if "Transfer-Encoding" in resp.headers:
                    response.headers["Transfer-Encoding"] = resp.headers["Transfer-Encoding"]
                await response.prepare(request)
                
                # Initialize streaming state for this session
                if session_id:
                    _set_streaming_state(session_id, is_streaming=True)
                
                # SSE parse buffer for cross-chunk event reconstruction
                # Use bytes buffer to avoid UTF-8 split issues at chunk boundaries
                sse_buffer_bytes = b""
                client_disconnected = False
                max_buffer_size = 1024 * 1024  # 1MB cap for safety
                
                try:
                    async for line in resp.content:
                        # line includes the newline(s) — safe for multi-byte chars
                        sse_buffer_bytes += line

                        # Safety: cap buffer size to prevent unbounded memory growth
                        if len(sse_buffer_bytes) > max_buffer_size:
                            logger.warning(f"SSE buffer exceeded 1MB for session {session_id}, truncating")
                            sse_buffer_bytes = sse_buffer_bytes[-65536:]

                        if not client_disconnected:
                            try:
                                await response.write(line)
                                await response.drain()
                            except (ConnectionResetError, BrokenPipeError, aiohttp.ClientConnectionError, OSError) as e:
                                logger.debug(f"Client disconnected during SSE stream: {e}")
                                client_disconnected = True
                                # Don't break — continue reading from API Server to buffer events

                        # Always parse and buffer events regardless of client state
                        if session_id:
                            # Process complete events from buffer
                            while True:
                                # Find next complete event (terminated by double newline)
                                event_end = sse_buffer_bytes.find(b'\n\n')
                                if event_end == -1:
                                    event_end = sse_buffer_bytes.find(b'\r\n\r\n')
                                if event_end == -1:
                                    break  # No complete event in buffer yet

                                event_bytes = sse_buffer_bytes[:event_end]
                                sse_buffer_bytes = sse_buffer_bytes[event_end + 2:]
                                # Skip any leading newlines from previous event
                                while sse_buffer_bytes.startswith(b'\n') or sse_buffer_bytes.startswith(b'\r\n'):
                                    if sse_buffer_bytes.startswith(b'\r\n'):
                                        sse_buffer_bytes = sse_buffer_bytes[2:]
                                    else:
                                        sse_buffer_bytes = sse_buffer_bytes[1:]

                                # Skip empty events (keepalive)
                                if not event_bytes.strip():
                                    continue

                                # Decode complete event as UTF-8 (safe because we have complete event)
                                try:
                                    event_text = event_bytes.decode('utf-8')
                                except UnicodeDecodeError:
                                    event_text = event_bytes.decode('utf-8', errors='replace')

                                # Parse event lines per SSE spec
                                event_lines = event_text.replace('\r\n', '\n').split('\n')
                                event_name = None
                                data_lines = []
                                for el in event_lines:
                                    if el.startswith('event:'):
                                        event_name = el[6:].strip()
                                    elif el.startswith('data:'):
                                        # SSE spec: preserve everything after "data:" (first space is part of value)
                                        data_lines.append(el[5:])

                                if not event_name:
                                    continue

                                # Join data lines with newline per SSE spec
                                event_data = "\n".join(data_lines)

                                _update_streaming_from_sse_event(session_id, event_name, event_data)
                                _append_sse_event(session_id, event_name, event_data)
                                # If stream ended, clear state and buffer
                                if event_name in ('run.completed', 'run.failed', 'run.cancelled', 'done'):
                                    logger.debug(f"Stream ended for session {session_id}")
                                    _clear_streaming_state(session_id)
                                    _clear_sse_buffer(session_id)
                except asyncio.CancelledError:
                    raise
                except (ConnectionResetError, BrokenPipeError, aiohttp.ClientConnectionError, OSError) as e:
                    logger.debug(f"API Server connection error during SSE stream: {e}")
                except Exception as e:
                    logger.error(f"Unexpected error during SSE proxy for session {session_id}: {e}", exc_info=True)
                finally:
                    if not client_disconnected:
                        try:
                            await response.write_eof()
                        except Exception:
                            pass
                    # Client disconnected — state is kept for reconnect
                    # API Server connection will be closed when resp context exits
                return response
            else:
                body = await resp.read()
                return web.Response(
                    body=body,
                    status=resp.status,
                    content_type=content_type
                )
    except aiohttp.ClientConnectorError as e:
        logger.error(f"Cannot connect to API server at {HERMES_API_URL}: {e}")
        return web.json_response(
            {"error": "API_SERVER_UNREACHABLE", "message": f"Cannot connect to {HERMES_API_URL}"},
            status=502
        )
    except aiohttp.ClientPayloadError as e:
        logger.error(f"API payload error (response too large or malformed): {e}")
        return web.json_response(
            {"error": "PAYLOAD_ERROR", "message": "Response from API server was too large or malformed"},
            status=502
        )
    except aiohttp.ClientError as e:
        logger.error(f"API proxy error: {e}")
        return web.json_response(
            {"error": "PROXY_ERROR", "message": str(e)},
            status=502
        )
    except Exception as e:
        logger.error(f"Unexpected proxy error: {e}", exc_info=True)
        return web.json_response(
            {"error": "INTERNAL_ERROR", "message": str(e)},
            status=500
        )

# ============================================================================
# WebSocket Proxy
# ============================================================================
async def websocket_proxy(request):
    """Proxy WebSocket connections to Hermes API Server."""
    ws_server = web.WebSocketResponse()
    await ws_server.prepare(request)
    
    target_ws_url = HERMES_API_URL.replace("http://", "ws://").replace("https://", "wss://")
    
    try:
        session = request.app['client_session']
        async with session.ws_connect(
            f"{target_ws_url}/ws",
            headers={"Authorization": f"Bearer {_api_key}"},
            autoping=False,
            timeout=aiohttp.ClientTimeout(total=300)
        ) as ws_client:
            # Bidirectional forwarding
            async def client_to_server():
                async for msg in ws_server:
                    if msg.type == web.WSMsgType.TEXT:
                        await ws_client.send_str(msg.data)
                    elif msg.type == web.WSMsgType.BINARY:
                        await ws_client.send_bytes(msg.data)
                    elif msg.type == web.WSMsgType.CLOSE:
                        await ws_client.close()
                        break
                    elif msg.type == web.WSMsgType.PING:
                        await ws_client.pong(msg.data)
                    elif msg.type == web.WSMsgType.PONG:
                        pass
            
            async def server_to_client():
                async for msg in ws_client:
                    if msg.type == aiohttp.WSMsgType.TEXT:
                        await ws_server.send_str(msg.data)
                    elif msg.type == aiohttp.WSMsgType.BINARY:
                        await ws_server.send_bytes(msg.data)
                    elif msg.type == aiohttp.WSMsgType.PING:
                        await ws_server.pong(msg.data)
                    elif msg.type == aiohttp.WSMsgType.PONG:
                        pass
                    elif msg.type == aiohttp.WSMsgType.CLOSE:
                        await ws_server.close()
                        break
            
            await asyncio.gather(client_to_server(), server_to_client())
    except Exception as e:
        logger.error(f"WebSocket proxy error: {e}")
    finally:
        if not ws_server.closed:
            try:
                await ws_server.close()
            except Exception:
                pass
    
    return ws_server

async def _get_profile_config(profile_name):
    """Get profile config directly by profile name (no session required)."""
    if not profile_name:
        return None
    try:
        session = await _get_client_session()
        async with session.get(
            f"{HERMES_API_URL}/api/profiles/{profile_name}",
            headers={"Authorization": f"Bearer {_api_key}"},
            timeout=aiohttp.ClientTimeout(total=5)
        ) as resp:
            if resp.status != 200:
                return None
            config = await resp.json()
            return {
                'profile': profile_name,
                'node_id': config.get('node_id'),
                'path_prefixes': config.get('path_prefixes', []),
                'active_workspace': config.get('active_workspace'),
            }
    except Exception:
        return None


async def _get_session_profile_config(session_id):
    """Get profile config (node_id, path_prefixes, active_workspace) from session via API Server."""
    if not session_id or session_id == 'default':
        return None
    try:
        session = await _get_client_session()
        async with session.get(
            f"{HERMES_API_URL}/api/sessions/{session_id}",
            headers={"Authorization": f"Bearer {_api_key}"},
            timeout=aiohttp.ClientTimeout(total=5)
        ) as resp:
            if resp.status != 200:
                return None
            data = await resp.json()
            session_data = data.get('session', data)
            profile = session_data.get('profile') or session_data.get('workspace')
            if not profile:
                return None
    except Exception:
        return None

    return await _get_profile_config(profile)


async def _node_exec(app, node_id, cmd, cwd=None, timeout=30):
    """Execute a command on a remote node via API Server."""
    session = await _get_client_session()
    body = {
        "command": "terminal.exec",
        "params": {"cmd": cmd, "timeoutMs": timeout * 1000},
        "timeoutMs": timeout * 1000,
    }
    if cwd:
        body["params"]["cwd"] = cwd
    async with session.post(
        f"{HERMES_API_URL}/v1/nodes/{node_id}/invoke",
        headers={"Authorization": f"Bearer {_api_key}", "Content-Type": "application/json"},
        json=body,
        timeout=aiohttp.ClientTimeout(total=timeout + 5)
    ) as resp:
        data = await resp.json()
        if not data.get("ok"):
            error = data.get("error", {})
            return {"output": "", "stderr": error.get("message", "Unknown error"), "exit_code": 1}
        payload = data.get("payload", {})
        return {
            "output": payload.get("stdout", ""),
            "stderr": payload.get("stderr", ""),
            "exit_code": payload.get("exitCode", 0),
        }

_client_session = None

async def _get_client_session():
    """Get aiohttp ClientSession for internal API calls."""
    global _client_session
    if _client_session is None or _client_session.closed:
        _client_session = aiohttp.ClientSession()
    return _client_session

async def _close_client_session():
    """Close the global client session."""
    global _client_session
    if _client_session and not _client_session.closed:
        await _client_session.close()
        _client_session = None

# ============================================================================
# Terminal (xterm.js) — WebSocket to PTY bridge with multi-tab support
# ============================================================================
import pty
import struct
import termios
import fcntl

_terminal_processes = {}  # session_id -> {'proc': Process, 'ws': WebSocketResponse, 'master_fd': int}
_terminal_lock = asyncio.Lock()

async def terminal_websocket(request):
    """WebSocket endpoint for browser terminal (xterm.js). Single terminal per session."""
    session_id = request.match_info.get("session_id", "default")
    key = session_id
    ws = web.WebSocketResponse()
    await ws.prepare(request)
    logger.info(f"[terminal] WebSocket connected: session={session_id}")

    # Claim ownership before lookup/connect awaits; an older request must not
    # replace a newer connection or remove its registry entry during cleanup.
    entry = {'ws': ws, 'api_ws': None}
    async with _terminal_lock:
        old = _terminal_processes.get(key)
        _terminal_processes[key] = entry
    try:
        if old:
            for connection in (old.get('api_ws'), old.get('ws')):
                if connection is not None and not connection.closed:
                    await connection.close()
        if session_id and session_id != 'default':
            profile_config = await _get_session_profile_config(session_id)
        else:
            profile_config = await _get_profile_config(request.query.get('profile') or 'default')
        if _terminal_processes.get(key) is not entry or ws.closed:
            return ws
        if not profile_config:
            await ws.send_str('\x1b[91m[Unable to resolve terminal profile]\x1b[0m\r\n')
            await ws.close(code=1008)
            return ws
        profile_name = profile_config['profile']
        node_id = profile_config.get('node_id')
        if not isinstance(node_id, str) or not node_id:
            await ws.close(code=1008)
            return ws
        # 'local' is local to the API host, not this WebUI process. All
        # concrete nodes (including lxc-207) go through the API registry.
        if node_id == 'local':
            node_id = 'default'
        path_prefixes = profile_config.get('path_prefixes', [])
        initial_cwd = path_prefixes[0] if path_prefixes else None
        return await _terminal_websocket_remote(
            request, ws, key, session_id, node_id, entry, initial_cwd, profile_name)
    finally:
        async with _terminal_lock:
            if _terminal_processes.get(key) is entry:
                _terminal_processes.pop(key, None)
        for connection in (entry.get('api_ws'), ws):
            if connection is not None and not connection.closed:
                await connection.close()


async def _terminal_websocket_api_server(request, ws, key, session_id, initial_cwd=None):
    """API Server local terminal — PTY-based for full terminal emulation."""
    master_fd, slave_fd = pty.openpty()

    env = os.environ.copy()
    if initial_cwd:
        env['PWD'] = initial_cwd
    env['TERM'] = 'xterm-256color'

    try:
        proc = await asyncio.create_subprocess_exec(
            '/bin/bash', '-l',
            stdin=slave_fd,
            stdout=slave_fd,
            stderr=slave_fd,
            cwd=initial_cwd,
            env=env,
            start_new_session=True,
        )
        os.close(slave_fd)
    except Exception as e:
        os.close(master_fd)
        logger.error(f"Failed to start bash for terminal: {e}")
        await ws.close()
        return ws

    async def pty_to_ws():
        """Forward PTY master output to WebSocket."""
        loop = asyncio.get_event_loop()
        try:
            while True:
                try:
                    chunk = await loop.run_in_executor(None, os.read, master_fd, 4096)
                    if not chunk:
                        break
                    text = chunk.decode('utf-8', errors='replace')
                    logger.info(f"[pty] sending: {repr(text[:50])} len={len(text)}")
                    await ws.send_str(text)
                except OSError:
                    break
        except asyncio.CancelledError:
            raise
        except Exception as e:
            logger.error(f"[pty] error: {e}")

    task = asyncio.create_task(pty_to_ws())

    async with _terminal_lock:
        _terminal_processes[key] = {
            'proc': proc, 'ws': ws, 'task': task, 'master_fd': master_fd,
            'node_id': 'local', 'profile_name': 'default', 'initial_cwd': initial_cwd
        }

    try:
        async for msg in ws:
            if msg.type == web.WSMsgType.TEXT:
                data = msg.data
                logger.info(f"[terminal] received text: len={len(data)} data={repr(data[:50])}")
                if data.startswith('\x01'):
                    # Control message: \x01RESIZE:cols,rows
                    if data.startswith('\x01RESIZE:'):
                        _, size = data.split(':', 1)
                        cols, rows = map(int, size.split(','))
                        try:
                            size_struct = struct.pack('HHHH', rows, cols, 0, 0)
                            fcntl.ioctl(master_fd, termios.TIOCSWINSZ, size_struct)
                        except Exception:
                            pass
                else:
                    # Regular input — forward to PTY
                    try:
                        os.write(master_fd, data.encode('utf-8'))
                    except (BrokenPipeError, OSError):
                        break
            elif msg.type == web.WSMsgType.BINARY:
                try:
                    os.write(master_fd, msg.data)
                except Exception:
                    pass
            elif msg.type == web.WSMsgType.CLOSE:
                break
    except Exception:
        pass
    finally:
        async with _terminal_lock:
            _terminal_processes.pop(key, None)
        task.cancel()
        try:
            proc.kill()
            await proc.wait()
        except Exception:
            pass
        try:
            os.close(master_fd)
        except Exception:
            pass
        if not ws.closed:
            try:
                await ws.close()
            except Exception:
                pass
    return ws


async def _terminal_websocket_reuse_local(request, ws, key, session_id):
    """Reuse existing local PTY — just forward new browser WS messages to it."""
    async with _terminal_lock:
        entry = _terminal_processes.get(key)
        if not entry:
            logger.error(f"[terminal] reuse_local: no entry for {key}")
            await ws.close()
            return ws
        master_fd = entry.get('master_fd')
        proc = entry.get('proc')

    if master_fd is None or proc is None:
        logger.error(f"[terminal] reuse_local: missing fd or proc for {key}")
        await ws.close()
        return ws

    try:
        async for msg in ws:
            if msg.type == web.WSMsgType.TEXT:
                data = msg.data
                if data.startswith('\x01'):
                    if data.startswith('\x01RESIZE:'):
                        _, size = data.split(':', 1)
                        cols, rows = map(int, size.split(','))
                        try:
                            size_struct = struct.pack('HHHH', rows, cols, 0, 0)
                            fcntl.ioctl(master_fd, termios.TIOCSWINSZ, size_struct)
                        except Exception:
                            pass
                else:
                    try:
                        os.write(master_fd, data.encode('utf-8'))
                    except (BrokenPipeError, OSError):
                        break
            elif msg.type == web.WSMsgType.BINARY:
                try:
                    os.write(master_fd, msg.data)
                except Exception:
                    pass
            elif msg.type == web.WSMsgType.CLOSE:
                break
    except Exception:
        pass
    finally:
        # Only remove from _terminal_processes if this ws is still the current one
        async with _terminal_lock:
            current = _terminal_processes.get(key)
            if current and current.get('ws') is ws:
                _terminal_processes.pop(key, None)
        if proc:
            try:
                proc.kill()
                await proc.wait()
            except Exception:
                pass
        if master_fd is not None:
            try:
                os.close(master_fd)
            except Exception:
                pass
        if not ws.closed:
            try:
                await ws.close()
            except Exception:
                pass
    return ws


async def _terminal_websocket_reuse_remote(request, ws, key, session_id, node_id, profile_name):
    """Reuse existing remote terminal — just swap browser WS and proxy messages."""
    import base64

    async with _terminal_lock:
        entry = _terminal_processes.get(key)
        if not entry:
            logger.error(f"[terminal] reuse_remote: no entry for {key}")
            await ws.close()
            return ws
        api_ws = entry.get('api_ws')

    if api_ws is None or api_ws.closed:
        logger.error(f"[terminal] reuse_remote: api_ws closed for {key}, reconnecting...")
        # Fallback: create new remote connection
        api_ws_url = HERMES_API_URL.replace("http://", "ws://").replace("https://", "wss://")
        target_url = f"{api_ws_url}/ws/nodes/{node_id}/terminal?token={_api_key}"
        if profile_name:
            target_url += f"&profile={profile_name}"
        session = await _get_client_session()
        try:
            api_ws = await session.ws_connect(
                target_url,
                autoping=True,
                timeout=aiohttp.ClientTimeout(total=30)
            )
            async with _terminal_lock:
                if key in _terminal_processes:
                    _terminal_processes[key]['api_ws'] = api_ws
        except Exception as e:
            logger.error(f"[terminal] reuse_remote: reconnect failed: {e}")
            await ws.close()
            return ws

    async def browser_to_api():
        try:
            async for msg in ws:
                if api_ws.closed:
                    break
                if msg.type == web.WSMsgType.TEXT:
                    data = msg.data
                    if data.startswith('\x01'):
                        if data.startswith('\x01RESIZE:'):
                            _, size = data.split(':', 1)
                            cols, rows = map(int, size.split(','))
                            if not api_ws.closed:
                                try:
                                    await api_ws.send_str(json.dumps({
                                        "type": "resize",
                                        "cols": cols,
                                        "rows": rows,
                                    }))
                                except Exception:
                                    pass
                        continue
                    if not api_ws.closed:
                        try:
                            await api_ws.send_str(json.dumps({
                                "type": "input",
                                "data": base64.b64encode(data.encode('utf-8')).decode('ascii'),
                            }))
                        except Exception:
                            pass
                elif msg.type == web.WSMsgType.BINARY:
                    if not api_ws.closed:
                        try:
                            await api_ws.send_str(json.dumps({
                                "type": "input",
                                "data": base64.b64encode(msg.data).decode('ascii'),
                            }))
                        except Exception:
                            pass
                elif msg.type == web.WSMsgType.CLOSE:
                    break
        except Exception:
            pass

    async def api_to_browser():
        try:
            async for msg in api_ws:
                if ws.closed:
                    break
                if msg.type == aiohttp.WSMsgType.TEXT:
                    try:
                        data = json.loads(msg.data)
                        msg_type = data.get("type")
                        if msg_type == "output":
                            output_b64 = data.get("data", "")
                            try:
                                output = base64.b64decode(output_b64).decode('utf-8', errors='replace')
                                if not ws.closed:
                                    await ws.send_str(output)
                            except Exception:
                                pass
                        elif msg_type == "close":
                            if not ws.closed:
                                await ws.send_str('\r\n\x1b[90m[Connection closed]\x1b[0m\r\n')
                            break
                        elif msg_type == "error":
                            error = data.get("error", "Unknown error")
                            if not ws.closed:
                                await ws.send_str(f'\x1b[91m[Error: {error}]\x1b[0m\r\n')
                            break
                    except json.JSONDecodeError:
                        if not ws.closed:
                            await ws.send_str(msg.data)
                elif msg.type == aiohttp.WSMsgType.BINARY:
                    if not ws.closed:
                        await ws.send_bytes(msg.data)
                elif msg.type == aiohttp.WSMsgType.CLOSE:
                    break
        except Exception:
            pass

    # Either disconnect must finish the relay; gather alone leaves the other
    # reader waiting forever and keeps a stale terminal entry registered.
    relay_tasks = [asyncio.create_task(browser_to_api()), asyncio.create_task(api_to_browser())]
    try:
        await asyncio.wait(relay_tasks, return_when=asyncio.FIRST_COMPLETED)
    except Exception:
        pass
    finally:
        for task in relay_tasks:
            task.cancel()
        await asyncio.gather(*relay_tasks, return_exceptions=True)
        if api_ws and not api_ws.closed:
            try:
                await api_ws.close()
            except Exception:
                pass
        async with _terminal_lock:
            current = _terminal_processes.get(key)
            if current and current.get('ws') is ws:
                _terminal_processes.pop(key, None)
        if not ws.closed:
            try:
                await ws.close()
            except Exception:
                pass
    return ws


async def _terminal_websocket_remote(request, ws, key, session_id, node_id, entry, initial_cwd=None, profile_name=None):
    """Remote node terminal — bidirectional WebSocket streaming to API Server.

    Connects to API Server's /ws/nodes/{node_id}/terminal and proxies
    all traffic between browser and remote node PTY.
    """
    import base64

    # Build API Server WebSocket URL
    api_ws_url = HERMES_API_URL.replace("http://", "ws://").replace("https://", "wss://")
    target_url = f"{api_ws_url}/ws/nodes/{node_id}/terminal?token={_api_key}"
    if profile_name:
        target_url += f"&profile={profile_name}"

    logger.info(f"[terminal] connecting to API Server WS: {api_ws_url}/ws/nodes/{node_id}/terminal (profile={profile_name})")

    session = await _get_client_session()
    api_ws = None

    try:
        api_ws = await session.ws_connect(
            target_url,
            autoping=True,
            timeout=aiohttp.ClientTimeout(total=30)
        )
        logger.info(f"[terminal] API Server WS connected for node {node_id}")
    except Exception as e:
        logger.error(f"[terminal] failed to connect to API Server WS: {e}")
        await ws.send_str(f'\x1b[91m[Failed to connect to {node_id}: {e}]\x1b[0m\r\n')
        if not ws.closed:
            await ws.close()
        return ws

    entry['api_ws'] = api_ws
    if _terminal_processes.get(key) is not entry or ws.closed:
        return ws  # terminal_websocket closes only this attempt's sockets
    entry.update(node_id=node_id, profile_name=profile_name, initial_cwd=initial_cwd)

    # Send initial banner for remote mode (no prompt — wait for PTY to send real prompt)
    await ws.send_str(f'\x1b[90m[Connected to {node_id} via API Server]\x1b[0m\r\n')

    async def browser_to_api():
        """Forward browser WebSocket messages to API Server."""
        try:
            async for msg in ws:
                if api_ws.closed:
                    logger.info("[terminal] browser_to_api: api_ws closed, breaking")
                    break
                if msg.type == web.WSMsgType.TEXT:
                    data = msg.data
                    logger.info(f"[terminal] browser→api: type=TEXT len={len(data)} data={repr(data[:30])}")
                    if data.startswith('\x01'):
                        # Control message: resize
                        if data.startswith('\x01RESIZE:'):
                            _, size = data.split(':', 1)
                            cols, rows = map(int, size.split(','))
                            if not api_ws.closed:
                                try:
                                    await api_ws.send_str(json.dumps({
                                        "type": "resize",
                                        "cols": cols,
                                        "rows": rows,
                                    }))
                                    logger.info(f"[terminal] browser→api: resize sent ok")
                                except Exception as send_err:
                                    logger.error(f"[terminal] browser→api: resize send failed: {send_err}")
                        continue
                    # Regular input — send as base64-encoded write
                    if not api_ws.closed:
                        try:
                            payload = json.dumps({
                                "type": "input",
                                "data": base64.b64encode(data.encode('utf-8')).decode('ascii'),
                            })
                            await api_ws.send_str(payload)
                            logger.info(f"[terminal] browser→api: input sent ok, len={len(data)}")
                        except Exception as send_err:
                            logger.error(f"[terminal] browser→api: input send failed: {send_err}")
                elif msg.type == web.WSMsgType.BINARY:
                    logger.info(f"[terminal] browser→api: type=BINARY len={len(msg.data)}")
                    if not api_ws.closed:
                        try:
                            await api_ws.send_str(json.dumps({
                                "type": "input",
                                "data": base64.b64encode(msg.data).decode('ascii'),
                            }))
                            logger.info(f"[terminal] browser→api: binary input sent ok")
                        except Exception as send_err:
                            logger.error(f"[terminal] browser→api: binary input send failed: {send_err}")
                elif msg.type == web.WSMsgType.CLOSE:
                    logger.info("[terminal] browser→api: WS CLOSE received, breaking")
                    break
        except Exception as e:
            logger.error(f"[terminal] browser_to_api error: {e}", exc_info=True)

    async def api_to_browser():
        """Forward API Server WebSocket messages to browser."""
        logger.info(f"[terminal] api_to_browser: starting to listen for messages")
        try:
            async for msg in api_ws:
                logger.info(f"[terminal] api_to_browser: received msg type={msg.type}")
                if ws.closed:
                    logger.info("[terminal] api_to_browser: ws closed, breaking")
                    break
                if msg.type == aiohttp.WSMsgType.TEXT:
                    logger.info(f"[terminal] api→browser: type=TEXT data={repr(msg.data[:200])}")
                    try:
                        data = json.loads(msg.data)
                        msg_type = data.get("type")
                        if msg_type == "output":
                            # Base64-encoded output from node PTY
                            output_b64 = data.get("data", "")
                            try:
                                output = base64.b64decode(output_b64).decode('utf-8', errors='replace')
                                logger.info(f"[terminal] api→browser: output len={len(output)}")
                                if not ws.closed:
                                    await ws.send_str(output)
                                    logger.info(f"[terminal] api→browser: forwarded output ok")
                            except Exception as exc:
                                logger.warning(f"[terminal] api→browser: output decode error: {exc}")
                                pass
                        elif msg_type == "close":
                            if not ws.closed:
                                await ws.send_str('\r\n\x1b[90m[Connection closed]\x1b[0m\r\n')
                            break
                        elif msg_type == "error":
                            error = data.get("error", "Unknown error")
                            if not ws.closed:
                                await ws.send_str(f'\x1b[91m[Error: {error}]\x1b[0m\r\n')
                            break
                        elif msg_type == "pong":
                            pass
                        else:
                            logger.info(f"[terminal] api→browser: unhandled msg_type={msg_type}")
                    except json.JSONDecodeError:
                        # Not JSON — send raw
                        logger.info(f"[terminal] api→browser: raw text, forwarding")
                        if not ws.closed:
                            await ws.send_str(msg.data)
                elif msg.type == aiohttp.WSMsgType.BINARY:
                    logger.info(f"[terminal] api→browser: type=BINARY len={len(msg.data)}")
                    if not ws.closed:
                        await ws.send_bytes(msg.data)
                elif msg.type == aiohttp.WSMsgType.CLOSE:
                    logger.info(f"[terminal] api→browser: CLOSE received")
                    break
        except Exception as e:
            logger.error(f"[terminal] api_to_browser error: {e}", exc_info=True)

    # Either disconnect must finish the relay; gather alone leaves the other
    # reader waiting forever and keeps a stale terminal entry registered.
    relay_tasks = [asyncio.create_task(browser_to_api()), asyncio.create_task(api_to_browser())]
    try:
        await asyncio.wait(relay_tasks, return_when=asyncio.FIRST_COMPLETED)
    except Exception:
        pass
    finally:
        for task in relay_tasks:
            task.cancel()
        await asyncio.gather(*relay_tasks, return_exceptions=True)
        logger.info(f"[terminal] disconnecting from node {node_id}")
        if api_ws and not api_ws.closed:
            try:
                await api_ws.close()
            except Exception:
                pass
        if not ws.closed:
            try:
                await ws.close()
            except Exception:
                pass
    return ws


# ============================================================================
# Image Upload
# ============================================================================
async def upload_image(request):
    """Handle image upload and return URL."""
    content_type = request.headers.get('Content-Type', '')
    if not content_type.startswith('multipart/'):
        return web.json_response({"error": "No file uploaded"}, status=400)
    reader = await request.multipart()
    field = await reader.next()
    if not field:
        return web.json_response({"error": "No file uploaded"}, status=400)
    filename = field.filename
    if not filename:
        return web.json_response({"error": "No filename"}, status=400)
    ext = Path(filename).suffix.lower()
    if ext not in (".jpg", ".jpeg", ".png", ".gif", ".webp", ".bmp"):
        return web.json_response({"error": "Unsupported image format"}, status=400)
    
    MAX_FILE_SIZE = 10 * 1024 * 1024
    chunks = []
    total_size = 0
    while True:
        chunk = await field.read_chunk()
        if not chunk:
            break
        total_size += len(chunk)
        if total_size > MAX_FILE_SIZE:
            return web.json_response({"error": "File too large (max 10MB)"}, status=413)
        chunks.append(chunk)
    
    unique_name = f"{uuid.uuid4().hex}{ext}"
    upload_path = UPLOAD_DIR / unique_name
    with open(upload_path, "wb") as f:
        for chunk in chunks:
            f.write(chunk)
    
    return web.json_response({
        "url": f"/uploads/{unique_name}",
        "filename": filename
    })

# ============================================================================
# Index (no-cache)
# ============================================================================
async def index(request):
    """Serve index.html with no-cache headers and dynamic version injection."""
    index_path = Path(__file__).parent / "static" / "index.html"
    if not index_path.exists():
        return web.Response(status=404, text="index.html not found")
    content = index_path.read_text(encoding="utf-8")
    # Inject build metadata and replace version placeholder
    content = content.replace('{{VERSION}}', _get_build_version())
    meta_tag = '<meta name="build-time" content="' + _BUILD_TIME + '">'
    content = content.replace("</head>", meta_tag + "\n</head>")
    return web.Response(
        text=content,
        content_type="text/html",
        headers={
            "Cache-Control": "no-cache, no-store, must-revalidate",
            "Pragma": "no-cache",
            "Expires": "0"
        }
    )

# ============================================================================
# Streaming State API
# ============================================================================
async def handle_stream_state(request):
    """GET /api/sessions/{session_id}/stream-state -- check streaming status."""
    session_id = request.match_info.get("session_id", "")
    state = _get_streaming_state(session_id)
    
    # Get response duration from StreamManager if available
    response_duration_ms = 0
    try:
        from stream_manager import get_stream_manager
        manager = get_stream_manager()
        stream = manager._sessions.get(session_id)
        if stream:
            response_duration_ms = stream._last_response_duration_ms
    except Exception:
        pass
    
    if state is None:
        return web.json_response({
            "is_streaming": False,
            "partial_response": "",
            "tool_cards": [],
            "stream_items": [],
            "response_duration_ms": response_duration_ms,
        })
    # Get last SSE buffer offset for differential sync
    last_offset = _get_last_sse_offset(session_id)
    
    return web.json_response({
        "is_streaming": state.get("is_streaming", False),
        "partial_response": state.get("partial_response", ""),
        "tool_cards": state.get("tool_cards", []),
        "user_message": state.get("user_message", ""),
        "notice": state.get("notice", ""),
        "started_at": state.get("started_at"),
        "updated_at": state.get("updated_at"),
        "stream_items": state.get("stream_items", []),
        "last_offset": last_offset,
        "response_duration_ms": response_duration_ms,
    })


async def handle_streaming_sessions(request):
    """GET /api/streaming-sessions -- list all currently streaming session IDs."""
    streaming = _get_all_streaming_sessions()
    return web.json_response({"streaming_sessions": streaming, "count": len(streaming)})


async def handle_update_stream_state(request):
    """POST /api/sessions/{session_id}/stream-state -- update streaming state from client."""
    session_id = request.match_info.get("session_id", "")
    try:
        body = await request.json() if request.can_read_body else {}
    except Exception:
        body = {}
    is_streaming = body.get("is_streaming", True)
    run_id = body.get("run_id")
    partial_response = body.get("partial_response")
    if is_streaming:
        if _get_streaming_state(session_id) is None or partial_response is not None:
            _set_streaming_state(session_id, run_id=run_id, partial_response=partial_response, is_streaming=True)
    else:
        _clear_streaming_state(session_id)
    return web.json_response({"ok": True, "session_id": session_id, "is_streaming": is_streaming})


# ============================================================================
# Health Check (with API Server connectivity)
# ============================================================================
async def health(request):
    """Health check endpoint -- also verifies API Server connectivity."""
    api_ok = False
    try:
        session = request.app['client_session']
        async with session.get(
            f"{HERMES_API_URL}/health",
            headers={"Authorization": f"Bearer {_api_key}"},
            timeout=aiohttp.ClientTimeout(total=5)
        ) as resp:
            api_ok = resp.status == 200
    except Exception as e:
        logger.debug(f"API health check failed: {e}")

    return web.json_response({
        "status": "ok",
        "build_time": _BUILD_TIME,
        "api_url": HERMES_API_URL,
        "api_reachable": api_ok
    })

async def handle_host(request):
    """GET /api/webui/host -- load, memory and disk of the machine running this server."""
    memory = dict(line.split(":", 1) for line in Path("/proc/meminfo").read_text().splitlines())
    disk = shutil.disk_usage("/")
    return web.json_response({
        "cpus": os.cpu_count(),
        "load": os.getloadavg()[0],
        "memory": {name: int(memory[key].split()[0]) * 1024
                   for name, key in (("total", "MemTotal"), ("available", "MemAvailable"))},
        "disk": {"total": disk.total, "free": disk.free},
    })


# ============================================================================
# App Setup
# ============================================================================
# (moved after static_handler definition)

# Static file content-type mapping
_STATIC_CONTENT_TYPES = {
    '.js': 'application/javascript',
    '.mjs': 'application/javascript',
    '.css': 'text/css',
    '.html': 'text/html',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
}

def _get_static_content_type(path: Path) -> str:
    return _STATIC_CONTENT_TYPES.get(path.suffix, 'application/octet-stream')

# Static files — use custom handler with no-cache headers instead of add_static
# to prevent caching issues during development
async def static_handler(request):
    """Serve static files with no-cache headers for development."""
    filename = request.match_info.get('filename', '')
    # Security: prevent directory traversal
    filename = filename.lstrip('/')
    if '..' in filename or filename.startswith('.'):
        raise web.HTTPForbidden()
    
    path = Path(__file__).parent / "static" / filename
    # Ensure the resolved path is still under static/
    static_root = (Path(__file__).parent / "static").resolve()
    try:
        resolved = path.resolve()
        if not str(resolved).startswith(str(static_root)):
            raise web.HTTPForbidden()
    except (OSError, ValueError):
        raise web.HTTPNotFound()
    
    if not path.exists() or not path.is_file():
        raise web.HTTPNotFound()
    
    headers = {
        'Cache-Control': 'no-cache, no-store, must-revalidate',
        'Pragma': 'no-cache',
        'Expires': '0',
        'Content-Type': _get_static_content_type(path),
    }
    try:
        return web.FileResponse(path, headers=headers)
    except (OSError, PermissionError) as e:
        logger.warning("Failed to serve static file %s: %s", path, e)
        raise web.HTTPInternalServerError(text="Failed to read file")

# WebSocket streaming endpoint (WebSocket + SSE bridge)
async def websocket_stream(request):
    """WebSocket endpoint for browser streaming with SSE backend."""
    session_id = request.match_info["session_id"]
    manager = get_stream_manager(HERMES_API_URL, _api_key, _stream_manager_callbacks)
    return await manager.handle_browser_ws(request, session_id)

async def _stream_manager_cleanup(app):
    """Cleanup handler: close STREAM_MANAGER on app shutdown."""
    yield
    if STREAM_MANAGER is not None:
        await STREAM_MANAGER.close()

async def _follow_wakes(app):
    """Show turns the API server starts itself, in open chats and the sidebar, like any other run."""
    manager = get_stream_manager(HERMES_API_URL, _api_key, _stream_manager_callbacks)

    async def follow():
        while True:
            try:
                await manager.follow_wakes()
            except (aiohttp.ClientError, asyncio.TimeoutError):
                pass  # the API server restarts: keep looking
            except Exception:
                logger.exception("Could not follow a turn started by the API server")
            await asyncio.sleep(1)

    task = asyncio.create_task(follow())
    yield
    task.cancel()
    await asyncio.gather(task, return_exceptions=True)

def create_app():
    """Application factory for testing and runtime."""
    application = web.Application(middlewares=[cors_middleware], client_max_size=50 * 1024 * 1024)
    application.cleanup_ctx.append(_client_session_ctx)
    application.cleanup_ctx.append(_stream_manager_cleanup)
    application.cleanup_ctx.append(_follow_wakes)
    application.router.add_get("/", index)
    application.router.add_get("/health", health)
    application.router.add_post("/upload", upload_image)
    application.router.add_static("/uploads", UPLOAD_DIR)
    application.router.add_get("/static/{filename:.*}", static_handler)
    application.router.add_get("/api/sessions/{session_id}/stream-state", handle_stream_state)
    application.router.add_post("/api/sessions/{session_id}/stream-state", handle_update_stream_state)
    application.router.add_get("/api/streaming-sessions", handle_streaming_sessions)
    application.router.add_get("/api/webui/host", handle_host)
    organizer.add_routes(application.router)
    application.router.add_get("/v1/nodes", proxy)
    application.router.add_get("/api/{path:.*}", proxy)
    application.router.add_post("/api/{path:.*}", proxy)
    application.router.add_put("/api/{path:.*}", proxy)
    application.router.add_patch("/api/{path:.*}", proxy)
    application.router.add_delete("/api/{path:.*}", proxy)
    application.router.add_get("/ws/sync/{session_id}", websocket_session_sync)
    application.router.add_get("/ws/sessions", websocket_sessions_status)
    application.router.add_get("/ws/stream/{session_id}", websocket_stream)
    application.router.add_get("/ws", websocket_proxy)
    application.router.add_get("/ws/terminal/{session_id}", terminal_websocket)
    return application

def _cleanup_old_buffers():
    """Remove expired in-memory caches and stale buffer files."""
    now = time.time()
    # Clean in-memory caches
    expired_sessions = []
    for sid, state in list(_streaming_states.items()):
        if _state_expired(state, now):
            expired_sessions.append(sid)
    for sid in expired_sessions:
        _streaming_states.pop(sid, None)
        _sse_event_buffers.pop(sid, None)
    # Clean stale files on disk
    try:
        for path in _BUFFER_DIR.glob("*.state"):
            try:
                mtime = path.stat().st_mtime
                if path.stem not in _streaming_states and now - mtime > _STREAM_STATE_TTL:
                    path.unlink()
                    events_path = path.with_suffix(".events")
                    if events_path.exists():
                        events_path.unlink()
            except Exception:
                continue
    except Exception:
        pass
    if expired_sessions:
        logger.debug("Cleaned up %d expired session buffers", len(expired_sessions))


app = create_app()

if __name__ == "__main__":
    # Clear streaming state files on startup — stale states from previous run should not persist.
    # Keep .events files for differential sync across restarts.
    logger.info("Clearing stale streaming state files on startup...")
    _streaming_states.clear()
    _sse_event_buffers.clear()
    try:
        now = time.time()
        for path in _BUFFER_DIR.glob("*.state"):
            try:
                mtime = path.stat().st_mtime
                if now - mtime > _STREAM_STATE_TTL:
                    path.unlink()
            except Exception:
                pass
        logger.info("Cleared stale streaming state files")
    except Exception:
        pass

    # Start StreamManager cleanup
    manager = get_stream_manager(HERMES_API_URL, _api_key, _stream_manager_callbacks)
    loop = asyncio.new_event_loop()
    asyncio.set_event_loop(loop)
    loop.run_until_complete(manager.start_cleanup())
    # Start periodic buffer cleanup
    def _periodic_cleanup():
        _cleanup_old_buffers()
        loop.call_later(60, _periodic_cleanup)
    loop.call_later(60, _periodic_cleanup)
    # Open browser sockets never end by themselves; browsers reconnect after the restart.
    web.run_app(app, host="0.0.0.0", port=PORT, access_log=None, shutdown_timeout=2)
