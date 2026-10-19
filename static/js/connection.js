// ============================================================================
// CONNECTION — 接続状態管理（online/offline/health check）
// ============================================================================
import { hideConnectionError, showConnectionError } from 'utils';
import { state } from 'store';

export const connection = {
  _reconnectTimer: null,
  _backoffMs: 1000,
  _maxBackoff: 30000,
  _healthCheckInterval: null,
  _sessionSocket: null,
  _sessionRetry: null,
  _sessionBackoff: 500,

  _setSessionStatus(status) {
    const el = document.getElementById('sync-state');
    if (!el) return;
    const labels = { connecting: '接続中', connected: '接続済み',
      reconnecting: '再接続中', offline: 'オフライン', paused: '待機中', idle: '未接続' };
    el.dataset.state = status;
    el.textContent = labels[status];
    el.title = '会話の更新通知：' + labels[status];
  },

  _watchSession() {
    clearTimeout(this._sessionRetry);
    this._sessionRetry = null;
    const previous = this._sessionSocket;
    this._sessionSocket = null;
    if (previous) previous.close();
    const sessionId = state.activeSessionId;
    if (!sessionId || document.hidden || !navigator.onLine) {
      this._setSessionStatus(document.hidden ? 'paused' : !navigator.onLine ? 'offline' : 'idle');
      return;
    }
    this._setSessionStatus('connecting');
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${proto}//${location.host}/ws/sync/${encodeURIComponent(sessionId)}`);
    this._sessionSocket = ws;
    ws.onmessage = () => {
      if (this._sessionSocket !== ws || state.activeSessionId !== sessionId) return;
      this._sessionBackoff = 500;
      this._setSessionStatus('connected');
      document.dispatchEvent(new CustomEvent('server-sync-request', { detail: { sessionId } }));
    };
    ws.onclose = () => {
      if (this._sessionSocket !== ws) return;
      this._sessionSocket = null;
      this._setSessionStatus(navigator.onLine ? 'reconnecting' : 'offline');
      const delay = this._sessionBackoff * (0.5 + Math.random() * 0.5);
      this._sessionBackoff = Math.min(this._sessionBackoff * 2, 10000);
      this._sessionRetry = setTimeout(() => this._watchSession(), delay);
    };
  },

  init() {
    this._watchSession();
    state.subscribe((oldState, newState) => {
      if (oldState.activeSessionId !== newState.activeSessionId) this._watchSession();
    });
    document.addEventListener('visibilitychange', () => this._watchSession());
    window.addEventListener('online', () => this._watchSession());
    window.addEventListener('online', () => this._onOnline());
    window.addEventListener('offline', () => this._onOffline());
    // Listen for WebSocket-pushed health data (avoids extra HTTP requests)
    document.addEventListener('ws-health', (e) => {
      if (!navigator.onLine) {
        this._onOnline();
      }
    });
    // Fallback: periodic HTTP health check when WebSocket is not connected
    this._healthCheckInterval = setInterval(() => this._healthCheck(), 10000);
  },

  _onOnline() {
    hideConnectionError();
    if (state.isStreaming && state.activeSessionId) {
      // ストリーミング中に接続復帰した場合、resume.js で復元処理が行われる
      // ここでは何もしない（app.js の subscribe で処理）
    }
  },

  _onOffline() {
    this._setSessionStatus('offline');
    showConnectionError('オフラインです');
    this._scheduleReconnect();
  },

  _scheduleReconnect() {
    if (this._reconnectTimer) return;
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      this._healthCheck();
      this._backoffMs = Math.min(this._backoffMs * 2, this._maxBackoff);
    }, this._backoffMs);
  },

  async _healthCheck() {
    try {
      const r = await fetch('/health', { method: 'HEAD', cache: 'no-store' });
      if (!r.ok) throw new Error('unhealthy');
      if (!navigator.onLine) {
        this._onOnline();
      }
    } catch (e) {
      if (navigator.onLine) {
        this._onOffline();
      }
    }
  },

  destroy() {
    const ws = this._sessionSocket;
    this._sessionSocket = null;
    if (ws) ws.close();
    clearTimeout(this._sessionRetry);
    if (this._healthCheckInterval) {
      clearInterval(this._healthCheckInterval);
    }
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
    }
  }
};
