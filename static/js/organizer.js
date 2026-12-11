// ============================================================================
// ORGANIZER — projects and message pins, stored by the WebUI server
// ============================================================================
// Both are keyed by a chat's lineage root id, which survives compression.
import { $, escapeHtml } from 'utils';
import { state } from 'store';
import { api } from 'api';

export const sessionKey = s => s.lineage_root_id || s.id;

export function chatKey(sessionId) {
  const session = state.sessions.find(s => s.id === sessionId);
  return session ? sessionKey(session) : sessionId;
}

export const projectOf = key => state.organizer.chat_projects[key] || null;
export const pinsOf = key => state.organizer.pins[key] || {};
export const pinnedChats = () => state.organizer.pinned_chats || [];

async function update(method, path, body) {
  try {
    state.dispatch({ type: 'SET_ORGANIZER', payload: await api(method, '/webui' + path, body) });
  } catch (e) {
    console.error('Organizer update failed:', e);
  }
}

export const loadOrganizer = () => update('GET', '/organizer');

const chatPath = key => '/chats/' + encodeURIComponent(key);

export const toggleChatPin = key =>
  update(pinnedChats().includes(key) ? 'DELETE' : 'PUT', chatPath(key) + '/pin');
export const setChatProject = (key, projectId) =>
  update('PUT', chatPath(key) + '/project', { project_id: projectId || null });

// Chat pins used to live in each browser's localStorage (by session id); hand them to the server once.
const LEGACY_PINS = 'hermes_pinned_sessions';
export async function migrateLocalChatPins() {
  let ids = [];
  try { ids = JSON.parse(localStorage.getItem(LEGACY_PINS)) || []; } catch (e) {}
  if (!Array.isArray(ids) || !ids.length) return;
  const keys = ids.map(id => { const s = state.sessions.find(x => x.id === id); return s ? sessionKey(s) : id; });
  try {
    state.dispatch({ type: 'SET_ORGANIZER', payload: await api('POST', '/webui/pinned-chats', { chat_ids: keys }) });
    localStorage.removeItem(LEGACY_PINS);
  } catch (e) {
    console.error('Pin migration failed:', e);
  }
}

export function togglePin(messageId, excerpt) {
  const key = chatKey(state.activeSessionId);
  const path = chatPath(key) + '/pins/' + messageId;
  return pinsOf(key)[messageId] ? update('DELETE', path) : update('PUT', path, { excerpt });
}

function syncPinButtons() {
  const pins = pinsOf(chatKey(state.activeSessionId));
  document.querySelectorAll('#chat-messages .pin-btn').forEach(btn => {
    const pinned = !!pins[btn.dataset.messageId];
    btn.classList.toggle('pinned', pinned);
    btn.setAttribute('aria-pressed', String(pinned));
  });
}

function syncProjectButton() {
  const btn = $('project-btn');
  if (!btn) return;
  // A breadcrumb before the title, only for chats in a project; the sidebar ⋯ menu adds one.
  const project = state.organizer.projects[projectOf(chatKey(state.activeSessionId))];
  btn.hidden = !project;
  $('project-btn-label').textContent = project ? project.name : '';
  btn.title = project ? 'プロジェクト: ' + project.name : '';
}

// current: the chat's project id (or the landing view's pending choice); manage adds rename/delete.
export function renderProjectMenu(menu, current, manage = true) {
  const projects = Object.entries(state.organizer.projects)
    .sort((a, b) => a[1].name.localeCompare(b[1].name, 'ja'));
  const item = (action, label, id, active) =>
    '<button type="button" role="menuitemradio" class="popover-item' + (active ? ' active' : '') +
    '" data-action="' + action + '" data-id="' + escapeHtml(id || '') + '" aria-checked="' + !!active + '">' +
    '<span class="popover-check" aria-hidden="true">✓</span><span>' + label + '</span></button>';
  menu.innerHTML = item('assign', 'プロジェクトなし', '', !current) +
    projects.map(([id, p]) => item('assign', escapeHtml(p.name), id, id === current)).join('') +
    '<div class="popover-sep" role="separator"></div>' +
    item('create', '新しいプロジェクト…') +
    (current && manage ? item('rename', 'プロジェクト名を変更…') + item('delete', 'このプロジェクトを削除…') : '');
}

