// ============================================================================
// SIDEBAR & SESSIONS
// ============================================================================
import { $, escapeHtml } from 'utils';
import { state } from 'store';
import { api } from 'api';
import { streamClient } from 'stream';
import { setLandingLoading } from 'input';
import { resetSessionModelSelection } from 'session-model-picker';

const LS_KEY_PINNED = 'hermes_pinned_sessions';
const LS_KEY_PROFILE_FILTER = 'hermes_profile_filter';
const LS_KEY_COLLAPSED_GROUPS = 'hermes_collapsed_session_groups';
// API 0.13.0 returns sessions by start time, so fetch a wider window and sort
// by last activity on the client.
const SESSION_LIST_LIMIT = 200;
const DAY_MS = 86400000;
const SESSION_GROUPS = [
  ['pinned', 'Pinned'],
  ['today', 'Today'],
  ['yesterday', 'Yesterday'],
  ['week', 'Previous 7 days'],
  ['older', 'Older'],
  ['cron', 'Scheduled'],
];

let _activeProfileFilter = null;

try {
  _activeProfileFilter = localStorage.getItem(LS_KEY_PROFILE_FILTER);
  if (_activeProfileFilter === 'null' || _activeProfileFilter === '') _activeProfileFilter = null;
} catch (e) {}

function _getPinnedSessions() {
  try {
    const raw = localStorage.getItem(LS_KEY_PINNED);
    if (raw) return JSON.parse(raw);
  } catch (e) {}
  return [];
}

function _savePinnedSessions(pinned) {
  try {
    localStorage.setItem(LS_KEY_PINNED, JSON.stringify(pinned));
  } catch (e) {}
}

function _isPinned(sid) {
  return _getPinnedSessions().indexOf(sid) !== -1;
}

function _togglePin(sid) {
  const pinned = _getPinnedSessions();
  const idx = pinned.indexOf(sid);
  if (idx !== -1) {
    pinned.splice(idx, 1);
  } else {
    pinned.unshift(sid);
  }
  _savePinnedSessions(pinned);
  return idx === -1;
}

function _getCollapsedGroups() {
  try {
    const raw = localStorage.getItem(LS_KEY_COLLAPSED_GROUPS);
    if (raw) return JSON.parse(raw);
  } catch (e) {}
  return ['cron'];
}

function _toggleGroup(key) {
  const collapsed = _getCollapsedGroups();
  const idx = collapsed.indexOf(key);
  if (idx !== -1) collapsed.splice(idx, 1);
  else collapsed.push(key);
  try { localStorage.setItem(LS_KEY_COLLAPSED_GROUPS, JSON.stringify(collapsed)); } catch (e) {}
}

function _lastActiveMs(s) {
  return (s.last_active || s.started_at || 0) * 1000;
}

function _sessionGroup(s, pinnedSet, todayStart) {
  if (pinnedSet.has(s.id)) return 'pinned';
  if (s.source === 'cron') return 'cron';
  const t = _lastActiveMs(s);
  if (t >= todayStart) return 'today';
  if (t >= todayStart - DAY_MS) return 'yesterday';
  if (t >= todayStart - 6 * DAY_MS) return 'week';
  return 'older';
}

function _formatSessionTime(ms, todayStart) {
  if (!ms) return '';
  const d = new Date(ms);
  if (ms >= todayStart) {
    return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  }
  return (d.getMonth() + 1) + '/' + d.getDate();
}

function _setProfileFilter(profile) {
  _activeProfileFilter = profile || null;
  try {
    if (_activeProfileFilter) {
      localStorage.setItem(LS_KEY_PROFILE_FILTER, _activeProfileFilter);
    } else {
      localStorage.removeItem(LS_KEY_PROFILE_FILTER);
    }
  } catch (e) {}
  _updateFilterBtnState();
}

export function initProfileFilter() {
  _updateFilterBtnState();
}

function _updateFilterBtnState() {
  const btn = $('profile-filter-btn');
  if (btn) btn.classList.toggle('active', !!_activeProfileFilter);
}

function _getUniqueProfiles() {
  const sessions = state.sessions || [];
  const profiles = new Set();
  sessions.forEach(s => {
    const p = s.profile || 'default';
    profiles.add(p);
  });
  return Array.from(profiles).sort();
}

