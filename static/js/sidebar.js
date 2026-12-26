// ============================================================================
// SIDEBAR & SESSIONS
// ============================================================================
import { $, escapeHtml } from 'utils';
import { state } from 'store';
import { api } from 'api';
import { streamClient } from 'stream';
import { setLandingLoading } from 'input';
import { resetSessionModelSelection } from 'session-model-picker';
import { sessionKey, projectOf, renderProjectMenu, onProjectMenu, pinnedChats, toggleChatPin } from 'organizer';

const LS_KEY_PROFILE_FILTER = 'hermes_profile_filter';
const LS_KEY_COLLAPSED_GROUPS = 'hermes_collapsed_session_groups';
// Per chat, the last_active the user has seen; newer activity elsewhere is unread.
const LS_KEY_SEEN = 'hermes_session_seen';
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

// Absent map = first run: treat every existing chat as read.
function _syncSeen(sessions) {
  let seen = null;
  try { seen = JSON.parse(localStorage.getItem(LS_KEY_SEEN)); } catch (e) {}
  let changed = !seen || typeof seen !== 'object';
  if (changed) {
    seen = {};
    sessions.forEach(s => { seen[s.id] = s.last_active || 0; });
  }
  const active = sessions.find(s => s.id === state.activeSessionId);
  if (active && (seen[active.id] ?? -1) < (active.last_active || 0)) {
    seen[active.id] = active.last_active || 0;
    changed = true;
  }
  if (changed && sessions.length) {
    try { localStorage.setItem(LS_KEY_SEEN, JSON.stringify(seen)); } catch (e) {}
  }
  return seen;
}

function _lastActiveMs(s) {
  return (s.last_active || s.started_at || 0) * 1000;
}

function _sessionGroup(s, pinnedSet, todayStart) {
  // A pinned chat stays in its project, at the top of that group.
  const project = projectOf(sessionKey(s));
  if (project) return 'project:' + project;
  if (pinnedSet.has(sessionKey(s))) return 'pinned';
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

export async function restoreSessionSplit() {
  if (window.self !== window.top || window.innerWidth <= 768) return;
  let storedValue = null;
  try { storedValue = localStorage.getItem(LS_KEY_SPLIT_VIEW); } catch (e) {}
  if (!storedValue) return;
  if (storedValue === 'landing') {
    openLandingInSplit(true);
    return;
  }
  const exists = state.sessions.some(s => (s.id || s.session_id) === storedValue) || await adoptSession(storedValue);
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
    const items = data.items || [];
    const ids = new Set(items.map(s => s.id));
    const kept = state.sessions.filter(s => _adopted.has(s.id) && !ids.has(s.id));
    state.dispatch({ type: 'SET_SESSIONS', payload: items.concat(kept) });
  } catch (e) {
    console.error('Failed to load sessions:', e);
    // A failed background refresh keeps the list it already has.
    if (!state.sessions.length) state.dispatch({ type: 'SET_SESSIONS', payload: [] });
  }
}

// Runs started from any browser, pushed by the WebUI server on start and end.
let _serverStreaming = new Set();
const _rerender = () => renderSessions($('sidebar-search')?.value || '');

// Chats whose messages match the sidebar search, found by the API's full-text search.
// Matches outside the loaded list are fetched on their own so old chats show up too.
let _contentQuery = '', _contentIds = new Set(), _contentExtra = [], _contentTimer = null;

function _searchContent(query) {
  if (query === _contentQuery) return;
  _contentQuery = query;
  _contentIds = new Set();
  _contentExtra = [];
  clearTimeout(_contentTimer);
  // A word under 3 characters misses the trigram index and scans every message (about 20 s).
  if (!query || query.split(/\s+/).some(word => word.length < 3)) return;
  _contentTimer = setTimeout(async () => {
    try {
      const data = await api('GET', '/sessions/search?limit=200&q=' + encodeURIComponent(query));
      // Subagent runs are not chats; the list leaves them out too.
      const ids = [...new Set((data.results || []).filter(r => r.source !== 'subagent').map(r => r.session_id))];
      const known = new Set(state.sessions.map(s => s.id));
      const extra = await Promise.all(ids.filter(id => !known.has(id)).slice(0, 50).map(id =>
        api('GET', '/sessions/' + encodeURIComponent(id)).then(d => d.session, () => null)));
      if (query !== _contentQuery) return;
      _contentIds = new Set(ids);
      _contentExtra = extra.filter(Boolean);
      _rerender();
    } catch (e) {
      console.error('Session content search failed:', e);
    }
  }, 300);
}

