// ============================================================================
// NOTIFY — ブラウザ通知
// ============================================================================
import { state } from 'store';
import { connection } from 'connection';

export const notify = {
  _allowed: false,

  async init() {
    if (!('Notification' in window)) return;
    const permission = await Notification.requestPermission();
    this._allowed = permission === 'granted';
  },

  send(title, body, tag) {
    if (!this._allowed) return;
    if (!document.hidden) return; // フォーカス中は通知しない
    new Notification(title, {
      body: body.substring(0, 100),
      tag: tag || 'hermes',
      icon: '/static/favicon.ico',
      renotify: true
    });
  },

  onNewMessage(sessionId, title, preview) {
    if (sessionId !== state.activeSessionId || document.hidden) {
      this.send(title || 'Hermes', preview || 'New message', sessionId);
    }
  }
};

// Page Visibility API — フォアグラウンド復帰時に health check
let wasHidden = false;
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && wasHidden) {
    // Trigger health check via public method if available
    if (typeof connection !== 'undefined' && connection.syncNow) {
      connection.syncNow();
    }
  }
  wasHidden = document.hidden;
});