export function toggleProfileFilterDropdown() {
  const dd = $('profile-filter-dropdown');
  if (!dd) return;
  const isOpen = dd.style.display !== 'none';
  if (isOpen) {
    dd.style.display = 'none';
    return;
  }

  const profiles = _getUniqueProfiles();
  const items = profiles.map(p => {
    const isActive = _activeProfileFilter === p;
    const label = p === 'default' ? 'default' : escapeHtml(p);
    return '<div class="pf-item ' + (isActive ? 'active' : '') + '" data-profile="' + escapeHtml(p) + '">' +
      '<span class="pf-check">✓</span>' +
      '<span>' + label + '</span>' +
    '</div>';
  });

  // Add "All profiles" option
  const allActive = !_activeProfileFilter;
  items.unshift(
    '<div class="pf-item ' + (allActive ? 'active' : '') + '" data-profile="">' +
      '<span class="pf-check">✓</span>' +
      '<span>All profiles</span>' +
    '</div>'
  );

  dd.innerHTML = items.join('');
  dd.style.display = 'block';

  dd.querySelectorAll('.pf-item').forEach(item => {
    item.addEventListener('click', function() {
      const profile = this.dataset.profile || '';
      _setProfileFilter(profile || null);
      dd.style.display = 'none';
      renderSessions($('sidebar-search').value);
    });
  });
}

export function closeProfileFilterDropdown() {
  const dd = $('profile-filter-dropdown');
  if (dd) dd.style.display = 'none';
}

const LS_KEY_SIDEBAR_WIDTH = 'hermes_sidebar_width';
const SIDEBAR_DEFAULT_WIDTH = 260;
const SIDEBAR_MIN_WIDTH = 200;
const SIDEBAR_MAX_WIDTH = 480;

function _setSidebarWidth(width, persist) {
  const max = Math.max(SIDEBAR_MIN_WIDTH, Math.min(SIDEBAR_MAX_WIDTH, window.innerWidth - 360));
  const clamped = Math.round(Math.min(max, Math.max(SIDEBAR_MIN_WIDTH, width)));
  document.documentElement.style.setProperty('--sidebar-width', clamped + 'px');
  if (persist) {
    try { localStorage.setItem(LS_KEY_SIDEBAR_WIDTH, String(clamped)); } catch (e) {}
  }
  return clamped;
}

export function initSidebarResize() {
  const handle = $('sidebar-resizer');
  if (!handle) return;
  let saved = NaN;
  try { saved = parseInt(localStorage.getItem(LS_KEY_SIDEBAR_WIDTH), 10); } catch (e) {}
  if (saved) _setSidebarWidth(saved, false);
  const current = () => $('sidebar').getBoundingClientRect().width;

  handle.addEventListener('pointerdown', (event) => {
    if (window.innerWidth <= 768 || event.button !== 0) return;
    event.preventDefault();
    handle.setPointerCapture(event.pointerId);
    document.body.classList.add('sidebar-resizing');
    const onMove = (e) => _setSidebarWidth(e.clientX, false);
    const onEnd = (e) => {
      handle.removeEventListener('pointermove', onMove);
      handle.removeEventListener('pointerup', onEnd);
      handle.removeEventListener('pointercancel', onEnd);
      document.body.classList.remove('sidebar-resizing');
      _setSidebarWidth(e.clientX, true);
    };
    handle.addEventListener('pointermove', onMove);
    handle.addEventListener('pointerup', onEnd);
    handle.addEventListener('pointercancel', onEnd);
  });
  handle.addEventListener('dblclick', () => _setSidebarWidth(SIDEBAR_DEFAULT_WIDTH, true));
  handle.addEventListener('keydown', (event) => {
    const step = { ArrowLeft: -16, ArrowRight: 16 }[event.key];
    if (!step) return;
    event.preventDefault();
    _setSidebarWidth(current() + step, true);
  });
}

export function getSidebarState() {
  try {
    const saved = localStorage.getItem('sidebarOpen');
    if (saved !== null) return saved === 'true';
  } catch (e) {}
  return window.innerWidth > 1024;
}

export function toggleSidebar() {
  state.dispatch({ type: 'SET_SIDEBAR', payload: !state.sidebarOpen });
}

export function closeSidebar() {
  state.dispatch({ type: 'SET_SIDEBAR', payload: false });
}

const LS_KEY_SPLIT_VIEW = 'hermes_split_view';

