"""
StreamManager — WebSocket + SSE bridge for WebUI Lite.

Architecture:
    Browser ↔ WebSocket (/ws/stream/{session_id}) ↔ StreamManager
                                                  ↕
                                        API Server (SSE /chat/stream)

Responsibilities:
  - One SSE connection per session to API Server
  - Multiple browser WebSocket connections per session (multiplexing)
  - Event buffer: in-memory cache (100 recent) + unlimited file-backed persist
  - Diff sync via ``since`` parameter (event offset)
  - Browser disconnect does NOT tear down the upstream SSE
  - SSE completion / error notifies all connected browsers
"""

import asyncio
import fcntl
import json
import logging
import os
import time
import uuid
from collections import deque
from pathlib import Path
from typing import Any, Dict, List, Optional, Set

import aiohttp
from aiohttp import web

logger = logging.getLogger(__name__)

_MAX_BUFFER_EVENTS = 100  # In-memory cache: only recent events for fast path
_BUFFER_TTL_SECONDS = 600  # 10 minutes
_SSE_TIMEOUT = aiohttp.ClientTimeout(total=None, sock_read=300)

# File-based persistent buffer (shared with server.py)
_BUFFER_DIR = Path(os.environ.get("WEBUI_BUFFER_DIR", Path.home() / ".hermes" / "webui-buffer"))
_BUFFER_DIR.mkdir(parents=True, exist_ok=True)


class _BufferedEvent:
    """Single event with monotonic offset for diff sync."""

    __slots__ = ("offset", "timestamp", "event", "data")

    def __init__(self, offset: int, event: str, data: Dict[str, Any]) -> None:
        self.offset = offset
        self.timestamp = time.monotonic()
        self.event = event
        self.data = data

    def to_json(self) -> str:
        return json.dumps({"event": self.event, "data": self.data, "offset": self.offset}, ensure_ascii=False)


