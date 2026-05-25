// ============================================================================
// STREAMING CLIENT (WebSocket) — Multi-session support
// Store.streamingSessions is the single source of truth for streaming state.
// ============================================================================
import { state } from 'store';

class StreamClient {
  constructor() {
    this.ws = null;
    this.sessionId = null;
    this.reconnectCount = 0;
    this.maxReconnects = 5;
    this.reconnectDelay = 2000;
    this.reconnectTimer = null;
    this._stallTimer = null;  // Detect stalled streams (no events for N seconds)
    this.lastOffset = 0;
    this.callbacks = null;
    this._seenOffsets = new Set();  // Deduplicate events by offset
    this._pendingMessage = null;
    this._pendingAttachments = null;
  }

  // ------------------------------------------------------------------
  // WebSocket lifecycle
  // ------------------------------------------------------------------

  _wsUrl(sessionId, sinceOffset) {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    let url = `${proto}//${location.host}/ws/stream/${encodeURIComponent(sessionId)}`;
    if (sinceOffset !== undefined && sinceOffset !== null && sinceOffset > 0) {
      url += `?since=${encodeURIComponent(sinceOffset)}`;
    }
    console.log('[StreamClient] WebSocket URL:', url, 'sinceOffset:', sinceOffset);
    return url;
  }

  _connect(sessionId, sinceOffset) {
    this.sessionId = sessionId;
    this.lastOffset = sinceOffset || 0;

    const url = this._wsUrl(sessionId, sinceOffset);

    try {
      this.ws = new WebSocket(url);
    } catch (err) {
      this._scheduleReconnect();
      return;
    }

    this.ws.onopen = () => {
      this.reconnectCount = 0;
      this._startStallTimer(); // Start stall detection on connection open
      if (this.callbacks && this.callbacks.onOpen) {
        this.callbacks.onOpen();
      }
      // Send chat message on open if provided (not differential sync)
      if (this._pendingMessage) {
        const payload = { type: 'chat', message: this._pendingMessage };
        if (this._pendingAttachments && this._pendingAttachments.length > 0) {
          payload.attachments = this._pendingAttachments;
        }
        this.ws.send(JSON.stringify(payload));
        this._pendingMessage = null;
        this._pendingAttachments = null;
      }
    };

    this.ws.onmessage = (ev) => {
      this._resetStallTimer(); // Reset stall timer on every message
      this._onMessage(ev.data);
    };

    this.ws.onclose = (ev) => {
      this._stopStallTimer();
      // If the stream was explicitly aborted (sessionId or callbacks cleared), don't reconnect
      if (!this.sessionId || !this.callbacks) {
        this.ws = null;
        return;
      }
      // Normal closure (1000) from server-side stream completion — don't reconnect
      if (ev.code === 1000) {
        this.ws = null;
        return;
      }
      // Abnormal closure — schedule reconnect
      this._scheduleReconnect();
    };

    this.ws.onerror = (err) => {
      // onclose will fire next; let it handle reconnect
    };
  }