function _openSplit(url, storedValue, restore = false, command = null) {
  if (window.self !== window.top || window.innerWidth <= 768) return;
  const pane = $('session-split-pane');
  const frame = $('session-split-frame');
  if (!pane || !frame) return;

  const canMessage = pane.classList.contains('open') &&
    pane.dataset.ready === 'true' && command;
  if (canMessage) {
    frame.contentWindow.postMessage(command, window.location.origin);
  } else {
    pane.dataset.ready = 'false';
    frame.src = url.toString();
  }
  pane.classList.add('open');
  pane.setAttribute('aria-hidden', 'false');
  document.body.classList.add('session-split-open');
  document.body.dataset.activePane = 'right';
  try { localStorage.setItem(LS_KEY_SPLIT_VIEW, storedValue); } catch (e) {}
  closeSidebar();
  if (!restore) $('session-split-close')?.focus();
}

export function openSessionInSplit(id, restore = false) {
  if (!id) return;
  const url = new URL(window.location.href);
  url.searchParams.set('pane', '1');
  url.searchParams.delete('landing');
  url.hash = id;
  _openSplit(url, id, restore, { type: 'hermes-split-open-session', sessionId: id });
}

export function openLandingInSplit(restore = false) {
  const url = new URL(window.location.href);
  url.searchParams.set('pane', '1');
  url.searchParams.set('landing', '1');
  url.hash = '';
  _openSplit(url, 'landing', restore, { type: 'hermes-split-open-landing' });
}

export function persistSplitSession(id) {
  if (!id || !document.body.classList.contains('split-pane-mode')) return;
  try { localStorage.setItem(LS_KEY_SPLIT_VIEW, id); } catch (e) {}
}

function _setActivePane(pane) {
  if (!document.body.classList.contains('session-split-open')) return;
  document.body.dataset.activePane = pane;
}

export function initSplitPaneSelection() {
  const main = $('main');
  const pane = $('session-split-pane');
  const frame = $('session-split-frame');
  if (!main || !pane || !frame) return;

  const activateLeft = (event) => {
    if (event.target.closest('#sidebar-toggle, #landing-sidebar-toggle')) return;
    _setActivePane('left');
  };
  main.addEventListener('pointerdown', activateLeft);
  main.addEventListener('focusin', activateLeft);
  pane.addEventListener('pointerdown', () => _setActivePane('right'));
  frame.addEventListener('load', () => { pane.dataset.ready = 'true'; });
  window.addEventListener('message', (event) => {
    if (event.origin !== window.location.origin ||
        event.source !== frame.contentWindow ||
        event.data?.type !== 'hermes-split-pane-active') return;
    _setActivePane('right');
  });
}

export function restoreSessionSplit() {
  if (window.self !== window.top || window.innerWidth <= 768) return;
  let storedValue = null;
  try { storedValue = localStorage.getItem(LS_KEY_SPLIT_VIEW); } catch (e) {}
  if (!storedValue) return;
  if (storedValue === 'landing') {
    openLandingInSplit(true);
    return;
  }
  const exists = state.sessions.some(s => (s.id || s.session_id) === storedValue);
  if (exists) {
    openSessionInSplit(storedValue, true);
  } else {
    try { localStorage.removeItem(LS_KEY_SPLIT_VIEW); } catch (e) {}
  }
}

export function closeSessionSplit() {
  const pane = $('session-split-pane');
  const frame = $('session-split-frame');
  if (!pane || !frame) return;
  pane.classList.remove('open');
  pane.setAttribute('aria-hidden', 'true');
  frame.src = 'about:blank';
  delete pane.dataset.ready;
  document.body.classList.remove('session-split-open');
  delete document.body.dataset.activePane;
  try { localStorage.removeItem(LS_KEY_SPLIT_VIEW); } catch (e) {}
  $('sidebar-toggle')?.focus();
}

export async function loadSessions() {
  try {
    const data = await api('GET', '/sessions?limit=' + SESSION_LIST_LIMIT);
    state.dispatch({ type: 'SET_SESSIONS', payload: data.items || [] });
  } catch (e) {
    console.error('Failed to load sessions:', e);
    state.dispatch({ type: 'SET_SESSIONS', payload: [] });
  }
}