class SessionStream:
    """
    Per-session state: one upstream SSE connection + N downstream WebSockets.
    """

    def __init__(self, session_id: str, api_url: str, api_key: str, event_callbacks=None) -> None:
        self.session_id = session_id
        self._api_url = api_url
        self._api_key = api_key
        self._event_callbacks = event_callbacks or {}
        self._lock = asyncio.Lock()
        self._lifecycle_lock = asyncio.Lock()

        # --- Upstream SSE ---
        self._sse_task: Optional[asyncio.Task] = None
        self._sse_session: Optional[aiohttp.ClientSession] = None
        self._sse_response: Optional[aiohttp.ClientResponse] = None
        self._sse_active = False
        self._undelivered = False  # the API has not been reached with the message yet
        self._run_id = None
        self._request_id = None
        self._upstream_cursor = 0
        self._stream_started_at: Optional[float] = None
        self._stream_ended_at: Optional[float] = None
        self._last_response_duration_ms: int = 0

        # --- Downstream WebSockets ---
        self._browsers: Set[web.WebSocketResponse] = set()
        self._current_browser: Optional[web.WebSocketResponse] = None

        # --- Event buffer ---
        self._buffer: deque[_BufferedEvent] = deque(maxlen=_MAX_BUFFER_EVENTS)
        self._events_file = _BUFFER_DIR / f"{session_id}.events"
        # Initialize next_offset from existing file so new events continue the sequence
        self._next_offset = self._count_events_in_file()
        self._last_activity = time.monotonic()

    def _count_events_in_file(self) -> int:
        """Count lines in persistent events file (fast)."""
        if not self._events_file.exists():
            return 0
        try:
            with open(self._events_file, "r", encoding="utf-8") as f:
                return sum(1 for _ in f)
        except Exception:
            return 0

    # ------------------------------------------------------------------
    # Buffer
    # ------------------------------------------------------------------

    def _append_event(self, event: str, data: Dict[str, Any]) -> _BufferedEvent:
        bev = _BufferedEvent(self._next_offset, event, data)
        self._next_offset += 1
        self._buffer.append(bev)
        self._last_activity = time.monotonic()
        # TTL eviction: remove all events older than cutoff (deque preserves order)
        cutoff = time.monotonic() - _BUFFER_TTL_SECONDS
        while self._buffer and self._buffer[0].timestamp < cutoff:
            self._buffer.popleft()
        # Persist to file for large replay support
        self._persist_event(bev)
        return bev

    def _persist_event(self, bev: _BufferedEvent) -> None:
        """Append event to persistent file (JSON Lines)."""
        try:
            event_json = json.dumps({
                "name": bev.event,
                "data": bev.data,
                "timestamp": time.time(),
            }, ensure_ascii=False)
            with open(self._events_file, "a", encoding="utf-8") as f:
                fcntl.flock(f.fileno(), fcntl.LOCK_EX)
                try:
                    f.write(event_json + "\n")
                finally:
                    fcntl.flock(f.fileno(), fcntl.LOCK_UN)
        except Exception as exc:
            logger.warning("[SessionStream:%s] Failed to persist event: %s", self.session_id, exc)

    def get_events_since(self, since: int) -> List[_BufferedEvent]:
        """Return buffered events with offset >= since (memory + file fallback)."""
        # Check if requested range is entirely in memory
        if self._buffer and since >= self._buffer[0].offset:
            return [ev for ev in self._buffer if ev.offset >= since]
        # Need older events — read from persistent file
        return self._read_events_from_file(since)

    def _read_events_from_file(self, since: int) -> List[_BufferedEvent]:
        """Read events from persistent file starting at given offset."""
        events = []
        if not self._events_file.exists():
            return events
        try:
            with open(self._events_file, "r", encoding="utf-8") as f:
                fcntl.flock(f.fileno(), fcntl.LOCK_SH)
                try:
                    for i, line in enumerate(f):
                        if i < since:
                            continue
                        line = line.strip()
                        if not line:
                            continue
                        try:
                            ev = json.loads(line)
                            bev = _BufferedEvent(i, ev.get("name", ""), ev.get("data", {}))
                            events.append(bev)
                        except json.JSONDecodeError:
                            continue
                finally:
                    fcntl.flock(f.fileno(), fcntl.LOCK_UN)
        except Exception as exc:
            logger.warning("[SessionStream:%s] Failed to read events file: %s", self.session_id, exc)
        return events

    def get_last_offset(self) -> int:
        return self._next_offset

    # ------------------------------------------------------------------
    # Browser WebSocket management
    # ------------------------------------------------------------------

    async def add_browser(self, ws: web.WebSocketResponse, since: Optional[int] = None) -> None:
        # Replay and live delivery share one lock, so a live event cannot jump
        # ahead of the opening backlog. Events appended during replay wait here.
        async with self._lock:
            if since is not None:
                for ev in self.get_events_since(since):
                    await ws.send_str(ev.to_json())
            self._browsers.add(ws)
            # The newest connection owns user actions for this session. This
            # prevents a delayed interrupt from a replaced WebSocket stopping
            # a chat started by its successor.
            self._current_browser = ws
        logger.debug("[SessionStream:%s] Browser added (total=%d)", self.session_id, len(self._browsers))

    async def remove_browser(self, ws: web.WebSocketResponse) -> None:
        async with self._lock:
            self._browsers.discard(ws)
            if self._current_browser is ws:
                self._current_browser = None
        logger.debug("[SessionStream:%s] Browser removed (total=%d)", self.session_id, len(self._browsers))

    def is_current_browser(self, ws: web.WebSocketResponse) -> bool:
        return self._current_browser is ws

    async def broadcast(self, payload: str) -> None:
        """Serialize live delivery with a new browser's opening replay."""
        async with self._lock:
            for ws in list(self._browsers):
                try:
                    await ws.send_str(payload)
                except (ConnectionResetError, BrokenPipeError, OSError):
                    self._browsers.discard(ws)

    async def broadcast_event(self, event: str, data: Dict[str, Any]) -> None:
        bev = self._append_event(event, data)
        await self.broadcast(bev.to_json())

    # ------------------------------------------------------------------
    # Upstream SSE lifecycle
    # ------------------------------------------------------------------

    async def start_sse(self, client_session: aiohttp.ClientSession, message: Optional[str] = None, attachments: Optional[List[Dict]] = None, system_message: Optional[str] = None) -> None:
        """Start upstream SSE connection to API Server."""
        if self._sse_active:
            return
        # Ensure previous task is fully cleaned up before starting new one
        if self._sse_task and not self._sse_task.done():
            self._sse_task.cancel()
            try:
                await self._sse_task
            except asyncio.CancelledError:
                pass
        self._sse_active = True
        self._stream_started_at = time.monotonic()
        self._stream_ended_at = None
        self._sse_session = client_session
        self._sse_task = asyncio.create_task(self._sse_loop(message, attachments, system_message))

    async def stop_sse(self, stop_run: bool = False) -> None:
        """Detach the bridge; only explicit user actions stop the API run."""
        if stop_run:
            try:
                async with self._sse_session.post(
                    f"{self._api_url}/api/sessions/{self.session_id}/run/stop",
                    headers={"Authorization": f"Bearer {self._api_key}"},
                    params={"run_id": self._run_id} if self._run_id else {"request_id": self._request_id} if self._request_id else {},
                    timeout=aiohttp.ClientTimeout(total=10),
                ) as resp:
                    resp.raise_for_status()
            except aiohttp.ClientConnectorError:
                if not self._undelivered:
                    raise
        if not self._sse_active and (self._sse_task is None or self._sse_task.done()):
            return
        import traceback
        caller = ''.join(traceback.format_stack()[-3:-1])
        logger.info("[SessionStream:%s] stop_sse called from:\n%s", self.session_id, caller)
        self._sse_active = False
        if self._sse_response:
            try:
                self._sse_response.close()
            except Exception:
                pass
            self._sse_response = None
        if self._sse_task and not self._sse_task.done():
            self._sse_task.cancel()
            try:
                await asyncio.wait_for(self._sse_task, timeout=5.0)
            except asyncio.CancelledError:
                pass
            except asyncio.TimeoutError:
                logger.warning("[SessionStream:%s] SSE task cancel timed out, forcing cleanup", self.session_id)
        self._sse_task = None
        # Record response duration if stream was running
        self._stream_ended_at = time.monotonic()
        if self._stream_started_at:
            self._last_response_duration_ms = int((self._stream_ended_at - self._stream_started_at) * 1000)
        else:
            self._last_response_duration_ms = 0
        # Notify server-side state management that stream ended
        callbacks = getattr(self, '_event_callbacks', None) or {}
        if stop_run and 'on_stream_end' in callbacks:
            try:
                callbacks['on_stream_end'](self.session_id)
            except Exception:
                pass

    def _clear_buffer(self) -> None:
        """Clear in-memory buffer and persistent file. Called when stream ends cleanly."""
        self._buffer.clear()
        self._next_offset = 0
        try:
            if self._events_file.exists():
                self._events_file.unlink()
        except Exception as exc:
            logger.warning("[SessionStream:%s] Failed to clear events file: %s", self.session_id, exc)

    async def _sse_loop(self, message: Optional[str] = None, attachments: Optional[List[Dict]] = None, system_message: Optional[str] = None) -> None:
        """POST to /chat/stream and read SSE response."""
        url = f"{self._api_url}/api/sessions/{self.session_id}/chat/stream"
        headers = {
            "Authorization": f"Bearer {self._api_key}",
            "Content-Type": "application/json",
        }
        payload: Dict[str, Any] = {}
        if message:
            payload["message"] = message
        if attachments:
            payload["attachments"] = attachments
        if system_message:
            payload["system_message"] = system_message

        # A reconnect subscribes only: never replay input after an uncertain POST.
        self._undelivered = bool(payload)
        if self._undelivered:
            self._run_id, self._upstream_cursor = None, 0
            self._request_id = uuid.uuid4().hex
            payload.update(background=True, request_id=self._request_id)
        else:
            for ev in reversed(self.get_events_since(0)):
                if ev.data.get("run_id") and ev.data.get("upstream_event_id"):
                    self._run_id = ev.data["run_id"]
                    self._upstream_cursor = ev.data["upstream_event_id"]
                    break
        run_url = f"{self._api_url}/api/sessions/{self.session_id}/run"
        try:
            while self._sse_active:
                try:
                    if self._undelivered:
                        request = self._sse_session.post(url, headers=headers, json=payload, timeout=_SSE_TIMEOUT)
                    else:
                        selector = ({"run_id": self._run_id} if self._run_id else
                                    {"request_id": self._request_id} if self._request_id else {})
                        async with self._sse_session.get(run_url, headers=headers, params=selector,
                                                        timeout=aiohttp.ClientTimeout(total=10)) as status:
                            status.raise_for_status()
                            run = await status.json()
                        if self._run_id and run["run_id"] != self._run_id:
                            raise ValueError("Detached run changed; reload session history")
                        self._run_id = run["run_id"]
                        if run["status"] in ("completed", "failed", "cancelled", "stopped") and self._upstream_cursor >= run["last_event_id"]:
                            break  # The terminal frame is already in the local replay buffer.
                        request = self._sse_session.get(run_url + "/events", headers=headers,
                            params={"run_id": self._run_id, "after": self._upstream_cursor}, timeout=_SSE_TIMEOUT)
                    async with request as resp:
                        self._undelivered = False
                        self._sse_response = resp
                        if resp.status == 409:
                            gap = await resp.json()
                            gap = gap.get("detail", gap)
                            if not isinstance(gap, dict) or gap.get("error") != "replay_expired":
                                raise ValueError("Run replay conflict; reload session history")
                            self._upstream_cursor = int(gap["earliest_event_id"]) - 1
                            await self.broadcast_event("run.replay_gap", {"error": "Stream replay expired; transcript may be incomplete. History will refresh after this run."})
                            continue
                        resp.raise_for_status()
                        # Dispatch complete frames only; a partial tail is replayed by ID.
                        lines = []
                        async for raw in resp.content:
                            if not self._sse_active:
                                break
                            line = raw.decode("utf-8", errors="replace").rstrip("\r\n")
                            if line:
                                lines.append(line)
                            elif lines:
                                await self._parse_and_broadcast("\n".join(lines))
                                lines = []
                                if not self._sse_active:
                                    break
                except (aiohttp.ClientConnectionError, aiohttp.ClientPayloadError, asyncio.TimeoutError) as exc:
                    # A refused connection carried nothing, so the message goes out once the API is back.
                    # After any other loss it may have arrived: never POST it twice.
                    if not isinstance(exc, aiohttp.ClientConnectorError):
                        self._undelivered = False
                    logger.warning("[SessionStream:%s] Detached upstream lost: %s", self.session_id, exc)
                if self._sse_active:
                    await asyncio.sleep(0.5)
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            await self.broadcast_event("run.error", {"session_id": self.session_id, "error": str(exc)})
        finally:
            self._sse_active = False
            self._sse_response = None
            # Record response duration
            self._stream_ended_at = time.monotonic()
            if self._stream_started_at:
                self._last_response_duration_ms = int((self._stream_ended_at - self._stream_started_at) * 1000)
            else:
                self._last_response_duration_ms = 0
            # Notify server-side state management that stream ended
            callbacks = getattr(self, '_event_callbacks', None) or {}
            if 'on_stream_end' in callbacks and not asyncio.current_task().cancelling():
                try:
                    callbacks['on_stream_end'](self.session_id)
                except Exception:
                    pass

    async def _parse_and_broadcast(self, event_text: str) -> None:
        """Parse SSE event text and broadcast to browsers."""
        event_text = event_text.replace("\r\n", "\n")
        event_name = None
        upstream_id = None
        data_lines = []
        for line in event_text.split("\n"):
            if line.startswith("event:"):
                event_name = line[6:].strip()
            elif line.startswith("id:"):
                upstream_id = int(line[3:].strip())
            elif line.startswith("data:"):
                # SSE spec: preserve everything after "data:" (first space is part of value)
                data_lines.append(line[5:])

        if not event_name:
            return

        # Join data lines with newline per SSE spec
        event_data = "\n".join(data_lines)

        try:
            data = json.loads(event_data) if event_data else {}
        except json.JSONDecodeError:
            data = {"raw": event_data}

        if upstream_id is not None and self._run_id and data.get("run_id") != self._run_id:
            raise ValueError("Unexpected run in replay; reload session history")
        if event_name == "error" and data.get("error") == "replay_expired":
            self._upstream_cursor = int(data["earliest_event_id"]) - 1
            await self.broadcast_event("run.replay_gap", {"error": "Stream replay expired; transcript may be incomplete. History will refresh after this run."})
            return
        if upstream_id is not None:
            self._run_id = data["run_id"]
            if upstream_id <= self._upstream_cursor:
                return
            self._upstream_cursor = upstream_id
            data["upstream_event_id"] = upstream_id  # Separate from browser offsets.

        # Add elapsed time for streaming duration tracking
        if self._stream_started_at:
            data['elapsed_ms'] = int((time.monotonic() - self._stream_started_at) * 1000)

        # Update the snapshot before yielding to socket IO. A snapshot cursor
        # must never include an event whose contents are not in the snapshot yet.
        callbacks = self._event_callbacks
        if event_name not in ('run.completed', 'run.failed', 'run.cancelled', 'run.error', 'done'):
            if callbacks and 'on_sse_event' in callbacks:
                callbacks['on_sse_event'](self.session_id, event_name, event_data)
        await self.broadcast_event(event_name, data)

        # If stream ended, mark SSE as inactive to stop reading
        if event_name in ('run.completed', 'run.failed', 'run.cancelled', 'run.error', 'done'):
            logger.debug("[SessionStream:%s] Stream ended via %s", self.session_id, event_name)
            self._sse_active = False
            # Record response duration
            self._stream_ended_at = time.monotonic()
            if self._stream_started_at:
                self._last_response_duration_ms = int((self._stream_ended_at - self._stream_started_at) * 1000)
            else:
                self._last_response_duration_ms = 0
            # Keep the terminal frame for viewers reconnecting after completion.
            # A fresh chat clears the previous run's buffer before starting.
            # Notify server-side state management for cross-device sync
            callbacks = getattr(self, '_event_callbacks', None) or {}
            if callbacks and 'on_stream_end' in callbacks:
                try:
                    callbacks['on_stream_end'](self.session_id)
                except Exception:
                    pass
            return  # Stop processing after stream end events

        # Snapshot updates happen before broadcast above, without an IO gap.

    # ------------------------------------------------------------------
    # Chat initiation
    # ------------------------------------------------------------------

    async def send_chat(self, client_session: aiohttp.ClientSession, message: str, attachments: Optional[List[Dict]] = None, system_message: Optional[str] = None) -> bool:
        """Send chat message to API Server to trigger SSE stream."""
        url = f"{self._api_url}/api/sessions/{self.session_id}/chat"
        headers = {
            "Authorization": f"Bearer {self._api_key}",
            "Content-Type": "application/json",
        }
        payload: Dict[str, Any] = {"message": message}
        if attachments:
            payload["attachments"] = attachments
        if system_message:
            payload["system_message"] = system_message

        try:
            async with client_session.post(url, headers=headers, json=payload, timeout=aiohttp.ClientTimeout(total=30)) as resp:
                if resp.status not in (200, 202):
                    logger.error("[SessionStream:%s] Chat POST failed: %d", self.session_id, resp.status)
                    await self.broadcast_event("run.error", {
                        "session_id": self.session_id,
                        "error": f"Chat request failed: {resp.status}",
                    })
                    return False
                return True
        except Exception as exc:
            logger.error("[SessionStream:%s] Chat POST error: %s", self.session_id, exc)
            await self.broadcast_event("run.error", {
                "session_id": self.session_id,
                "error": str(exc),
            })
            return False

    # ------------------------------------------------------------------
    # Lifecycle
    # ------------------------------------------------------------------

    @property
    def is_idle(self) -> bool:
        """True if no browsers, no active SSE, and no recent activity."""
        no_browsers = len(self._browsers) == 0
        no_sse = not self._sse_active
        stale = (time.monotonic() - self._last_activity) > _BUFFER_TTL_SECONDS
        return no_browsers and no_sse and stale

    @property
    def browser_count(self) -> int:
        return len(self._browsers)

    @property
    def is_sse_active(self) -> bool:
        return self._sse_active


