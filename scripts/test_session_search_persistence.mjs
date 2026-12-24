// Run: TEST_DOM_MODULE=/path/to/linkedom node --experimental-vm-modules scripts/test_session_search_persistence.mjs
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import vm from 'node:vm';
const { parseHTML } = createRequire(import.meta.url)(process.env.TEST_DOM_MODULE || 'linkedom');

const { window, document } = parseHTML('<html><body><input id="sidebar-search" value=""><div id="session-list"></div></body></html>');
const search = document.getElementById('sidebar-search');
const list = document.getElementById('session-list');
const storage = new Map();
const sessions = [
  { id: 'title-match', title: 'Needle title', source: 'webui', started_at: 100, last_active: 100 },
  { id: 'other', title: 'Other', source: 'webui', started_at: 200, last_active: 200 },
];
const contentMatch = { id: 'content-match', title: 'Content only', source: 'webui', started_at: 300, last_active: 300 };
const calls = [];
const timers = new Map();
let nextTimer = 0;
const context = vm.createContext({
  window, document, console,
  localStorage: {
    getItem: key => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, value),
    removeItem: key => storage.delete(key),
  },
  setTimeout: fn => { const id = ++nextTimer; timers.set(id, fn); return id; },
  clearTimeout: id => timers.delete(id),
  setInterval: () => 1,
  clearInterval() {},
  history: { replaceState() {} },
  location: { protocol: 'http:', host: 'test' },
  CustomEvent: window.CustomEvent,
  CSS: { escape: value => String(value).replace(/["\\]/g, '\\$&') },
});
const state = {
  sessions: [], streamingSessions: new Set(), activeSessionId: null,
  organizer: { projects: {}, chat_projects: {}, pins: {}, pinned_chats: [] },
  dispatch(action) {
    if (action.type === 'SET_SESSIONS') this.sessions = action.payload;
    if (action.type === 'SET_ACTIVE_SESSION') this.activeSessionId = action.payload;
  },
};
const modules = new Map();
const synthetic = (name, values) => modules.set(name, new vm.SyntheticModule(Object.keys(values), function() {
  for (const [key, value] of Object.entries(values)) this.setExport(key, value);
}, { context }));
synthetic('utils', { $: id => document.getElementById(id), escapeHtml: value => String(value) });
synthetic('store', { state });
synthetic('api', { api: async (method, path) => {
  calls.push(path);
  if (method === 'DELETE') return {};
  if (path === '/sessions?limit=200') return { items: sessions };
  if (path.startsWith('/sessions/search?')) return { results: [{ session_id: 'content-match', source: 'webui' }] };
  if (path === '/sessions/content-match') return { session: contentMatch };
  if (path.endsWith('/status')) return { last_message_id: null };
  throw new Error('Unexpected API path: ' + path);
} });
synthetic('stream', { streamClient: { disconnect() {} } });
synthetic('input', { setLandingLoading() {} });
synthetic('session-model-picker', { resetSessionModelSelection() {} });
synthetic('organizer', {
  sessionKey: session => session.id,
  projectOf: () => null,
  pinnedChats: () => state.organizer.pinned_chats,
  toggleChatPin() {}, renderProjectMenu() {}, onProjectMenu() {},
});

const sidebar = new vm.SourceTextModule(await readFile(new URL('../static/js/sidebar.js', import.meta.url), 'utf8'), { context });
modules.set('sidebar', sidebar);
await sidebar.link(name => modules.get(name));
await sidebar.evaluate();
const sync = new vm.SourceTextModule(await readFile(new URL('../static/js/sync.js', import.meta.url), 'utf8'), { context });
modules.set('sync', sync);
await sync.link(name => modules.get(name));
await sync.evaluate();
const { loadSessions, renderSessions, selectSession, deleteSession } = sidebar.namespace;
const rows = () => [...list.querySelectorAll('.session-item')].map(row => row.dataset.sid).sort();
const searchCalls = () => calls.filter(path => path.startsWith('/sessions/search?')).length;
async function flushTimers() {
  const pending = [...timers.values()];
  timers.clear();
  for (const fn of pending) await fn();
}

await loadSessions();
search.value = 'needle';
await renderSessions('needle');
await flushTimers();
assert.deepEqual(rows(), ['content-match', 'title-match'], 'title and message-content matches are shown');
assert.equal(searchCalls(), 1);

// sync.js runs this no-argument redraw from its 10-second timer.
await sync.namespace.sync._tick();
assert.deepEqual(rows(), ['content-match', 'title-match'], 'periodic refresh keeps the search filter');
assert.equal(searchCalls(), 1, 'periodic refresh does not repeat the content search');

// selectSession() and the stream-finished handler also redraw without an argument.
await selectSession('title-match');
assert.deepEqual(rows(), ['content-match', 'title-match'], 'opening a result keeps the search filter');
assert.equal(state.activeSessionId, 'title-match');
await renderSessions();
assert.deepEqual(rows(), ['content-match', 'title-match'], 'response-completion redraw keeps the search filter');
assert.equal(searchCalls(), 1, 'selection and completion do not repeat the content search');

// Deleting a content-only result must not bring it back from the search cache.
context.confirm = () => true;
await deleteSession('content-match');
await sync.namespace.sync._tick();
assert.deepEqual(rows(), ['title-match'], 'deleted content match stays deleted during the search');
assert.equal(searchCalls(), 1);

// A response in the open chat must still be marked read when the result list is empty.
search.value = 'no-match';
sessions.find(session => session.id === 'title-match').last_active = 400;
await renderSessions();
state.dispatch({ type: 'SET_ACTIVE_SESSION', payload: null });
search.value = '';
await renderSessions();
assert.notEqual(list.querySelector('[data-sid="title-match"] .session-status')?.dataset.status, 'unread', 'the open chat is not marked unread');
assert.deepEqual(rows(), ['other', 'title-match'], 'clearing the field restores all loaded chats');
console.log('session search persistence: ok');