export async function renderSessions(filterText) {
  const el = $('session-list');
  if (!el) return;
  let sessionsToRender = state.sessions || [];

  // Text filter
  if (filterText) {
    const lower = filterText.toLowerCase();
    sessionsToRender = sessionsToRender.filter(s =>
      (s.title || 'New chat').toLowerCase().includes(lower)
    );
  }

  // Profile filter
  if (_activeProfileFilter) {
    sessionsToRender = sessionsToRender.filter(s =>
      (s.profile || 'default') === _activeProfileFilter
    );
  }

  if (!sessionsToRender.length) {
    el.innerHTML = '<div class="empty-state">No chats</div>';
    return;
  }

  // Use store.streamingSessions as the primary source of truth for streaming state
  // Fall back to server-side /streaming-sessions only if store is empty (e.g. on first load)
  let streamingSessions = Array.from(state.streamingSessions);
  if (streamingSessions.length === 0) {
    try {
      const data = await api('GET', '/streaming-sessions');
      streamingSessions = data.streaming_sessions || [];
    } catch (e) {}
  }

  const pinned = _getPinnedSessions();
  const pinnedSet = new Set(pinned);
  sessionsToRender = sessionsToRender.slice().sort((a, b) => {
    const aPinned = pinnedSet.has(a.id) ? pinned.indexOf(a.id) : -1;
    const bPinned = pinnedSet.has(b.id) ? pinned.indexOf(b.id) : -1;
    if (aPinned !== -1 && bPinned !== -1) return aPinned - bPinned;
    if (aPinned !== -1) return -1;
    if (bPinned !== -1) return 1;
    return _lastActiveMs(b) - _lastActiveMs(a);
  });

  const now = new Date();
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (!filterText) _renderLandingRecents(sessionsToRender, todayStart);
  const grouped = new Map(SESSION_GROUPS.map(([key]) => [key, []]));
  sessionsToRender.forEach(s => grouped.get(_sessionGroup(s, pinnedSet, todayStart)).push(s));
  // Search results stay fully visible so a match is never hidden in a folded group.
  const collapsed = filterText ? [] : _getCollapsedGroups();

  const renderItem = (s) => {
    const sid = s.id || '';
    const isStreamingHere = streamingSessions.indexOf(sid) !== -1;
    const activeClass = sid === state.activeSessionId ? 'active' : '';
    const pinnedClass = _isPinned(sid) ? 'pinned' : '';
    const title = escapeHtml(s.title || 'New chat');
    return '<div class="session-item ' + activeClass + ' ' + pinnedClass + '" data-sid="' + sid + '">' +
      '<div class="session-item-left">' +
        '<span class="session-pin" data-sid="' + sid + '" title="Pin/Unpin">' + (_isPinned(sid) ? '&#9733;' : '&#9734;') + '</span>' +
        '<span class="session-title">' + title + '</span>' +
      '</div>' +
      '<div class="session-item-right">' +
        (isStreamingHere ? '<span class="session-streaming" title="Streaming...">...</span>' : '') +
        '<span class="session-time">' + _formatSessionTime(_lastActiveMs(s), todayStart) + '</span>' +
        '<span class="session-delete" data-sid="' + sid + '" title="Delete" aria-label="Delete">&times;</span>' +
      '</div>' +
    '</div>';
  };

  try {
    el.innerHTML = SESSION_GROUPS.map(([key, label]) => {
      const items = grouped.get(key);
      if (!items.length) return '';
      const isCollapsed = collapsed.indexOf(key) !== -1;
      return '<div class="session-group' + (isCollapsed ? ' collapsed' : '') + '">' +
        '<button type="button" class="session-group-header" data-group="' + key + '" aria-expanded="' + !isCollapsed + '">' +
          '<span class="session-group-chevron">' + (isCollapsed ? '&#9656;' : '&#9662;') + '</span>' +
          '<span>' + label + '</span>' +
          '<span class="session-group-count">' + items.length + '</span>' +
        '</button>' +
        (isCollapsed ? '' : items.map(renderItem).join('')) +
      '</div>';
    }).join('');

    el.querySelectorAll('.session-group-header').forEach(btn => {
      btn.addEventListener('click', function() {
        _toggleGroup(this.dataset.group);
        renderSessions($('sidebar-search').value);
      });
    });

    el.querySelectorAll('.session-item').forEach(item => {
      item.addEventListener('click', function(e) {
        if (e.target.closest('.session-delete') || e.target.closest('.session-pin')) return;
        selectSession(this.dataset.sid);
      });
    });
    el.querySelectorAll('.session-delete').forEach(btn => {
      btn.addEventListener('click', function(e) {
        e.stopPropagation();
        deleteSession(this.dataset.sid);
      });
    });
    el.querySelectorAll('.session-pin').forEach(btn => {
      btn.addEventListener('click', function(e) {
        e.stopPropagation();
        const sid = this.dataset.sid;
        const nowPinned = _togglePin(sid);
        this.innerHTML = nowPinned ? '&#9733;' : '&#9734;';
        this.closest('.session-item').classList.toggle('pinned', nowPinned);
        renderSessions($('sidebar-search').value);
      });
    });
  } catch (e) {
    console.error('renderSessions error:', e);
    el.innerHTML = '<div class="empty-state">Error loading sessions</div>';
  }
}