  _scheduleReconnect() {
    if (this.reconnectCount >= this.maxReconnects) {
      this._fireError(new Error('WebSocket connection lost (max reconnects reached)'));
      return;
    }
    this.reconnectCount++;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
    }
    this.reconnectTimer = setTimeout(() => {
      // Don't reconnect if no sessionId set (explicitly aborted or switched away)
      if (!this.sessionId || !this.callbacks) {
        return;
      }
      // Clear dedup set before reconnect to avoid stale offset issues
      this._seenOffsets.clear();
      this._connect(this.sessionId, this.lastOffset);
    }, this.reconnectDelay);
  }

  // ------------------------------------------------------------------
  // Stalled stream detection — if no events arrive within timeout, treat as done
  // ------------------------------------------------------------------
  _startStallTimer() {
    this._stopStallTimer();
    this._stallTimer = setTimeout(() => {
      console.warn('[StreamClient] Stream stalled — no events for 120s, treating as done');
      this._fireDone();
    }, 120000); // 120 seconds (longer for thinking models)
  }

  _stopStallTimer() {
    if (this._stallTimer) {
      clearTimeout(this._stallTimer);
      this._stallTimer = null;
    }
  }

  _resetStallTimer() {
    this._startStallTimer();
  }

  // ------------------------------------------------------------------
  // Message handling
  // ------------------------------------------------------------------

  _onMessage(raw) {
    let payload;
    try {
      payload = JSON.parse(raw);
    } catch (e) {
      return;
    }

    const { event, data, offset } = payload;

    // Only ignore if explicitly aborted (no sessionId or no callbacks)
    if (!this.sessionId || !this.callbacks) {
      return;
    }

    // Update elapsed time from server for accurate duration tracking
    if (data && data.elapsed_ms != null && data.elapsed_ms > 0) {
      // Dispatch custom event for statusbar to update duration
      document.dispatchEvent(new CustomEvent('stream-elapsed', { detail: { elapsedMs: data.elapsed_ms } }));
    }

    // Deduplicate by offset — skip if we've already seen this event
    if (offset !== undefined && offset !== null) {
      if (this._seenOffsets.has(offset)) {
        return;
      }
      this._seenOffsets.add(offset);
      this.lastOffset = offset;
    }

    const cb = this.callbacks;
    if (!cb) return;

    switch (event) {
      case 'assistant.delta':
        if (data && data.delta !== undefined && data.delta !== null && cb.onChunk) {
          cb.onChunk(data.delta);
        }
        break;

      case 'tool.started':
        if (cb.onToolStarted && data.tool_name && data.tool_name.trim()) {
          cb.onToolStarted({
            toolCallId: data.tool_call_id || '',
            toolName: data.tool_name.trim(),
            preview: data.preview || '',
            args: data.args || {},
          });
        }
        break;

      case 'tool.progress':
        if (cb.onToolProgress && data.tool_name && data.tool_name.trim()) {
          cb.onToolProgress({
            toolCallId: data.tool_call_id || '',
            toolName: data.tool_name.trim(),
            preview: data.preview || '',
            args: data.args || {},
          });
        }
        break;

      case 'tool.completed':
        if (cb.onToolCompleted && data.tool_name && data.tool_name.trim()) {
          cb.onToolCompleted({
            toolCallId: data.tool_call_id || '',
            toolName: data.tool_name.trim(),
            resultPreview: data.result_preview || '',
            args: data.args || {},
          });
        }
        break;

      case 'assistant.completed':
        if (data && data.interrupted) {
          // Server reports the stream was interrupted — treat as done, not error
          this._fireDone();
        } else if (data && data.partial) {
          this._fireError(new Error('Partial response'));
        } else {
          this._fireDone();
        }
        break;

      case 'run.completed':
        // usage情報があればstatusbarに渡す
        if (data && data.usage && cb.onUsage) {
          try {
            cb.onUsage(data.usage);
          } catch (e) {
            console.error('[StreamClient] onUsage callback error:', e);
          }
        }
        // ストリーム終了を通知
        this._fireDone();
        break;

      case 'done':
        this._fireDone();
        break;

      case 'run.failed':
      case 'run.cancelled':
      case 'run.error':
        this._fireError(new Error(data.error || event));
        break;

      case 'session.created': {
        const newSessionId = (data && (data.session_id || data.id || data.session?.id || data.session?.session_id)) || '';
        if (newSessionId && newSessionId !== this.sessionId) {
          document.dispatchEvent(new CustomEvent('session-continuation-created', {
            detail: { oldSessionId: this.sessionId, newSessionId, session: data.session || data }
          }));
        }
        break;
      }

      case 'run.started':
      case 'message.started':
        // Lifecycle events — no action needed
        break;

      case 'session.title_updated':
        document.dispatchEvent(new CustomEvent('session-title-updated', {
          detail: { title: data.title || '' }
        }));
        break;

      case 'sync.done':
        if (cb.onSyncDone) cb.onSyncDone();
        break;

      case 'health.push':
        // Server-pushed health data — dispatch for connection manager
        document.dispatchEvent(new CustomEvent('ws-health', { detail: data }));
        break;

      case 'session.push':
        // Server-pushed session data — dispatch for status bar / polling
        document.dispatchEvent(new CustomEvent('ws-session', { detail: data }));
        break;

      case 'models.push':
        // Server-pushed available models
        document.dispatchEvent(new CustomEvent('ws-models', { detail: data }));
        break;

      case 'config.push':
        // Server-pushed config
        document.dispatchEvent(new CustomEvent('ws-config', { detail: data }));
        break;

      case 'error':
        this._fireError(new Error(data.message || 'Server error'));
        break;

      default:
    }
  }

  _fireDone() {
    this._stopStallTimer();
    if (!this.sessionId) return;
    const sessionId = this.sessionId;
    this.sessionId = null;  // Prevent duplicate firing
    const cb = this.callbacks;
    this.callbacks = null;  // Prevent duplicate callback invocation
    this._cleanup();
    if (cb && cb.onDone) {
      try {
        cb.onDone();
      } catch (e) {
        console.error('[StreamClient] onDone callback error:', e);
      }
    }
  }

  _fireError(err) {
    this._stopStallTimer();
    if (!this.sessionId) return;
    const sessionId = this.sessionId;
    this.sessionId = null;  // Prevent duplicate firing
    const cb = this.callbacks;
    this.callbacks = null;  // Prevent duplicate callback invocation
    this._cleanup();
    if (cb && cb.onError) {
      try {
        cb.onError(err);
      } catch (e) {
        console.error('[StreamClient] onError callback error:', e);
      }
    }
  }

  _cleanup() {
    this._stopStallTimer();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.close(1000, 'Client done');
      } catch (e) {
        // ignore
      }
      this.ws = null;
    }
  }

  // ------------------------------------------------------------------
  // Public API
  // ------------------------------------------------------------------

  startStream(sessionId, message, attachments, callbacks, sinceOffset) {
    // Close any existing WebSocket on this client before starting a new stream.
    // Each StreamClient instance manages exactly one WebSocket; we must clean
    // up the old one regardless of session to avoid ghost connections.
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      console.warn('[StreamClient] Closing existing WebSocket before starting new one for session', sessionId);
      try { this.ws.close(1000, 'New stream starting'); } catch (e) {}
      this.ws = null;
      this._stopStallTimer();
      if (this.reconnectTimer) {
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
      }
    }

    // Force reset all state for a fresh stream
    this.sessionId = null;
    this.lastOffset = 0;
    this.callbacks = null;

    this.callbacks = callbacks || {};
    this.reconnectCount = 0;
    this._pendingMessage = message || null;
    this._pendingAttachments = attachments || null;
    this._seenOffsets.clear();  // Clear dedup set for new stream

    // Clear any pending reconnect timer from previous session
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    // Update URL hash with session ID for cross-device sync
    // sinceOffset > 0 means differential sync (reconnect with missed events)
    // sinceOffset = 0 or undefined means fresh stream start
    const isDifferentialSync = typeof sinceOffset === 'number' && sinceOffset > 0;
    if (!isDifferentialSync && location.hash.substring(1) !== sessionId) {
      // Use history.replaceState to avoid triggering pageshow/resume init
      history.replaceState(null, '', '#' + sessionId);
    }

    // Register streaming state on server (fire-and-forget fallback only)
    if (!isDifferentialSync) {
      this._updateServerState(sessionId, true, message);
    }

    this._connect(sessionId, sinceOffset);
    return this;
  }

  abortStream(sessionId) {
    // Send interrupt to server
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(JSON.stringify({ type: 'interrupt' }));
      } catch (e) {
        // ignore
      }
    }
    // Clean up without firing callbacks — user-initiated abort is not an error
    this.sessionId = null;  // Prevent reconnect after abort
    this.callbacks = null;
    this._cleanup();
    this._updateServerState(sessionId, false);
  }

  disconnect() {
    // Close WebSocket WITHOUT sending interrupt.
    // Server-side SSE continues; client can resume via differential sync.
    this.sessionId = null;
    this.callbacks = null;
    this._cleanup();
  }

  _updateServerState(sessionId, isStreaming, userMessage) {
    // Fallback: notify server of streaming state change.
    // Store.streamingSessions is the single source of truth; this is for
    // server-side resume / differential sync when the client reconnects.
    try {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', '/api/sessions/' + sessionId + '/stream-state');
      xhr.setRequestHeader('Content-Type', 'application/json');
      const payload = { is_streaming: isStreaming };
      if (userMessage !== undefined) payload.user_message = userMessage;
      xhr.send(JSON.stringify(payload));
    } catch (e) {
      // Silent fail
    }
  }
}