export async function onProjectMenu(action, id, key) {
  const current = projectOf(key);
  const name = current ? state.organizer.projects[current].name : '';
  if (action === 'assign') return setChatProject(key, id);
  if (action === 'create') {
    const input = prompt('新しいプロジェクトの名前（このセッションを追加します）', '');
    if (input && input.trim()) return update('POST', '/projects', { name: input.trim(), chat_id: key });
  }
  if (action === 'rename') {
    const input = prompt('プロジェクト名', name);
    if (input && input.trim() && input.trim() !== name) {
      return update('PATCH', '/projects/' + current, { name: input.trim() });
    }
  }
  if (action === 'delete' && confirm('プロジェクト「' + name + '」を削除しますか？\nセッションは削除されません。')) {
    return update('DELETE', '/projects/' + current);
  }
}

// A new chat can be filed before it exists: the landing chip holds the choice until the
// session is created, then assigns it. Only this window's landing view uses it.
let _pendingProject = null;

function syncLandingChip() {
  const label = $('landing-project-label');
  if (!label) return;
  if (_pendingProject && !state.organizer.projects[_pendingProject]) _pendingProject = null;
  label.textContent = _pendingProject ? state.organizer.projects[_pendingProject].name : 'プロジェクトなし';
  $('landing-project-trigger').classList.toggle('active', !!_pendingProject);
}

async function onLandingProjectMenu(action, id) {
  if (action === 'assign') _pendingProject = id || null;
  if (action === 'create') {
    const name = prompt('新しいプロジェクトの名前（このチャットを追加します）', '')?.trim();
    if (!name) return;
    const before = new Set(Object.keys(state.organizer.projects));
    await update('POST', '/projects', { name });
    _pendingProject = Object.keys(state.organizer.projects).find(pid => !before.has(pid)) || null;
  }
  syncLandingChip();
}

function initLandingProject() {
  const btn = $('landing-project-trigger');
  const menu = $('landing-project-menu');
  if (!btn || !menu) return;
  document.body.appendChild(menu);  // #landing-view is a containing block for fixed descendants.
  const close = () => { menu.hidden = true; btn.setAttribute('aria-expanded', 'false'); };
  btn.addEventListener('click', e => {
    e.stopPropagation();
    if (!menu.hidden) return close();
    renderProjectMenu(menu, _pendingProject, false);
    menu.hidden = false;
    const r = btn.getBoundingClientRect();
    menu.style.left = Math.max(8, Math.min(r.left, window.innerWidth - menu.offsetWidth - 8)) + 'px';
    menu.style.top = (r.bottom + 6) + 'px';
    btn.setAttribute('aria-expanded', 'true');
    menu.querySelector('.popover-item')?.focus();
  });
  menu.addEventListener('click', e => {
    const item = e.target.closest('.popover-item');
    if (!item) return;
    close();
    onLandingProjectMenu(item.dataset.action, item.dataset.id);
  });
  document.addEventListener('click', e => { if (!menu.hidden && !menu.contains(e.target)) close(); });
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && !menu.hidden) { close(); btn.focus(); } });
  document.addEventListener('session-created', e => {
    const session = e.detail?.session;
    if (!session || !_pendingProject) return;
    const project = _pendingProject;
    _pendingProject = null;
    syncLandingChip();
    setChatProject(sessionKey(session), project);
  });
  syncLandingChip();
}

export function initOrganizer() {
  const btn = $('project-btn');
  const menu = $('project-menu');
  const close = () => { menu.hidden = true; btn.setAttribute('aria-expanded', 'false'); };
  btn.addEventListener('click', () => {
    if (!menu.hidden) return close();
    renderProjectMenu(menu, projectOf(chatKey(state.activeSessionId)));
    menu.hidden = false;
    btn.setAttribute('aria-expanded', 'true');
    menu.querySelector('.popover-item')?.focus();
  });
  menu.addEventListener('click', e => {
    const item = e.target.closest('.popover-item');
    if (!item) return;
    close();
    onProjectMenu(item.dataset.action, item.dataset.id, chatKey(state.activeSessionId));
  });
  document.addEventListener('click', e => {
    if (!menu.hidden && !menu.contains(e.target) && !btn.contains(e.target)) close();
  });
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && !menu.hidden) { close(); btn.focus(); } });

  state.subscribe((prev, next) => {
    if (prev.organizer !== next.organizer || prev.activeSessionId !== next.activeSessionId ||
        prev.sessions !== next.sessions) {
      syncProjectButton();
      syncPinButtons();
      syncLandingChip();
    }
    if (prev.activeSessionId !== next.activeSessionId) close();
  });
  initLandingProject();
  // Another device or split pane may have changed the organizer meanwhile.
  window.addEventListener('focus', loadOrganizer);
  loadOrganizer();
}
