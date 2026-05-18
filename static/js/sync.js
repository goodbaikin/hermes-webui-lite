// ============================================================================
// SYNC — Cross-device session sync + unread badge (Discord Alternative Phase 2-3)
// ============================================================================
import { state } from 'store';
import { api } from 'api';
import { loadSessions, renderSessions } from 'sidebar';

// ============================================================================
// Unread Badge State
// ============================================================================
// session_id -> { last_read_message_id, last_seen_message_id, unread_count }
const _unreadState = {};
const _UNREAD_KEY = 'hermes_unread_state';

function _loadUnreadState() {
  try {
    const saved = localStorage.getItem(_UNREAD_KEY);
    if (saved) return JSON.parse(saved);
  } catch (e) {}
  return {};
}

function _saveUnreadState() {
  try {
    localStorage.setItem(_UNREAD_KEY, JSON.stringify(_unreadState));
  } catch (e) {}
}

function _getUnreadCount(sessionId) {
  const us = _unreadState[sessionId];
  if (!us) return 0;
  return us.unread_count || 0;
}

function _markSessionRead(sessionId, lastMessageId) {
  if (!_unreadState[sessionId]) {
    _unreadState[sessionId] = {};
  }
  _unreadState[sessionId].last_read_message_id = lastMessageId;
  _unreadState[sessionId].unread_count = 0;
  _saveUnreadState();
}

function _updateUnreadFromDiff(sessionId, diffItems, lastMessageId) {
  if (!diffItems || diffItems.length === 0) return;
  const us = _unreadState[sessionId] || {};
  const lastRead = us.last_read_message_id;
  // If no last_read set, mark all as read (first visit)
  if (!lastRead) {
    us.last_read_message_id = lastMessageId;
    us.unread_count = 0;
    _unreadState[sessionId] = us;
    _saveUnreadState();
    return;
  }
  // Count messages after last_read that are from assistant
  let newUnread = 0;
  let foundLastRead = false;
  for (const msg of diffItems) {
    if (String(msg.id) === String(lastRead)) {
      foundLastRead = true;
      continue;
    }
    if (foundLastRead && msg.role === 'assistant') {
      newUnread++;
    }
  }
  // If lastRead not found in diff, all diff items are new
  if (!foundLastRead) {
    newUnread = diffItems.filter(m => m.role === 'assistant').length;
  }
  if (newUnread > 0) {
    us.unread_count = (us.unread_count || 0) + newUnread;
    _unreadState[sessionId] = us;
    _saveUnreadState();
  }
}

// ============================================================================
// Cross-Device Sync — Poll session status and sync diffs
// ============================================================================
const SYNC_INTERVAL = 10000; // 10 seconds
let _syncTimer = null;
let _lastSyncResults = {};

export const sync = {
  init() {
    // Load persisted unread state
    const saved = _loadUnreadState();
    Object.assign(_unreadState, saved);
    // Start polling
    this.start();
    // Listen for session selection via store.subscribe() to mark as read
    state.subscribe((oldState, newState, action) => {
      if (action && action.type === 'SET_ACTIVE_SESSION' && oldState.activeSessionId !== newState.activeSessionId) {
        const id = newState.activeSessionId;
        if (id) {
          // Mark as read when user opens a session
          _markSessionRead(id, null); // Will be updated after messages load
        }
      }
    });
    return Promise.resolve();
  },

  start() {
    if (_syncTimer) return;
    _syncTimer = setInterval(() => this._tick(), SYNC_INTERVAL);
    // Immediate first tick
    this._tick();
  },

  stop() {
    if (_syncTimer) {
      clearInterval(_syncTimer);
      _syncTimer = null;
    }
  },

  async _tick() {
    if (!state.sessions || state.sessions.length === 0) return;
    const sessionIds = state.sessions.map(s => s.id).filter(Boolean);
    for (const sid of sessionIds) {
      // Skip currently active session (being viewed)
      if (sid === state.activeSessionId) continue;
      try {
        const status = await api('GET', '/sessions/' + sid + '/status');
        const lastMessageId = status.last_message_id;
        const prevSync = _lastSyncResults[sid];
        // If last_message_id changed since last sync, fetch diff
        if (lastMessageId && (!prevSync || prevSync.last_message_id !== lastMessageId)) {
          const sinceId = prevSync ? prevSync.last_message_id : null;
          const diffUrl = sinceId
            ? '/sessions/' + sid + '/messages/diff?since=' + encodeURIComponent(sinceId)
            : '/sessions/' + sid + '/messages/diff';
          const diff = await api('GET', diffUrl);
          if (diff.items && diff.items.length > 0) {
            _updateUnreadFromDiff(sid, diff.items, lastMessageId);
            // Dispatch event for UI update
            document.dispatchEvent(new CustomEvent('session-updated', {
              detail: { sessionId: sid, newMessages: diff.items.length }
            }));
          }
          _lastSyncResults[sid] = {
            last_message_id: lastMessageId,
            message_count: status.message_count,
            checked_at: Date.now(),
          };
        }
      } catch (e) {
        // Silent fail — sync is best-effort
      }
    }
    // Refresh sidebar to show unread badges
    renderSessions();
  },

  // Manual sync trigger (e.g., on page visibility change)
  async syncNow() {
    this._tick();
  },

  // Get unread count for a session
  getUnreadCount(sessionId) {
    return _getUnreadCount(sessionId);
  },

  // Mark all as read (e.g., when user opens app)
  markAllRead() {
    Object.keys(_unreadState).forEach(sid => {
      _unreadState[sid].unread_count = 0;
    });
    _saveUnreadState();
    renderSessions();
  },
};

// Pause sync when page hidden, resume when visible
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    sync.stop();
  } else {
    sync.start();
    sync.syncNow();
  }
});