// ============================================================================
// STREAM MANAGER — Multi-session WebSocket manager
// Uses store.streamingSessions as the single source of truth.
// Maintains one StreamClient per session for parallel streaming.
// ============================================================================
class StreamManager {
  constructor() {
    this._clients = new Map(); // sessionId -> StreamClient
  }

  startStream(sessionId, message, attachments, callbacks, sinceOffset) {
    const existing = this._clients.get(sessionId);
    if (existing) {
      // Differential sync / restore must not interrupt the server-side SSE.
      // The old browser WebSocket is just a viewer; closing it should leave
      // the upstream stream running on the web server.
      const isDifferentialSync = typeof sinceOffset === 'number' && sinceOffset > 0;
      const isFreshChat = !!message && !isDifferentialSync;
      if (isFreshChat) {
        existing.abortStream(sessionId);
      } else {
        existing.disconnect();
      }
      this._clients.delete(sessionId);
    }

    const client = new StreamClient();
    this._clients.set(sessionId, client);

    // Wrap callbacks to auto-cleanup on done/error
    const wrappedCallbacks = {
      ...callbacks,
      onDone: () => {
        this._clients.delete(sessionId);
        if (callbacks.onDone) callbacks.onDone();
      },
      onError: (err) => {
        this._clients.delete(sessionId);
        if (callbacks.onError) callbacks.onError(err);
      }
    };

    client.startStream(sessionId, message, attachments, wrappedCallbacks, sinceOffset);
    return client;
  }

