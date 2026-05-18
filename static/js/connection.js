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

  init() {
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
    if (this._healthCheckInterval) {
      clearInterval(this._healthCheckInterval);
    }
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
    }
  }
};