class StreamManager:
    """
    Global manager: session_id → SessionStream.
    """

    def __init__(self, api_url: str, api_key: str, event_callbacks=None) -> None:
        self._api_url = api_url
        self._api_key = api_key
        self._sessions: Dict[str, SessionStream] = {}
        self._lock = asyncio.Lock()
        self._cleanup_task: Optional[asyncio.Task] = None
        self._client_session: Optional[aiohttp.ClientSession] = None
        self._event_callbacks = event_callbacks or {}
        self._followed_runs: set = set()

    async def follow_wakes(self) -> None:
        """Attach to turns the API server started itself (a background process ended).

        The request stays open until there is one this bridge does not follow yet."""
        client = await self._get_client_session()
        async with client.get(f"{self._api_url}/api/session-wakes",
                              headers={"Authorization": f"Bearer {self._api_key}"},
                              params={"known": ",".join(self._followed_runs)},
                              timeout=aiohttp.ClientTimeout(total=60)) as resp:
            if resp.status == 404:  # an API server without this feature
                await asyncio.sleep(60)
                return
            resp.raise_for_status()
            runs = (await resp.json())["runs"]
        for run in runs:
            if run["run_id"] in self._followed_runs:
                continue
            stream = await self.get_or_create(run["session_id"])
            async with stream._lifecycle_lock:
                if stream.is_sse_active:
                    continue  # the previous turn's last frames: look again next time
                await stream.stop_sse()
                stream._clear_buffer()
                stream._run_id, stream._request_id, stream._upstream_cursor = run["run_id"], None, 0
                if 'on_wake_start' in self._event_callbacks:
                    self._event_callbacks['on_wake_start'](run["session_id"], run["notice"])
                await stream.start_sse(client)
                self._followed_runs.add(run["run_id"])
        self._followed_runs &= {run["run_id"] for run in runs}

    async def _get_client_session(self) -> aiohttp.ClientSession:
        if self._client_session is None or self._client_session.closed:
            connector = aiohttp.TCPConnector(limit=100, limit_per_host=20)
            self._client_session = aiohttp.ClientSession(connector=connector)
        return self._client_session

    async def get_or_create(self, session_id: str) -> SessionStream:
        async with self._lock:
            if session_id not in self._sessions:
                stream = SessionStream(session_id, self._api_url, self._api_key, self._event_callbacks)
                self._sessions[session_id] = stream
            return self._sessions[session_id]

    async def remove_session(self, session_id: str) -> None:
        async with self._lock:
            stream = self._sessions.pop(session_id, None)
            if stream:
                browsers = list(stream._browsers)
            else:
                browsers = []
        if stream:
            await stream.stop_sse()
            for ws in browsers:
                try:
                    await ws.close()
                except Exception:
                    pass

    # ------------------------------------------------------------------
    # Browser WebSocket entry
    # ------------------------------------------------------------------

    async def handle_browser_ws(self, request: web.Request, session_id: str) -> web.WebSocketResponse:
        """
        Handle a browser WebSocket connection for a session.

        Protocol:
          - Client connects to /ws/stream/{session_id}?since={offset}
          - Server replays buffered events from offset, then streams live
          - Client sends JSON: {"type":"chat","message":"...","attachments":[]}
          - Server starts upstream SSE and proxies events via WebSocket
          - Server periodically pushes: session info, health, available-models
        """
        ws = web.WebSocketResponse()
        await ws.prepare(request)

        stream = await self.get_or_create(session_id)
        since_str = request.query.get("since")
        try:
            since = max(0, int(since_str)) if since_str is not None else None
        except ValueError:
            since = 0
        await stream.add_browser(ws, since=since)

        client_session = await self._get_client_session()
        stream._sse_session = client_session
        if since is not None:
            async with stream._lifecycle_lock:
                if not stream.is_sse_active:
                    await stream.start_sse(client_session)

        # Background task: periodically push session info, health, models
        _push_task = None

        async def _periodic_push():
            """Push session info, health, and available-models every 10 seconds."""
            import aiohttp
            while not ws.closed:
                try:
                    await asyncio.sleep(10)
                    if ws.closed:
                        break

                    # Push health
                    try:
                        async with client_session.get(
                            f"{self._api_url}/health",
                            headers={"Authorization": f"Bearer {self._api_key}"},
                            timeout=aiohttp.ClientTimeout(total=5)
                        ) as resp:
                            if resp.status == 200:
                                health_data = await resp.json()
                                await ws.send_str(json.dumps({
                                    "event": "health.push",
                                    "data": health_data,
                                }, ensure_ascii=False))
                    except Exception:
                        pass

                    # Push session info
                    try:
                        async with client_session.get(
                            f"{self._api_url}/api/sessions/{session_id}",
                            headers={"Authorization": f"Bearer {self._api_key}"},
                            timeout=aiohttp.ClientTimeout(total=5)
                        ) as resp:
                            if resp.status == 200:
                                session_data = await resp.json()
                                await ws.send_str(json.dumps({
                                    "event": "session.push",
                                    "data": session_data,
                                }, ensure_ascii=False))
                    except Exception:
                        pass

                except asyncio.CancelledError:
                    break
                except Exception:
                    pass

        _push_task = asyncio.create_task(_periodic_push())

        try:
            async for msg in ws:
                if msg.type != web.WSMsgType.TEXT:
                    continue

                try:
                    data = json.loads(msg.data)
                except json.JSONDecodeError:
                    continue

                msg_type = data.get("type")

                if msg_type == "chat":
                    message = data.get("message", "")
                    attachments = data.get("attachments")
                    system_message = data.get("system_message")

                    async with stream._lifecycle_lock:
                        if stream.is_sse_active:
                            await ws.send_str(json.dumps({
                                "event": "run.busy",
                                "data": {"session_id": session_id, "error": "Stream already active"},
                            }, ensure_ascii=False))
                            continue

                        # Ensure previous SSE is fully stopped before starting new one
                        await stream.stop_sse()

                        # Clear buffer for fresh stream start (prevents stale event replay)
                        stream._clear_buffer()

                        # Notify server-side state management
                        callbacks = getattr(self, '_event_callbacks', None)
                        if callbacks and 'on_stream_start' in callbacks:
                            try:
                                callbacks['on_stream_start'](session_id, message)
                            except Exception:
                                pass

                        # Start SSE with message
                        await stream.start_sse(client_session, message, attachments, system_message)

                elif msg_type == "ping":
                    await ws.send_str(json.dumps({
                        "event": "pong",
                        "data": {"timestamp": time.time()},
                    }, ensure_ascii=False))

                elif msg_type == "interrupt":
                    async with stream._lifecycle_lock:
                        interrupted = stream.is_current_browser(ws)
                        if interrupted:
                            await stream.stop_sse(stop_run=True)
                            # Clear buffer on interrupt to prevent stale replay on next message
                            stream._clear_buffer()
                    await ws.send_str(json.dumps({
                        "event": "run.interrupt_ack",
                        "data": {"session_id": session_id, "interrupted": interrupted},
                    }, ensure_ascii=False))

                elif msg_type == "get_models":
                    # Client requests available models
                    import aiohttp
                    try:
                        async with client_session.get(
                            f"{self._api_url}/api/available-models",
                            headers={"Authorization": f"Bearer {self._api_key}"},
                            timeout=aiohttp.ClientTimeout(total=10)
                        ) as resp:
                            if resp.status == 200:
                                models_data = await resp.json()
                                await ws.send_str(json.dumps({
                                    "event": "models.push",
                                    "data": models_data,
                                }, ensure_ascii=False))
                    except Exception:
                        pass

                elif msg_type == "get_config":
                    # Client requests config
                    import aiohttp
                    try:
                        async with client_session.get(
                            f"{self._api_url}/api/config",
                            headers={"Authorization": f"Bearer {self._api_key}"},
                            timeout=aiohttp.ClientTimeout(total=10)
                        ) as resp:
                            if resp.status == 200:
                                config_data = await resp.json()
                                await ws.send_str(json.dumps({
                                    "event": "config.push",
                                    "data": config_data,
                                }, ensure_ascii=False))
                    except Exception:
                        pass

        except Exception as exc:
            logger.warning("[StreamManager:%s] WebSocket error: %s", session_id, exc)
        finally:
            if _push_task and not _push_task.done():
                _push_task.cancel()
                try:
                    await _push_task
                except asyncio.CancelledError:
                    pass
            await stream.remove_browser(ws)
            if not ws.closed:
                await ws.close()

            if stream.browser_count == 0:
                logger.info("[StreamManager:%s] Last browser disconnected; SSE continues if active", session_id)

        return ws

    # ------------------------------------------------------------------
    # Cleanup
    # ------------------------------------------------------------------

    async def start_cleanup(self) -> None:
        """Start periodic cleanup of idle sessions."""
        if self._cleanup_task is not None:
            return
        self._cleanup_task = asyncio.create_task(self._cleanup_loop())

    async def stop_cleanup(self) -> None:
        if self._cleanup_task and not self._cleanup_task.done():
            self._cleanup_task.cancel()
            try:
                await self._cleanup_task
            except asyncio.CancelledError:
                pass
        self._cleanup_task = None

    async def _cleanup_loop(self) -> None:
        while True:
            await asyncio.sleep(60)
            dead_sessions: List[str] = []
            async with self._lock:
                for sid, stream in list(self._sessions.items()):
                    if stream.is_idle:
                        dead_sessions.append(sid)
                for sid in dead_sessions:
                    del self._sessions[sid]
            for sid in dead_sessions:
                logger.info("[StreamManager] Cleaned up idle session %s", sid)

    async def close(self) -> None:
        """Close all sessions and client session."""
        await self.stop_cleanup()
        async with self._lock:
            sessions = list(self._sessions.values())
            self._sessions.clear()
        for stream in sessions:
            await stream.stop_sse()
        if self._client_session and not self._client_session.closed:
            await self._client_session.close()


# Global singleton
STREAM_MANAGER: Optional[StreamManager] = None


def get_stream_manager(api_url: str = None, api_key: str = None, event_callbacks=None) -> StreamManager:
    """Get or create the global StreamManager singleton."""
    global STREAM_MANAGER
    if STREAM_MANAGER is None:
        if api_url is None or api_key is None:
            raise ValueError("api_url and api_key are required for first initialization")
        STREAM_MANAGER = StreamManager(api_url, api_key, event_callbacks)
    return STREAM_MANAGER
