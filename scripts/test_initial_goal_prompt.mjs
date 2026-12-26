// Run: TEST_DOM_MODULE=/path/to/linkedom node --experimental-vm-modules scripts/test_initial_goal_prompt.mjs
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import vm from 'node:vm';
const { parseHTML } = createRequire(import.meta.url)(process.env.TEST_DOM_MODULE || 'linkedom');
const source = await readFile(new URL('../static/js/input.js', import.meta.url), 'utf8');
const attachment = { name: 'notes.txt', contentType: 'text/plain', base64: 'bm90ZXM=' };
const selection = { model: 'chosen-model', provider: 'chosen-provider', reasoning_config: { effort: 'high' } };
const plain = value => JSON.parse(JSON.stringify(value));
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
async function setup(text, options = {}) {
  const { window, document } = parseHTML('<html><body><div id="landing-view"></div><textarea id="landing-input"></textarea><button id="landing-send-btn"></button><textarea id="chat-input"></textarea><button id="send-btn"></button><div id="chat-title"></div><div id="chat-messages"></div><div id="attachments"></div><div id="landing-attachments"></div><div id="connection-error"><span></span></div></body></html>');
  const $ = id => document.getElementById(id), calls = [], streams = [], events = [], frames = new Map(), drafts = new Map([['landing', text]]);
  $('landing-input').value = $('chat-input').value = text;
  const storage = { landingKey: 'landing', saveDraft: (id, value) => drafts.set(id, value), clearDraft: id => drafts.delete(id), clearStreamingState() {} };
  const api = async (method, path, body) => {
    if (method === 'GET') return {};
    calls.push({ method, path, body: plain(body) });
    if (method === 'POST') {
      if (options.create) return options.create();
      return { session: { id: 'new-session', title: 'New chat' } };
    }
    if (options.put) return options.put();
    return { session_id: 'new-session', goal: { title: 'Persisted objective' }, continuation_prompt: 'Server continuation' };
  };
  const context = vm.createContext({ window, document, console, performance, $, api, storage,
    Event: window.Event, CustomEvent: window.CustomEvent, escapeHtml: value => String(value),
    hideLandingView() {}, localStorage: { getItem: () => null, setItem() {} }, history: { replaceState() {} },
    setTimeout: (fn, ms) => { if (ms === 50) queueMicrotask(fn); return 1; }, clearTimeout() {}, setInterval: () => 1, clearInterval() {},
    requestAnimationFrame: fn => { const id = Symbol(); frames.set(id, fn); return id; }, cancelAnimationFrame: id => frames.delete(id),
    XMLHttpRequest: class { open() {} setRequestHeader() {} send(body) { events.push(['stream-state', JSON.parse(body)]); } },
    streamClient: { startStream: (...args) => { streams.push(args); events.push(['stream']); } },
  });
  const modules = new Map();
  function synthetic(name, values) { modules.set(name, new vm.SyntheticModule(Object.keys(values), function() {
    for (const [key, value] of Object.entries(values)) this.setExport(key, value);
  }, { context })); }
  synthetic('api', { api }); synthetic('statusbar', { updateContext() {} });
  synthetic('profile-picker', { getCurrentProfile: () => 'chosen-profile' });
  synthetic('session-model-picker', { getCurrentSessionModelSelection: () => selection });
  synthetic('child-chat', { childRunning: () => false, stopChild() {} });
  synthetic('settings', { settings: { expandReasoning: false, expandEdits: false } });
  async function load(name) {
    // Store the promise: two importers that link at once must share one module, as in a browser.
    if (!modules.has(name)) modules.set(name, (async () => new vm.SourceTextModule(name === 'input' ? source : await readFile(new URL('../static/js/' + name + '.js', import.meta.url), 'utf8'), { context }))());
    return modules.get(name);
  }
  const input = await load('input'); await input.link(load); await input.evaluate();
  const state = (await load('store')).namespace.state; context.state = state;
  state.activeSessionId = options.session || null; state.attachments = options.attachments === false ? [] : [attachment];
  state.subscribe((old, next, action) => {
    if (action.type === 'SET_ACTIVE_SESSION') $('chat-input').value = drafts.get(next.activeSessionId) || '';
  });
  document.addEventListener('session-control-updated', e => events.push(['control', e.detail]));
  document.addEventListener('session-created', () => options.onCreated?.(state, $));
  return { input: input.namespace, state, calls, streams, events, drafts, $, document,
    error: () => $('connection-error').textContent,
    paint: () => { const jobs = [...frames.values()]; frames.clear(); jobs.forEach(fn => fn()); } };
}
function kept(h, text) {
  assert.equal(h.$('chat-input').value, text); assert.equal(h.$('landing-input').value, text);
  assert.deepEqual(plain(h.state.attachments), [attachment]); assert.equal(h.drafts.get('landing'), text);
  assert.equal(h.streams.length, 0);
}
for (const text of ['Ordinary first prompt', '/goals are not commands', '/goalkeeper', '']) {
  const h = await setup(text); await h.input.onLandingSend();
  assert.deepEqual(h.calls, [{ method: 'POST', path: '/sessions', body: { source: 'webui', profile: 'chosen-profile', ...selection } }]);
  assert.equal(h.streams[0][1], text); assert.deepEqual(plain(h.streams[0][2]), [attachment]);
  assert.equal(h.$('landing-input').value, ''); assert.equal(h.drafts.size, 0);
}
for (const landing of [true, false]) {
  const h = await setup('/GoAl \n  Review this project\nwith tests', { attachments: landing });
  await (landing ? h.input.onLandingSend() : h.input.sendMessage());
  assert.deepEqual(h.calls[1], { method: 'PUT', path: '/sessions/new-session/goal', body: { title: 'Review this project\nwith tests' } });
  assert.equal(h.streams.length, 1); assert.equal(h.streams[0][1], 'Server continuation');
  assert.deepEqual(plain(h.streams[0][2]), landing ? [attachment] : []); assert.equal(h.events[0][0], 'control');
  assert.equal(h.events[1][1].user_message, 'Server continuation'); assert(!h.$('chat-messages').textContent.includes('/GoAl'));
  h.streams[0][3].onChunk('Verified response'); h.paint(); h.streams[0][3].onDone();
  assert(h.$('chat-messages').textContent.includes('Verified response')); assert.equal(h.state.streamingSessions.size, 0);
}
for (const text of ['/goal', '/GOAL \n\t']) {
  const h = await setup(text.trim()); await h.input.onLandingSend(); kept(h, text.trim());
  assert.equal(h.calls.length, 0); assert.match(h.error(), /Add an objective/);
}
for (const create of [() => { throw Error('offline'); }, () => ({})]) {
  const h = await setup('/goal Keep draft', { create }); await h.input.onLandingSend(); kept(h, '/goal Keep draft');
  assert.match(h.error(), /Could not create/); await h.input.sendMessage(); assert.equal(h.calls.length, 2, 'lock released after failure');
}
{
  let fail = true;
  const h = await setup('/goal Retry', { put: () => { if (fail) throw Error('goal unavailable'); return { continuation_prompt: 'Retry continuation' }; } });
  await h.input.onLandingSend(); kept(h, '/goal Retry'); assert.equal(h.drafts.get('new-session'), '/goal Retry');
  assert.match(h.error(), /goal unavailable/); fail = false; await h.input.sendMessage();
  assert.equal(h.calls.filter(c => c.method === 'POST').length, 1); assert.equal(h.streams[0][1], 'Retry continuation');
}
for (const control of [{}, { continuation_prompt: ' \n ' }]) {
  const h = await setup('/goal No empty run', { put: () => control }); await h.input.onLandingSend();
  kept(h, '/goal No empty run'); assert.match(h.error(), /no continuation/);
}
{
  const create = deferred(), put = deferred();
  const h = await setup('/goal Only once', { create: () => create.promise, put: () => put.promise });
  const first = h.input.onLandingSend(); await h.input.onLandingSend(); await h.input.sendMessage(); assert.equal(h.calls.length, 1);
  create.resolve({ session: { id: 'new-session' } });
  while (h.calls.length < 2) await new Promise(resolve => setImmediate(resolve));
  h.$('chat-input').value = 'Do not overwrite while locked'; await h.input.onLandingSend(); await h.input.sendMessage();
  assert.equal(h.$('chat-input').value, 'Do not overwrite while locked'); assert.equal(h.calls.length, 2);
  put.resolve({ continuation_prompt: 'Only continuation' }); await first; assert.equal(h.streams.length, 1);
}
{
  const put = deferred(), h = await setup('/goal Stay here', { put: () => put.promise });
  const first = h.input.onLandingSend(); while (h.calls.length < 2) await new Promise(resolve => setImmediate(resolve));
  h.state.activeSessionId = 'other-session'; h.$('chat-input').value = 'Other draft';
  put.resolve({ continuation_prompt: 'Wrong-session continuation' }); await first;
  assert.equal(h.streams.length, 0); assert.equal(h.$('chat-input').value, 'Other draft'); assert.equal(h.drafts.get('new-session'), '/goal Stay here');
}
for (const during of ['create', 'created']) {
  const pending = deferred(), options = during === 'create' ? { create: () => pending.promise } : { onCreated: state => { state.activeSessionId = 'other'; } };
  const h = await setup('/goal Never target other session', options), first = h.input.onLandingSend();
  if (during === 'create') { h.state.activeSessionId = 'other'; pending.resolve({ session: { id: 'new-session' } }); }
  await first; assert.equal(h.calls.length, 1); assert.equal(h.streams.length, 0); assert.equal(h.state.activeSessionId, 'other');
}
{
  const h = await setup('Keep manual draft', { session: 'existing' });
  await h.input.sendMessage({ sessionId: 'wrong', prompt: 'Ignored' }); assert.equal(h.streams.length, 0);
  await h.input.sendMessage({ sessionId: 'existing', prompt: '/goal Server-owned continuation' });
  assert.equal(h.calls.length, 0); assert.equal(h.streams[0][1], '/goal Server-owned continuation');
  assert.equal(h.streams[0][2].length, 0); assert.equal(h.$('chat-input').value, 'Keep manual draft'); assert.equal(h.state.attachments.length, 1);
}
{
  const h = await setup('Did not arrive', { session: 'existing' });
  await h.input.sendMessage(); h.$('chat-input').value = 'next words';
  h.streams[0][3].onUnsent();
  assert.equal(h.$('chat-input').value, 'Did not arrive\nnext words', 'comes back ahead of newer text');
  assert.deepEqual(plain(h.state.attachments), [attachment]);
  assert.equal(h.$('chat-messages').children.length, 0, 'no bubble for a message nobody got');
}
console.log('PASS initial /goal, ordinary prompts, attachments/model/profile, bare command, creation/PUT failures and retry, missing continuation, duplicate locks, session switch, existing continuation and real stream rendering');