// An old chat found by content search joins the list once used, so the header and menus know it.
// It stays through list refreshes until the page reloads.
const _adopted = new Set();
function _adoptContentMatch(sid) {
  const extra = _contentExtra.find(s => s.id === sid);
  if (!extra) return;
  _adopted.add(sid);
  if (!state.sessions.some(s => s.id === sid)) {
    state.dispatch({ type: 'SET_SESSIONS', payload: [...state.sessions, extra] });
  }
}

// Open a chat the list leaves out: a subagent's, or one older than the list. Returns the session, or null.
export async function adoptSession(id) {
  try {
    const response = await fetch('/api/sessions/' + encodeURIComponent(id), { cache: 'no-store' });
    const session = response.ok ? (await response.json()).session : null;
    if (!session) return null;
    if (session.subagent && (!session.title || session.title.startsWith('Subagent: '))) {
      session.title = session.subagent.goal.split('\n')[0].slice(0, 80) || '子エージェント';
    }
    _adopted.add(id);
    state.dispatch({ type: 'SET_SESSIONS', payload: state.sessions.some(s => s.id === id)
      ? state.sessions.map(s => s.id === id ? { ...s, ...session } : s) : [...state.sessions, session] });
    return session;
  } catch (e) {
    return null;
  }
}

export function initSessionStatus() {
  if (window.self !== window.top) return;  // The split pane shares the top window's sidebar.
  let socket = null, retry = null, backoff = 1000;
  const connect = () => {
    clearTimeout(retry);
    if (socket || document.hidden) return;
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = socket = new WebSocket(proto + '//' + location.host + '/ws/sessions');
    ws.onmessage = (event) => {
      backoff = 1000;
      let next;
      try { next = new Set(JSON.parse(event.data).streaming || []); } catch (e) { return; }
      const finished = [..._serverStreaming].some(id => !next.has(id));
      _serverStreaming = next;
      // A finished run moved last_active: refetch so it can turn unread.
      if (finished) loadSessions(); else _rerender();
    };
    ws.onclose = () => {
      if (socket !== ws) return;
      socket = null;
      if (!document.hidden) retry = setTimeout(connect, backoff);
      backoff = Math.min(backoff * 2, 30000);
    };
  };
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { const ws = socket; socket = null; ws?.close(); return; }
    connect();
    loadSessions();
  });
  // Chats from other surfaces (cron, messaging) only show up in the list itself.
  setInterval(() => { if (!document.hidden) loadSessions(); }, 60000);
  window.addEventListener('storage', (e) => {
    if (e.key === LS_KEY_SEEN) _rerender();
  });
  connect();
}

export async function setSessionTitle(id, title) {
  try {
    const data = await api('PATCH', '/sessions/' + encodeURIComponent(id), { title });
    const saved = data?.session?.title || title;
    state.dispatch({ type: 'SET_SESSIONS', payload: state.sessions.map(s => s.id === id ? { ...s, title: saved } : s) });
  } catch (err) {
    let reason = err.message;
    try { reason = JSON.parse(err.message).error || reason; } catch (_) {}
    alert('名前を変更できませんでした: ' + reason);
  }
}

let _menuSid = null;

function _closeMenu() {
  const menu = $('session-menu');
  if (!menu || menu.hidden) return;
  menu.hidden = true;
  _menuSid = null;
  document.querySelectorAll('.session-menu-btn[aria-expanded="true"]').forEach(b => b.setAttribute('aria-expanded', 'false'));
}

function _onMenu(action, sid) {
  const session = state.sessions.find(s => s.id === sid);
  if (!session) return;
  if (action === 'rename') {
    const title = prompt('チャットの名前', session.title || '')?.trim();
    if (title && title !== session.title) setSessionTitle(sid, title);
  } else if (action === 'pin') {
    toggleChatPin(sessionKey(session));
  } else if (action === 'delete') {
    deleteSession(sid);
  }
}

// The ⋯ menu swaps in the project list for that chat instead of stacking a second popover.
function _showProjectMenu(menu, sid) {
  const session = state.sessions.find(s => s.id === sid);
  if (!session) return _closeMenu();
  menu.dataset.mode = 'project';
  renderProjectMenu(menu, projectOf(sessionKey(session)));
  menu.style.left = Math.max(8, Math.min(parseFloat(menu.style.left) || 8, window.innerWidth - menu.offsetWidth - 8)) + 'px';
  menu.querySelector('.popover-item')?.focus();
}

