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
    this.lastOffset = 0;
    this.callbacks = null;
    this._pendingMessage = null;
    this._pendingAttachments = null;
    this._intentionalDisconnect = false;
  }

  // ------------------------------------------------------------------
  // WebSocket lifecycle
  // ------------------------------------------------------------------

  _wsUrl(sessionId, sinceOffset) {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    let url = `${proto}//${location.host}/ws/stream/${encodeURIComponent(sessionId)}`;
    if (sinceOffset !== undefined && sinceOffset !== null && sinceOffset >= 0) {
      url += `?since=${encodeURIComponent(sinceOffset)}`;
    }
    return url;
  }

  _connect(sessionId, sinceOffset) {
    this.sessionId = sessionId;
    this.lastOffset = sinceOffset || 0;
    this._intentionalDisconnect = false;

    const url = this._wsUrl(sessionId, sinceOffset);

    try {
      this.ws = new WebSocket(url);
    } catch (err) {
      this._scheduleReconnect();
      return;
    }

    const ws = this.ws;
    this.ws.onopen = () => {
      if (this.ws !== ws) return;
      this.reconnectCount = 0;
      document.dispatchEvent(new CustomEvent('subagent-stream-open', { detail: { sessionId } }));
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
      if (this.ws !== ws) return;
      this._onMessage(ev.data);
    };

    this.ws.onclose = (ev) => {
      if (this.ws !== ws) return;
      if (this._intentionalDisconnect) {
        this.ws = null;
        return;
      }
      // If the stream was explicitly aborted, don't reconnect
      if (!state.streamingSessions.has(this.sessionId)) {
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
      // Don't reconnect if the stream was explicitly aborted by user
      if (!state.streamingSessions.has(this.sessionId)) {
        return;
      }
      if (this.sessionId) {
        // An unsent message starts a new run: asking for a replay would bring back the previous one.
        this._connect(this.sessionId, this._pendingMessage ? undefined : this.lastOffset);
      }
    }, this.reconnectDelay);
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

    // Ignore all events if this stream has been aborted/cancelled by user
    if (!state.streamingSessions.has(this.sessionId)) {
      return;
    }

    // Update elapsed time from server for accurate duration tracking
    if (data && data.elapsed_ms != null && data.elapsed_ms > 0) {
      // Dispatch custom event for statusbar to update duration
      document.dispatchEvent(new CustomEvent('stream-elapsed', { detail: { elapsedMs: data.elapsed_ms } }));
    }

    // The cursor is the next event, matching the server's inclusive replay.
    if (offset !== undefined) {
      if (offset < this.lastOffset) return;
      this.lastOffset = offset + 1;
    }

    const cb = this.callbacks;
    if (!cb) return;

    switch (event) {
      case 'subagent.spawned':
      case 'subagent.progress':
      case 'subagent.completed':
        document.dispatchEvent(new CustomEvent('subagent-event', {
          detail: { sessionId: this.sessionId, event, data }
        }));
        break;

      case 'steer.accepted':
      case 'steer.delivered':
      case 'steer.returned':
        document.dispatchEvent(new CustomEvent('steer-event', { detail: { sessionId: this.sessionId, event, data } }));
        break;

      case 'question.asked':
      case 'question.closed':
        document.dispatchEvent(new CustomEvent('live-event', { detail: { sessionId: this.sessionId, event, data } }));
        break;

      case 'assistant.delta':
        if (data && data.delta !== undefined && cb.onChunk) {
          cb.onChunk(data.delta);
        }
        break;

      case 'reasoning.delta':
        if (data?.delta && cb.onThinking) cb.onThinking(data.delta);
        break;

      case 'tool.arguments.delta':
        if (data?.delta && cb.onToolArguments) cb.onToolArguments(data);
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
        document.dispatchEvent(new CustomEvent('live-event', { detail: { sessionId: this.sessionId, event, data } }));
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
        if (data?.work_receipt) {
          document.dispatchEvent(new CustomEvent('work-receipt-updated', {
            detail: { session_id: data.session_id, receipt: data.work_receipt }
          }));
        }
        // The API Server emits run.completed/run.failed after optional goal
        // evaluation. Keep this socket open until that terminal event arrives.
        break;

      case 'goal.evaluating':
        document.dispatchEvent(new CustomEvent('goal-evaluating', { detail: data || {} }));
        break;

      case 'session.control.updated':
        document.dispatchEvent(new CustomEvent('session-control-stream-update', { detail: data || {} }));
        break;

      case 'run.replay_gap':
        this._replayGap = data.error;
        if (cb.onChunk) cb.onChunk('\n\n[' + data.error + ']\n\n');
        break;

      case 'run.completed':
        if (data?.work_receipt) {
          document.dispatchEvent(new CustomEvent('work-receipt-updated', {
            detail: { session_id: data.session_id, receipt: data.work_receipt }
          }));
        }
        if (data?.control) {
          document.dispatchEvent(new CustomEvent('session-control-stream-update', {
            detail: { session_id: data.session_id, control: data.control }
          }));
        }
        // usage情報があればstatusbarに渡す
        if (data && data.usage && cb.onUsage) {
          cb.onUsage(data.usage);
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
        if (data?.work_receipt) {
          document.dispatchEvent(new CustomEvent('work-receipt-updated', {
            detail: { session_id: data.session_id, receipt: data.work_receipt }
          }));
        }
        this._fireError(new Error(data.error || event));
        break;

      case 'run.started':
      case 'message.started':
        // Lifecycle events — no action needed
        break;

      case 'session.created': {
        const newSessionId = data && (data.session_id || data.id || (data.session && data.session.id));
        if (newSessionId && newSessionId !== this.sessionId) {
          document.dispatchEvent(new CustomEvent('session-continuation-created', {
            detail: {
              newSessionId,
              oldSessionId: this.sessionId,
              session: data.session || data,
            }
          }));
        }
        break;
      }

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
    if (this._replayGap) {
      this._fireError(new Error(this._replayGap));
      return;
    }
    if (!state.streamingSessions.has(this.sessionId)) return;
    this._cleanup();
    if (this.callbacks && this.callbacks.onDone) {
      this.callbacks.onDone();
    }
  }

  _fireError(err) {
    if (!state.streamingSessions.has(this.sessionId)) return;
    this._cleanup();
    if (this.callbacks && this.callbacks.onError) {
      this.callbacks.onError(err);
    }
    if (this._replayGap) document.dispatchEvent(new CustomEvent('server-sync-request', { detail: { sessionId: this.sessionId } }));
  }

  _cleanup() {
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
    if (this._pendingMessage) {
      this._pendingMessage = this._pendingAttachments = null;
      this.callbacks?.onUnsent?.();
    }
  }

  // ------------------------------------------------------------------
  // Public API
  // ------------------------------------------------------------------

  startStream(sessionId, message, attachments, callbacks, sinceOffset) {
    // Prevent starting a new stream if one is already in progress for this session
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING) && state.streamingSessions.has(sessionId)) {
      console.warn('[StreamClient] startStream called while already streaming for session', this.sessionId);
      return this;
    }

    // Force reset all state for a fresh stream
    this.sessionId = null;
    this.lastOffset = 0;
    this.callbacks = null;

    this.callbacks = callbacks || {};
    this.reconnectCount = 0;
    this._pendingMessage = message || null;
    this._pendingAttachments = attachments || null;

    // Clear any pending reconnect timer from previous session
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    // Close previous WebSocket if still open or connecting
    if (this.ws) {
      try {
        this.ws.close(1000, 'New stream starting');
      } catch (e) {
        // ignore
      }
      this.ws = null;
    }

    // Update URL hash with session ID for cross-device sync
    // A zero cursor also means resume; only a new chat may write server state.
    const isDifferentialSync = typeof sinceOffset === 'number' && sinceOffset >= 0;
    if (!isDifferentialSync && location.hash.substring(1) !== sessionId) {
      // Use history.replaceState to avoid triggering pageshow/resume init
      history.replaceState(null, '', '#' + sessionId);
    }

    this._connect(sessionId, sinceOffset);
    return this;
  }

  abortStream(sessionId) {
    this._intentionalDisconnect = true;
    // Send interrupt to server
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(JSON.stringify({ type: 'interrupt' }));
      } catch (e) {
        // ignore
      }
    }
    // Clean up without firing callbacks — user-initiated abort is not an error
    this._cleanup();
    this._updateServerState(sessionId, false);
  }

  disconnect() {
    this._intentionalDisconnect = true;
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
// No local _clients map — all state lives in the store.
// ============================================================================
class StreamManager {
  constructor() {
    this._client = null; // Only one active stream at a time
  }

  startStream(sessionId, message, attachments, callbacks, sinceOffset) {
    const isDifferentialSync = typeof sinceOffset === 'number' && sinceOffset > 0;
    const isFreshChat = !!message && !isDifferentialSync;

    // Close any existing browser WebSocket first. Only a fresh replacement
    // within the same session may interrupt its run. Switching sessions is a
    // viewer handoff and must leave the previous server-side stream running.
    if (this._client) {
      const existing = this._client;
      const shouldInterruptExisting = isFreshChat && existing.sessionId === sessionId;
      if (shouldInterruptExisting) {
        existing.abortStream(existing.sessionId);
      } else {
        existing.disconnect();
      }
      this._client = null;
    }

    const client = new StreamClient();
    this._client = client;

    // Wrap callbacks to auto-cleanup on done/error
    const wrappedCallbacks = {
      ...callbacks,
      onDone: () => {
        this._client = null;
        if (callbacks.onDone) callbacks.onDone();
      },
      onError: (err) => {
        this._client = null;
        if (callbacks.onError) callbacks.onError(err);
      }
    };

    client.startStream(sessionId, message, attachments, wrappedCallbacks, sinceOffset);
    return client;
  }

  abortStream(sessionId) {
    if (this._client && this._client.sessionId === sessionId) {
      this._client.abortStream(sessionId);
      this._client = null;
    }
  }

  disconnect(sessionId) {
    if (this._client && this._client.sessionId === sessionId) {
      this._client.disconnect();
      this._client = null;
    }
  }

  abortAll() {
    if (this._client) {
      this._client.abortStream(this._client.sessionId);
      this._client = null;
    }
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