  abortStream(sessionId) {
    const client = this._clients.get(sessionId);
    if (client) {
      client.abortStream(sessionId);
      this._clients.delete(sessionId);
    }
  }

  disconnect(sessionId) {
    // Close WebSocket for this session WITHOUT sending interrupt.
    // Use when switching away from a session so the server-side SSE
    // continues and can be resumed later via differential sync.
    const client = this._clients.get(sessionId);
    if (client) {
      client.disconnect();
      this._clients.delete(sessionId);
    }
  }

  abortAll() {
    for (const [sid, client] of this._clients) {
      client.abortStream(sid);
    }
    this._clients.clear();
  }

  isStreaming(sessionId) {
    return state.streamingSessions.has(sessionId);
  }

  hasAnyStreaming() {
    return state.streamingSessions.size > 0;
  }

  getStreamingSessions() {
    return Array.from(state.streamingSessions);
  }
}

export const streamManager = new StreamManager();

// Backward-compatible singleton export
export const streamClient = {
  startStream(sessionId, message, attachments, callbacks, sinceOffset) {
    return streamManager.startStream(sessionId, message, attachments, callbacks, sinceOffset);
  },
  abortStream(sessionId) {
    return streamManager.abortStream(sessionId);
  },
  disconnect(sessionId) {
    return streamManager.disconnect(sessionId);
  },
  get sessionId() {
    const sessions = streamManager.getStreamingSessions();
    return sessions.length > 0 ? sessions[0] : null;
  },
  get activeXhrs() {
    // Return a Set-like object for compatibility with sidebar.js streaming check
    const sessions = streamManager.getStreamingSessions();
    return {
      has: (sid) => sessions.includes(sid),
      size: sessions.length
    };
  },
  isStreaming(sessionId) {
    return streamManager.isStreaming(sessionId);
  }
};