function _menuElement() {
  let menu = $('session-menu');
  if (menu) return menu;
  menu = document.createElement('div');
  menu.id = 'session-menu';
  menu.className = 'header-popover';
  menu.setAttribute('role', 'menu');
  menu.setAttribute('aria-label', 'チャットの操作');
  menu.hidden = true;
  document.body.appendChild(menu);
  menu.addEventListener('click', (e) => {
    const item = e.target.closest('.popover-item');
    if (!item) return;
    const sid = _menuSid;
    if (menu.dataset.mode !== 'project' && item.dataset.action === 'project') {
      e.stopPropagation();  // The clicked item is replaced; the outside-click check would close the menu.
      return _showProjectMenu(menu, sid);
    }
    const session = state.sessions.find(s => s.id === sid);
    const projectMode = menu.dataset.mode === 'project';
    _closeMenu();
    if (projectMode) { if (session) onProjectMenu(item.dataset.action, item.dataset.id, sessionKey(session)); }
    else _onMenu(item.dataset.action, sid);
  });
  document.addEventListener('click', (e) => {
    if (!menu.contains(e.target) && !e.target.closest('.session-menu-btn')) _closeMenu();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || menu.hidden) return;
    const sid = _menuSid;
    _closeMenu();
    document.querySelector('.session-menu-btn[data-sid="' + CSS.escape(sid) + '"]')?.focus();
  });
  $('session-list')?.addEventListener('scroll', _closeMenu, { passive: true });
  window.addEventListener('resize', _closeMenu);
  return menu;
}

function _openMenu(btn) {
  const sid = btn.dataset.sid;
  const menu = _menuElement();
  if (!menu.hidden && _menuSid === sid) return _closeMenu();
  _closeMenu();
  _menuSid = sid;
  delete menu.dataset.mode;
  const item = (action, label, cls = '') =>
    '<button type="button" class="popover-item ' + cls + '" role="menuitem" data-action="' + action + '"><span>' + label + '</span></button>';
  const session = state.sessions.find(s => s.id === sid);
  const project = session && state.organizer.projects[projectOf(sessionKey(session))];
  menu.innerHTML = item('rename', '名前を変更') +
    item('pin', session && pinnedChats().includes(sessionKey(session)) ? 'ピン留めを外す' : 'ピン留め') +
    item('project', project ? 'プロジェクト: ' + escapeHtml(project.name) + ' ›' : 'プロジェクトに追加 ›') +
    '<div class="popover-sep"></div>' + item('delete', '削除', 'danger');
  menu.hidden = false;
  const r = btn.getBoundingClientRect();
  const w = menu.offsetWidth, h = menu.offsetHeight;
  menu.style.left = Math.max(8, Math.min(r.right - w, window.innerWidth - w - 8)) + 'px';
  menu.style.top = (r.bottom + 4 + h > window.innerHeight - 8 ? Math.max(8, r.top - 4 - h) : r.bottom + 4) + 'px';
  btn.setAttribute('aria-expanded', 'true');
  menu.querySelector('.popover-item').focus();
}

