// Run: node --experimental-vm-modules scripts/test_subagents.cjs
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
class Element {
  constructor() { this.children = []; this.listeners = {}; this.dataset = {}; this.attrs = {}; }
  addEventListener(name, fn) { (this.listeners[name] ||= []).push(fn); }
  dispatchEvent(event) { for (const fn of this.listeners[event.type] || []) fn(event); }
  append(...items) { this.children.push(...items); }
  replaceChildren(...items) { this.children = items; }
  setAttribute(k, v) { this.attrs[k] = v; }
  contains(el) { return el === this || this.children.some(c => c.contains(el)); }
  querySelectorAll() { return this.children; }
  closest() { return this.dataset.subagentId ? this : null; }
  focus() { document.activeElement = this; }
  set innerHTML(_) { throw new Error('Monitor must not interpret HTML'); }
}
const document = new Element(), ids = {};
for (const id of ['trigger','modal','list','note','close','backdrop']) ids[id] = new Element();
ids.modal.append(ids.close, ids.list);
document.hidden = false;
document.getElementById = id => ids[id.replace('subagents-', '')];
document.createElement = () => new Element();
const subscriptions = [], timers = new Map(), requests = [], sockets = [];
const state = { activeSessionId: 'A', streamingSessions: new Set(['A', 'B']), subscribe: fn => subscriptions.push(fn) };
const emit = (type, detail) => document.dispatchEvent({ type, detail });
const switchSession = id => {
  const oldState = { activeSessionId: state.activeSessionId }; state.activeSessionId = id;
  for (const fn of subscriptions) fn(oldState, state);
};
const click = el => el.dispatchEvent({ type: 'click', target: el });
const flush = () => new Promise(resolve => setImmediate(resolve));
const complete = (req, rows) => req.resolve({ ok: true, json: async () => ({ subagents: rows }) });
const content = el => [el.textContent || '', ...el.children.map(content)].join(' ');
const row = (id, goal = id) => ({ subagent_id: id, goal, status: 'running', tool_count: 2, elapsed_seconds: 4, child_session_id: 'child-' + id });
const context = vm.createContext({ document, console, AbortController, location: { protocol: 'http:', host: 'test' },
  CustomEvent: class { constructor(type, opts) { this.type = type; this.detail = opts.detail; } },
  WebSocket: class { constructor() { sockets.push(this); } close() {} },
  setTimeout: fn => { const id = Symbol(); timers.set(id, fn); return id; }, clearTimeout: id => timers.delete(id),
  fetch: (url, opts) => new Promise(resolve => requests.push({ url, opts, resolve })),
});
const store = new vm.SyntheticModule(['state'], function() { this.setExport('state', state); }, { context });
const openedChats = [];
const childChat = new vm.SyntheticModule(['openChild'], function() { this.setExport('openChild', id => openedChats.push(id)); }, { context });
async function load(name) {
  const source = fs.readFileSync(path.join(__dirname, '../static/js', name + '.js'), 'utf8');
  const module = new vm.SourceTextModule(source, { context });
  await module.link(name => name === 'child-chat' ? childChat : store); await module.evaluate(); return module.namespace;
}
(async () => {
  const ui = await load('subagents'); ui.initSubagents();
  assert.equal(requests[0].url, '/api/sessions/A/subagents');
  switchSession('B'); complete(requests[0], [row('wrong')]); await flush();
  assert.equal(ids.trigger.textContent, '子エージェント 0');
  complete(requests[1], [row('b1', '<img onerror=evil>')]); await flush();
  assert.equal(ids.trigger.textContent, '子エージェント 1・動作中'); assert.equal(timers.size, 0);
  click(ids.trigger); assert.equal(ids.modal.hidden, false);
  emit('subagent-event', { sessionId: 'A', event: 'subagent.spawned', data: row('foreign') });
  assert.equal(ids.list.children.length, 1);
  emit('subagent-event', { sessionId: 'B', event: 'subagent.progress', data: {
    subagent_id: 'b1', last_tool: 'terminal', args: 'SECRET', result: 'SECRET', preview: 'SECRET',
  } });
  complete(requests[2], []); await flush(); // Older snapshot cannot erase newer SSE.
  assert.match(content(ids.list), /terminal/); assert.doesNotMatch(content(ids.list), /SECRET/);
  assert.match(content(ids.list), /<img onerror=evil>/); assert.equal(timers.size, 1);
  [...timers.values()][0](); assert.equal(requests.length, 4);
  complete(requests.at(-1), [row('b1', '<img onerror=evil>')]); await flush();
  assert.equal(timers.size, 1); // Open monitoring polls again only after completion.
  emit('subagent-event', { sessionId: 'B', event: 'subagent.spawned', data: row('b2') });
  emit('subagent-event', { sessionId: 'B', event: 'subagent.completed', data: { subagent_id: 'b2' } });
  assert.equal(ids.trigger.textContent, '子エージェント 1・動作中'); assert.match(content(ids.list.children[1]), /b2 完了/); // running first
  document.hidden = true; emit('visibilitychange'); assert.equal(timers.size, 0);
  const before = requests.length; emit('subagent-stream-open', { sessionId: 'B' }); assert.equal(requests.length, before);
  document.hidden = false; emit('visibilitychange'); assert.equal(requests.length, before + 1);
  click(ids.close); assert.equal(ids.modal.hidden, true); assert.equal(timers.size, 0);
  complete(requests.at(-1), []); await flush(); assert.equal(ids.trigger.textContent, '子エージェント 1・動作中');
  emit('subagent-stream-open', { sessionId: 'B' }); complete(requests.at(-1), []); await flush();
  assert.equal(ids.trigger.textContent, '子エージェント 0'); assert.equal(timers.size, 0);
  document.hidden = true; emit('visibilitychange');
  const hiddenCount = requests.length; switchSession('A'); assert.equal(requests.length, hiddenCount);
  document.hidden = false; emit('visibilitychange'); complete(requests.at(-1), [row('a1')]); await flush();
  assert.equal(ids.trigger.textContent, '子エージェント 1・動作中'); assert.equal(timers.size, 0);
  switchSession('B'); complete(requests.at(-1), []); await flush();
  const { streamManager } = await load('stream');
  streamManager.startStream('B', null, null, {}, 1);
  const socket = sockets.at(-1); socket.onopen();
  socket.onmessage({ data: JSON.stringify({ event: 'subagent.spawned', data: row('ws-child'), offset: 1 }) });
  assert.equal(ids.trigger.textContent, '子エージェント 1・動作中');
  socket.onmessage({ data: JSON.stringify({ event: 'subagent.completed', data: { subagent_id: 'ws-child' }, offset: 2 }) });
  assert.equal(ids.trigger.textContent, '子エージェント 1');
  streamManager.disconnect('B');
  socket.onmessage({ data: JSON.stringify({ event: 'subagent.spawned', data: row('stale'), offset: 3 }) });
  assert.equal(ids.trigger.textContent, '子エージェント 1');
  streamManager.startStream('B', null, null, {}, 1);
  switchSession('A'); complete(requests.at(-1), [row('a1')]); await flush();
  click(ids.trigger); ids.list.dispatchEvent({ type: 'click', target: ids.list.children[0] });
  assert.deepEqual(openedChats, ['child-a1']); assert.equal(ids.modal.hidden, true);
  switchSession(null); assert.equal(ids.trigger.disabled, true);
  console.log('PASS subagent snapshot/SSE isolation, safe rendering, selection, completion, polling lifecycle, stale WS');
})().catch(error => { console.error(error); process.exitCode = 1; });
