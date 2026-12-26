// Run: TEST_DOM_MODULE=/path/to/linkedom node --experimental-vm-modules scripts/test_session_list_groups.mjs
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import vm from 'node:vm';
const { parseHTML } = createRequire(import.meta.url)(process.env.TEST_DOM_MODULE || 'linkedom');

const { window, document } = parseHTML('<html><body><input id="sidebar-search" value=""><div id="session-list"></div></body></html>');
const store = new Map();
const now = new Date();
const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime() / 1000;
const sessions = [
  // API order is by start time; the list must reorder by last activity.
  { id: 'older', title: 'Older', source: 'webui', started_at: today - 1000, last_active: today - 30 * 86400 },
  { id: 'yesterday', title: 'Yesterday', source: 'webui', started_at: today - 2000, last_active: today - 3600 },
  { id: 'cron', title: 'Cron', source: 'cron', started_at: today - 3000, last_active: today + 60 },
  { id: 'today-late', title: 'Today late', source: 'webui', started_at: today - 90 * 86400, last_active: today + 7200 },
  { id: 'today-early', title: 'Today early', source: 'webui', started_at: today - 4000, last_active: today + 60 },
  { id: 'pinned-old', title: 'Pinned', source: 'webui', started_at: today - 5000, last_active: today - 90 * 86400 },
];
const calls = [];
const timers = new Map();
let nextTimer = 0;
const context = vm.createContext({ window, document, console,
  setTimeout: fn => { const id = ++nextTimer; timers.set(id, fn); return id; },
  clearTimeout: id => timers.delete(id),
  localStorage: { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: k => store.delete(k) } });
const modules = new Map();
const synthetic = (name, values) => modules.set(name, new vm.SyntheticModule(Object.keys(values), function() {
  for (const [key, value] of Object.entries(values)) this.setExport(key, value);
}, { context }));
const state = { sessions: [], streamingSessions: new Set(['x']), activeSessionId: null,
  organizer: { projects: {}, chat_projects: {}, pins: {}, pinned_chats: ['pinned-old'] },
  dispatch(action) { if (action.type === 'SET_SESSIONS') this.sessions = action.payload; } };
synthetic('utils', { $: id => document.getElementById(id), escapeHtml: s => String(s) });
synthetic('store', { state });
synthetic('api', { api: async (method, path, body) => { calls.push(method === 'GET' ? path : method + ' ' + path + (body ? ' ' + JSON.stringify(body) : '')); return { items: sessions }; } });
synthetic('stream', { streamClient: {} });
synthetic('input', { setLandingLoading() {} });
synthetic('session-model-picker', { resetSessionModelSelection() {} });
const projectCalls = [];
synthetic('organizer', { sessionKey: s => s.lineage_root_id || s.id,
  projectOf: key => state.organizer.chat_projects[key] || null,
  pinnedChats: () => state.organizer.pinned_chats,
  // Server pins are keyed by lineage root; the stub applies the toggle the way the server does.
  toggleChatPin: key => { const p = state.organizer.pinned_chats; state.organizer.pinned_chats = p.includes(key) ? p.filter(k => k !== key) : [key, ...p]; },
  renderProjectMenu: (menu, current) => { menu.innerHTML = '<button class="popover-item" data-action="assign" data-id="p9">P9</button>'; projectCalls.push(['render', current]); },
  onProjectMenu: (action, id, key) => projectCalls.push([action, id, key]) });
const sidebar = new vm.SourceTextModule(await readFile(new URL('../static/js/sidebar.js', import.meta.url), 'utf8'), { context });
await sidebar.link(name => modules.get(name));
await sidebar.evaluate();
const { loadSessions, renderSessions } = sidebar.namespace;

await loadSessions();
assert.equal(calls[0], '/sessions?limit=200');
await renderSessions('');
const list = document.getElementById('session-list');
const headers = () => [...list.querySelectorAll('.session-group-header')].map(h => h.textContent);
const rows = () => [...list.querySelectorAll('.session-item')].map(r => r.dataset.sid);
assert.deepEqual(headers(), ['▾Pinned1', '▾Today2', '▾Yesterday1', '▾Older1', '▸Scheduled1']);
assert.deepEqual(rows(), ['pinned-old', 'today-late', 'today-early', 'yesterday', 'older']);

// Expanding the folded cron group persists and shows its rows.
list.querySelector('[data-group="cron"]').dispatchEvent(new window.Event('click'));
await new Promise(resolve => setImmediate(resolve));
assert.deepEqual(JSON.parse(store.get('hermes_collapsed_session_groups')), []);
assert.equal(rows().at(-1), 'cron');

// Search ignores folded state so matches are never hidden.
store.set('hermes_collapsed_session_groups', JSON.stringify(['today']));
await renderSessions('today');
assert.deepEqual(rows(), ['today-late', 'today-early']);

// A project group sits after Pinned and claims its chats by lineage root, also after compression.
store.set('hermes_collapsed_session_groups', JSON.stringify([]));
sessions.find(s => s.id === 'yesterday').lineage_root_id = 'yesterday-root';
state.organizer = { projects: { p1: { name: 'Work' } }, chat_projects: { 'yesterday-root': 'p1', older: 'p1', 'pinned-old': 'p1' }, pins: {}, pinned_chats: ['pinned-old'] };
await renderSessions('');
assert.deepEqual(headers(), ['▾Work3', '▾Today2', '▾Scheduled1'], 'a pinned project chat stays in its project');
assert.deepEqual(rows(), ['pinned-old', 'yesterday', 'older', 'today-late', 'today-early', 'cron']);
assert(list.querySelector('[data-sid="pinned-old"] .session-pinned-mark'), 'its pin shows on the row');
state.organizer = { ...state.organizer, pinned_chats: ['yesterday-root'] };
await renderSessions('');
assert(list.querySelector('[data-sid="yesterday"] .session-pinned-mark'), 'pins follow the lineage root after compression');
state.organizer = { ...state.organizer, pinned_chats: ['pinned-old'] };