export async function renderSessions(filterText = $('sidebar-search')?.value || '') {
  const el = $('session-list');
  if (!el) return;
  let sessionsToRender = (state.sessions || []).filter(s => s.source !== 'subagent'); // reached from the parent chat

  // Text filter: title here, message content once the API search returns.
  const query = (filterText || '').trim();
  _searchContent(query);
  if (query) {
    const lower = query.toLowerCase();
    const known = new Set(sessionsToRender.map(s => s.id));
    sessionsToRender = sessionsToRender.concat(_contentExtra.filter(s => !known.has(s.id))).filter(s =>
      (s.title || 'New chat').toLowerCase().includes(lower) || _contentIds.has(s.id)
    );
  }

  // Profile filter
  if (_activeProfileFilter) {
    sessionsToRender = sessionsToRender.filter(s =>
      (s.profile || 'default') === _activeProfileFilter
    );
  }

  const seen = _syncSeen(state.sessions || []);
  if (!sessionsToRender.length) {
    el.innerHTML = '<div class="empty-state">No chats</div>';
    return;
  }

  // The client set keeps chats this browser merely detached from; only the open one is current.
  const running = new Set(_serverStreaming);
  if (state.streamingSessions.has(state.activeSessionId)) running.add(state.activeSessionId);

  const pinned = pinnedChats();
  const pinnedSet = new Set(pinned);
  sessionsToRender = sessionsToRender.slice().sort((a, b) => {
    const aPinned = pinned.indexOf(sessionKey(a));
    const bPinned = pinned.indexOf(sessionKey(b));
    if (aPinned !== -1 && bPinned !== -1) return aPinned - bPinned;
    if (aPinned !== -1) return -1;
    if (bPinned !== -1) return 1;
    return _lastActiveMs(b) - _lastActiveMs(a);
  });

  const now = new Date();
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  // Project groups sit between Pinned and the date groups, by name.
  const projectGroups = Object.entries(state.organizer.projects)
    .sort((a, b) => a[1].name.localeCompare(b[1].name, 'ja'))
    .map(([id, p]) => ['project:' + id, p.name]);
  const groups = [SESSION_GROUPS[0], ...projectGroups, ...SESSION_GROUPS.slice(1)];
  const grouped = new Map(groups.map(([key]) => [key, []]));
  sessionsToRender.forEach(s => grouped.get(_sessionGroup(s, pinnedSet, todayStart)).push(s));
  // Search results stay fully visible so a match is never hidden in a folded group.
  const collapsed = filterText ? [] : _getCollapsedGroups();

  const renderItem = (s) => {
    const sid = s.id || '';
    const isActive = sid === state.activeSessionId;
    const status = running.has(sid) ? 'running'
      : !isActive && (s.last_active || 0) > (seen[sid] ?? -1) ? 'unread' : '';
    const statusLabel = { running: '実行中', unread: '未読' }[status];
    const title = escapeHtml(s.title || 'New chat');
    return '<div class="session-item ' + (isActive ? 'active' : '') + ' ' + status + '" data-sid="' + sid + '">' +
      '<div class="session-item-left">' +
        '<span class="session-status"' + (status ? ' data-status="' + status + '" title="' + statusLabel + '" role="img" aria-label="' + statusLabel + '"' : '') + '></span>' +
        '<span class="session-title">' + title + '</span>' +
      '</div>' +
      '<div class="session-item-right">' +
        (pinnedSet.has(sessionKey(s)) && projectOf(sessionKey(s)) ? '<svg class="session-pinned-mark" width="12" height="12" viewBox="0 0 24 24" fill="currentColor" role="img" aria-label="ピン留め"><path d="M12 17v5" stroke="currentColor" stroke-width="2"></path><path d="M9 10.8V4h6v6.8l3 3.2v2H6v-2z"></path></svg>' : '') +
        '<span class="session-time">' + _formatSessionTime(_lastActiveMs(s), todayStart) + '</span>' +
        '<button type="button" class="session-menu-btn" data-sid="' + sid + '" title="チャットの操作" aria-label="チャットの操作" aria-haspopup="menu" aria-expanded="' + (_menuSid === sid) + '">' +
          '<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="1.8"></circle><circle cx="12" cy="12" r="1.8"></circle><circle cx="19" cy="12" r="1.8"></circle></svg>' +
        '</button>' +
      '</div>' +
    '</div>';
  };

  try {
    el.innerHTML = groups.map(([key, label]) => {
      const items = grouped.get(key);
      if (!items.length) return '';
      const isCollapsed = collapsed.indexOf(key) !== -1;
      const isProject = key.startsWith('project:');
      return '<div class="session-group' + (isCollapsed ? ' collapsed' : '') + (isProject ? ' project-group' : '') + '">' +
        '<button type="button" class="session-group-header" data-group="' + escapeHtml(key) + '" aria-expanded="' + !isCollapsed + '">' +
          '<span class="session-group-chevron">' + (isCollapsed ? '&#9656;' : '&#9662;') + '</span>' +
          '<span>' + escapeHtml(label) + '</span>' +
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
        if (e.target.closest('.session-menu-btn')) return;
        _adoptContentMatch(this.dataset.sid);
        selectSession(this.dataset.sid);
      });
    });
    el.querySelectorAll('.session-menu-btn').forEach(btn => {
      btn.addEventListener('click', function(e) {
        e.stopPropagation();
        // Adopting re-renders the list, so look the button up again.
        const sid = this.dataset.sid;
        _adoptContentMatch(sid);
        _openMenu(el.querySelector('.session-menu-btn[data-sid="' + sid + '"]'));
      });
    });
  } catch (e) {
    console.error('renderSessions error:', e);
    el.innerHTML = '<div class="empty-state">Error loading sessions</div>';
  }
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
  showNewChat();
}

export function showNewChat() {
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
  if (!state.sessions.some(s => s.id === id)) await adoptSession(id);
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
  if (!confirm('このチャットを削除しますか？')) return;
  try {
    await api('DELETE', '/sessions/' + id);
    _contentExtra = _contentExtra.filter(s => s.id !== id);
    _contentIds.delete(id);
    _adopted.delete(id);
    if (state.activeSessionId === id) {
      state.dispatch({ type: 'SET_ACTIVE_SESSION', payload: null });
      document.dispatchEvent(new CustomEvent('session-deleted', { detail: { id } }));
    }
    await loadSessions();
  } catch (e) {
    console.error('Failed to delete session:', e);
  }
}
