// Run: TEST_DOM_MODULE=/path/to/linkedom node --experimental-vm-modules scripts/test_session_sync.mjs
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import vm from 'node:vm';
const { parseHTML } = createRequire(import.meta.url)(process.env.TEST_DOM_MODULE || 'linkedom');
const { window, document } = parseHTML('<html><body><div id="chat-title"></div><div id="chat-messages"></div></body></html>');
const chat = document.getElementById('chat-messages');
Object.defineProperties(chat, { scrollHeight: { value: 2000 }, clientHeight: { value: 500 } });
chat.scrollTop = 200;
let hidden = false, deferMessages = true;
Object.defineProperty(document, 'hidden', { get: () => hidden });
const pending = [], frames = [], timers = new Map(), sockets = [];
const context = vm.createContext({ window, document, console, performance, navigator: { onLine: true },
  CustomEvent: window.CustomEvent, location: { protocol: 'http:', host: 'test', hash: '#A' },
  requestAnimationFrame: fn => { frames.push(fn); },
  setTimeout: fn => { const id = Symbol(); timers.set(id, fn); return id; }, clearTimeout: id => timers.delete(id),
  setInterval: () => 1, clearInterval() {},
  localStorage: { getItem() { return null; }, setItem() {} },
  WebSocket: class { constructor(url) { this.url = url; sockets.push(this); } close() { this.closed = true; } },
});
const utils = new vm.SyntheticModule(['$', 'escapeHtml', 'formatMarkdown', 'applyHighlight', 'hideConnectionError', 'showConnectionError'], function() {
  this.setExport('$', id => document.getElementById(id));
  for (const key of ['escapeHtml', 'formatMarkdown']) this.setExport(key, value => String(value || ''));
  for (const key of ['applyHighlight', 'hideConnectionError', 'showConnectionError']) this.setExport(key, () => {});
}, { context });
const api = new vm.SyntheticModule(['api'], function() { this.setExport('api', async (_, url) => {
  if (!url.includes('/messages?')) return { id: url.split('/')[2] };
  if (!deferMessages) return { items: [{ id: 1, role: 'user', content: 'initial' }], total: 100, lineage: ['A'] };
  return new Promise(resolve => pending.push(resolve));
}); }, { context });
const ui = new vm.SyntheticModule(['renderReasoningDetails', 'renderEditDetails', 'renderActivityGroup'], function() {
  this.setExport('renderReasoningDetails', () => ''); this.setExport('renderEditDetails', () => '');
  this.setExport('renderActivityGroup', content => content);
}, { context });
const modules = new Map([['utils', utils], ['api', api], ['stream-ui', ui]]);
async function load(name) {
  if (!modules.has(name)) modules.set(name, new vm.SourceTextModule(await readFile(new URL('../static/js/' + name + '.js', import.meta.url), 'utf8'), { context }));
  return modules.get(name);
}
async function imports(name) {
  const mod = await load(name);
  if (mod.status === 'unlinked') await mod.link(load);
  if (mod.status !== 'evaluated') await mod.evaluate();
  return mod.namespace;
}
const { state } = await imports('store');
const messages = await imports('messages');
const select = id => state.dispatch({ type: 'SET_ACTIVE_SESSION', payload: id });
const complete = (resolve, text) => resolve({ items: [{ id: 1, role: 'user', content: text }], total: 1, lineage: ['parent', 'A'] });
select('A');
let old = messages.loadMessages();
select('B'); select('A');
complete(pending.shift(), 'stale-selection'); await old;
assert(!chat.innerHTML.includes('stale-selection'), 'A → B → A must invalidate the first A request');
old = messages.loadMessages(); const newer = messages.loadMessages({ preserveScroll: true });
complete(pending.pop(), 'newest'); await newer;
complete(pending.shift(), 'older'); await old;
assert(chat.innerHTML.includes('newest')); assert(!chat.innerHTML.includes('older'));
assert.equal(chat.scrollTop, 200); assert.equal(frames.length, 0);
const inFlight = messages.loadMessages({ skipIfStreaming: true });
state.dispatch({ type: 'STREAMING_START', payload: { sessionId: 'A', msgId: 'live' } });
complete(pending.shift(), 'obsolete-history'); await inFlight;
assert(!chat.innerHTML.includes('obsolete-history'));
state.dispatch({ type: 'STREAMING_END', payload: { sessionId: 'A' } });
deferMessages = false; await messages.loadMessages(); deferMessages = true;
old = messages.loadOlderMessages(); select('B'); select('A');
complete(pending.shift(), 'wrong-prepend'); await old;
assert(!chat.innerHTML.includes('wrong-prepend'));
const { connection } = await imports('connection');
let notifications = 0;
document.addEventListener('server-sync-request', () => notifications++);
connection.init(); const first = sockets.at(-1); first.onmessage();
assert.equal(notifications, 1); assert.match(first.url, /\/ws\/sync\/A$/);
select('B'); first.onmessage(); assert.equal(notifications, 1);
const second = sockets.at(-1); second.onmessage(); assert.equal(notifications, 2);
hidden = true; document.dispatchEvent(new window.Event('visibilitychange'));
assert(second.closed); assert.equal(connection._sessionSocket, null);
hidden = false; document.dispatchEvent(new window.Event('visibilitychange'));
const resumed = sockets.at(-1); second.onclose(); assert.equal(timers.size, 0);
resumed.onclose(); assert.equal(timers.size, 1);
const retry = [...timers.values()][0]; timers.clear(); retry();
assert.notEqual(sockets.at(-1), resumed);
connection.destroy(); assert.equal(timers.size, 0);
console.log('PASS late snapshot isolation, A-B-A selection, streaming/history race, reader scroll, stale paging, observer visibility/retry/cleanup');