// Status dots: first run treats every chat as read; later activity elsewhere is unread.
state.organizer = { projects: {}, chat_projects: {}, pins: {}, pinned_chats: ['pinned-old'] };
state.streamingSessions = new Set();
assert.equal(list.querySelectorAll('.session-status[data-status]').length, 0, 'baseline is read');
const seen = JSON.parse(store.get('hermes_session_seen'));
assert.equal(seen['today-late'], today + 7200);
sessions.find(s => s.id === 'today-late').last_active = today + 7300;
sessions.push({ id: 'fresh', title: 'Fresh', source: 'telegram', started_at: today + 7400, last_active: today + 7400 });
state.streamingSessions = new Set(['today-early', 'yesterday']);
state.activeSessionId = 'today-early';
await loadSessions(); await renderSessions('');
const statusOf = sid => list.querySelector('[data-sid="' + sid + '"] .session-status').dataset.status;
assert.equal(statusOf('today-early'), 'running', 'the open chat streaming here');
assert.equal(statusOf('yesterday'), undefined, 'a chat this browser only detached from is not running');
state.activeSessionId = null;
await renderSessions('');
assert.equal(statusOf('today-late'), 'unread');
assert.equal(statusOf('fresh'), 'unread', 'a chat never seen is unread');
state.activeSessionId = 'today-late';
await renderSessions('');
assert.equal(statusOf('today-late'), undefined, 'the open chat is read');
assert.equal(JSON.parse(store.get('hermes_session_seen'))['today-late'], today + 7300);

// Row actions live in one ⋯ menu: rename, pin, delete.
assert.equal(list.querySelectorAll('.session-pin, .session-delete').length, 0);
const openMenu = sid => list.querySelector('.session-menu-btn[data-sid="' + sid + '"]').dispatchEvent(new window.Event('click'));
const menuItems = () => [...document.querySelectorAll('#session-menu .popover-item')].map(b => b.textContent);
openMenu('fresh');
assert.deepEqual(menuItems(), ['名前を変更', 'ピン留め', 'プロジェクトに追加 ›', '削除']);
// Project assignment for any chat: the same popover swaps to the project list, keyed by lineage root.
document.querySelector('#session-menu [data-action="project"]').dispatchEvent(new window.Event('click', { bubbles: true }));
assert(!document.getElementById('session-menu').hidden, 'stays open on the project step');
assert.deepEqual(projectCalls.at(-1), ['render', null], 'renders with the chat\'s current project');
document.querySelector('#session-menu [data-action="assign"]').dispatchEvent(new window.Event('click', { bubbles: true }));
assert.deepEqual(projectCalls.at(-1), ['assign', 'p9', 'fresh']);
assert(document.getElementById('session-menu').hidden);
assert(!calls.some(c => c.startsWith('DELETE')), 'project actions never reach session delete');
openMenu('fresh');
context.prompt = (message, value) => { context.prompted = [message, value]; return ' Renamed '; };
document.querySelector('#session-menu [data-action="rename"]').dispatchEvent(new window.Event('click', { bubbles: true }));
await new Promise(resolve => setImmediate(resolve));
assert.deepEqual(context.prompted, ['チャットの名前', 'Fresh']);
assert.deepEqual(calls.at(-1), 'PATCH /sessions/fresh {"title":"Renamed"}');
assert(document.getElementById('session-menu').hidden, 'menu closes after a pick');
openMenu('fresh');
document.querySelector('#session-menu [data-action="pin"]').dispatchEvent(new window.Event('click', { bubbles: true }));
assert.deepEqual(state.organizer.pinned_chats, ['fresh', 'pinned-old']);
assert.equal(store.get('hermes_pinned_sessions'), undefined, 'pins no longer live in the browser');
openMenu('fresh');
assert.deepEqual(menuItems(), ['名前を変更', 'ピン留めを外す', 'プロジェクトに追加 ›', '削除']);
context.confirm = () => true;
document.querySelector('#session-menu [data-action="delete"]').dispatchEvent(new window.Event('click', { bubbles: true }));
await new Promise(resolve => setImmediate(resolve));
assert(calls.includes('DELETE /sessions/fresh'));

// A chat waiting for an answer leads the list, out of its project and any folded group.
const sockets = [];
Object.assign(context, { location: { protocol: 'http:', host: 'x' }, setInterval() {}, WebSocket: class { constructor() { sockets.push(this); } } });
state.organizer = { projects: { p1: { name: 'Work' } }, chat_projects: { older: 'p1' }, pins: {}, pinned_chats: [] };
store.set('hermes_collapsed_session_groups', JSON.stringify(['project:p1']));
sidebar.namespace.initSessionStatus();
sockets[0].onmessage({ data: JSON.stringify({ streaming: ['older'], asking: ['older'] }) });
assert.equal(headers()[0], '▾返答待ち1');
assert.equal(rows()[0], 'older');
sockets[0].onmessage({ data: JSON.stringify({ streaming: ['older'], asking: [] }) });
assert.equal(headers()[0], '▸Work1', 'back in its group once answered');
console.log('session list groups: ok');