// The landing page offers the latest non-scheduled chats as quick resume cards.
function _renderLandingRecents(sessions, todayStart) {
  const host = $('landing-recents');
  if (!host) return;
  const recent = sessions.filter(s => s.source !== 'cron')
    .sort((a, b) => _lastActiveMs(b) - _lastActiveMs(a)).slice(0, 3);
  host.innerHTML = recent.length ? '<div class="landing-recents-label">最近のチャット</div>' +
    recent.map(s => '<button type="button" class="landing-recent" data-sid="' + escapeHtml(s.id || '') + '">' +
      '<span class="landing-recent-title">' + escapeHtml(s.title || 'New chat') + '</span>' +
      '<span class="landing-recent-time">' + _formatSessionTime(_lastActiveMs(s), todayStart) + '</span>' +
    '</button>').join('') : '';
  host.querySelectorAll('.landing-recent').forEach(btn => {
    btn.addEventListener('click', () => selectSession(btn.dataset.sid));
  });
}

export function filterSessions(text) {
  renderSessions(text);
}

export function createSession() {
  if (document.body.classList.contains('session-split-open') &&
      document.body.dataset.activePane === 'right') {
    openLandingInSplit();
    return;
  }
  // Leaving a streaming session for a new chat is navigation, not an explicit
  // stop. Detach this browser while keeping the server-side stream running so
  // it can be resumed when the session is opened again.
  const currentId = state.activeSessionId;
  if (currentId && state.streamingSessions.has(currentId)) {
    streamClient.disconnect(currentId);
  }
  state.dispatch({ type: 'SET_ACTIVE_SESSION', payload: null });
  if (!document.body.classList.contains('split-pane-mode')) {
    localStorage.removeItem('activeSessionId');
  }
  history.replaceState(null, '', '#');
  // Reset landing loading overlay if active
  setLandingLoading(false);
  resetSessionModelSelection();
  document.dispatchEvent(new CustomEvent('show-landing'));
  closeSidebar();
}

export async function selectSession(id) {
  if (document.body.classList.contains('session-split-open') &&
      document.body.dataset.activePane === 'right') {
    openSessionInSplit(id);
    return;
  }
  if (id === state.activeSessionId) {
    closeSidebar();
    return;
  }
  // If the current session is streaming, disconnect its WebSocket without
  // sending interrupt so the server-side SSE continues. We will resume via
  // differential sync when the user switches back.
  const currentId = state.activeSessionId;
  if (currentId && state.streamingSessions.has(currentId)) {
    streamClient.disconnect(currentId);
  }
  state.dispatch({ type: 'SET_ACTIVE_SESSION', payload: id });
  if (!document.body.classList.contains('split-pane-mode')) {
    localStorage.setItem('activeSessionId', id);
  }
  history.replaceState(null, '', '#' + id);
  await renderSessions();
  closeSidebar();
  // session-selected event is removed — store.subscribe() in app.js handles the rest
}

export async function deleteSession(id) {
  if (!confirm('Delete this chat?')) return;
  try {
    await api('DELETE', '/sessions/' + id);
    if (state.activeSessionId === id) {
      state.dispatch({ type: 'SET_ACTIVE_SESSION', payload: null });
      document.dispatchEvent(new CustomEvent('session-deleted', { detail: { id } }));
    }
    await loadSessions();
  } catch (e) {
    console.error('Failed to delete session:', e);
  }
}
