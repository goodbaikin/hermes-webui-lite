// Run: TEST_DOM_MODULE=/path/to/linkedom node --experimental-vm-modules scripts/test_session_model_picker.mjs
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import vm from 'node:vm';
const { parseHTML } = createRequire(import.meta.url)(process.env.TEST_DOM_MODULE || 'linkedom');
const plain = value => value == null ? value : JSON.parse(JSON.stringify(value));
const tick = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const models = [
  { id: 'native', supports_fast_mode: true, reasoning_efforts: ['none', 'high', 'xhigh', 'max'] },
  { id: 'other', supports_fast_mode: false },
  { id: 'limited', supports_fast_mode: false, reasoning_efforts: [] },
];
async function setup(active = null, config = {}) {
  const triggers = ['landing-session-model-picker', 'landing-session-reasoning-picker', 'session-model-picker', 'session-reasoning-picker'];
  const { window, document } = parseHTML('<html><body>' + triggers.map(id => `<button id="${id}-trigger"><span class="smp-trigger-label model-name reasoning-label"></span><span class="reasoning-gauge"><i></i><i></i><i></i><i></i></span></button><div id="${id}-dropdown"></div>`).join('') + '<div id="landing-view"></div><textarea id="landing-input"></textarea><textarea id="chat-input"></textarea><button id="landing-send-btn"></button><button id="send-btn"></button><div id="chat-messages"></div><div id="chat-title"></div><div id="attachments"></div><div id="landing-attachments"></div><div id="connection-error"><span></span></div></body></html>');
  const $ = id => document.getElementById(id), calls = [], sessions = {
    A: { id: 'A', model: 'native', model_config: { model: 'native', provider: 'openai', ...config } },
    B: { id: 'B', model: 'other', model_config: { model: 'other', provider: 'openai', service_tier: '', reasoning_config: { effort: 'max' } } },
  };
  const control = { fail: false, patch: null, gets: new Map() };
  const api = async (method, path, body) => {
    calls.push({ method, path, body: plain(body) });
    const id = path.split('/')[2];
    if (method === 'GET') return control.gets.get(id)?.promise || { session: plain(sessions[id]) };
    if (method === 'POST') return { session: { id: 'created' } };
    if (method === 'PUT') return { continuation_prompt: 'Continue goal' };
    if (control.fail) throw Error('save offline');
    if (control.patch) return control.patch.promise;
    const session = sessions[id];
    session.model_config = body.model_config === null ? {} : { ...session.model_config, ...plain(body) };
    return { session: plain(session) };
  };
  const context = vm.createContext({ window, document, console, Event: window.Event, performance, $, api,
    CustomEvent: window.CustomEvent, escapeHtml: s => String(s), hideLandingView() {},
    storage: { saveDraft() {}, clearDraft() {}, clearStreamingState() {} },
    localStorage: { getItem: () => null, setItem() {} }, history: { replaceState() {} },
    setTimeout: fn => { queueMicrotask(fn); return 1; }, clearTimeout() {}, setInterval: () => 1, clearInterval() {},
    requestAnimationFrame: () => 1, cancelAnimationFrame() {},
    XMLHttpRequest: class { open() {} setRequestHeader() {} send() {} },
    streamClient: { startStream() {} },
  });
  const modules = new Map();
  function synthetic(name, values) { modules.set(name, new vm.SyntheticModule(Object.keys(values), function() {
    for (const [key, value] of Object.entries(values)) this.setExport(key, value);
  }, { context })); }
  synthetic('api', { api }); synthetic('statusbar', { updateContext() {} });
  synthetic('profile-picker', { getCurrentProfile: () => '' });
  synthetic('settings', { settings: { expandReasoning: false, expandEdits: false } });
  synthetic('model-picker', { fetchCurrentModel: async () => ({ model: 'native', provider: 'openai' }),
    fetchAvailableModels: async provider => { if (provider === 'missing') throw Error('catalog offline'); return { provider: 'openai', models }; }, providerLabel: s => s, shortModelLabel: s => s });
  async function load(name) {
    if (!modules.has(name)) modules.set(name, new vm.SourceTextModule(await readFile(new URL('../static/js/' + name + '.js', import.meta.url), 'utf8'), { context }));
    return modules.get(name);
  }
  const picker = await load('session-model-picker'); await picker.link(load); await picker.evaluate();
  const state = (await load('store')).namespace.state; context.state = state; state.activeSessionId = active;
  await picker.namespace.initSessionModelPicker();
  const input = await load('input'); await input.link(load); await input.evaluate();
  const click = async selector => { const node = typeof selector === 'string' ? document.querySelector(`div[id$="-dropdown"].open ${selector}`) || document.querySelector(selector) : selector; assert(node, String(selector)); node.click(); await tick(); };
  const open = (scope = 'session', kind = 'model') => click(`#${scope === 'landing' ? 'landing-session' : 'session'}-${kind === 'model' ? 'model-picker' : 'reasoning-picker'}-trigger`);
  const choose = async (scope, value) => { await open(scope); await click(`[data-tier="${value}"]`); };
  const switchTo = async id => { state.dispatch({ type: 'SET_ACTIVE_SESSION', payload: id }); await tick(); };
  return { picker: picker.namespace, input: input.namespace, state, calls, sessions, control, $, document, click, open, choose, switchTo };
}
{
  const h = await setup(); assert.equal(h.picker.getCurrentSessionModelSelection(), null);
  await h.open('landing'); assert.match(h.document.body.textContent, /higher usage\/cost/);
  assert.deepEqual([...h.document.querySelectorAll('.session-tier-option')].map(n => n.textContent), ['Default', 'Normal', 'Fast']);
  await h.choose('landing', ''); assert.deepEqual(plain(h.picker.getCurrentSessionModelSelection()), { service_tier: '' });
  await h.open('landing'); assert.equal(h.document.querySelector('.session-tier-option.selected').dataset.tier, '');
  await h.choose('landing', 'default'); assert.equal(h.picker.getCurrentSessionModelSelection(), null, 'Default remains an omitted override');
  await h.open('landing', 'reasoning'); await h.click('[data-effort="xhigh"]');
  assert.equal(h.$('landing-session-reasoning-picker-trigger').textContent, 'XHigh');
  await h.choose('landing', 'priority');
  assert.deepEqual(plain(h.picker.getCurrentSessionModelSelection()), { reasoning_config: { enabled: true, effort: 'xhigh' }, service_tier: 'priority' });
  await h.switchTo('A'); await h.choose('session', ''); await h.switchTo(null);
  assert.equal(h.picker.getCurrentSessionModelSelection().service_tier, 'priority', 'session edits do not alter landing state');
  await h.open('landing'); await h.click('[data-model="other"]'); await h.open('landing');
  assert(h.document.querySelector('[data-tier="priority"]').disabled); assert.match(h.document.body.textContent, /Fast unavailable/);
  assert(!Object.hasOwn(h.picker.getCurrentSessionModelSelection(), 'service_tier'), 'changing to an unsupported model clears explicit Fast');
  await h.open('landing', 'reasoning'); assert(h.document.querySelector('[data-effort="max"]'), 'unknown metadata keeps reasoning choices');
  await h.open('landing'); await h.click('[data-model="limited"]'); await h.open('landing', 'reasoning');
  assert.equal(h.document.querySelectorAll('#landing-session-reasoning-picker-dropdown [data-effort]').length, 1, 'authoritative empty list keeps only Default');
  h.picker.resetSessionModelSelection(); assert.equal(h.picker.getCurrentSessionModelSelection(), null);
}
for (const tier of [null, '', 'priority']) {
  const h = await setup('A', { service_tier: tier, reasoning_config: { effort: 'max' } });
  await h.open(); assert.equal(h.document.querySelector('.session-tier-option.selected').dataset.tier, tier ?? 'default');
  assert.equal(h.$('session-reasoning-picker-trigger').textContent, 'Max');
  await h.open('session', 'reasoning');
  assert.equal(h.document.querySelector('[data-effort="xhigh"] span').textContent, 'XHigh');
  assert.equal(h.document.querySelector('[data-effort="max"] span').textContent, 'Max');
  assert.equal(h.document.querySelector('[data-effort="low"]'), null, 'authoritative effort list filters unsupported choices');
  await h.choose('session', 'priority'); assert.equal(h.$('session-reasoning-picker-trigger').textContent, 'Max');
  assert.deepEqual(h.calls.at(-1).body, { service_tier: 'priority' });
  await h.open('session', 'reasoning'); await h.click('[data-effort="max"]');
  assert.deepEqual(h.calls.at(-1).body, { reasoning_config: { enabled: true, effort: 'max' } });
  assert.equal(h.sessions.A.model_config.service_tier, 'priority');
  await h.choose('session', 'default'); assert.deepEqual(h.calls.at(-1).body, { service_tier: null });
  await h.switchTo('B'); await h.switchTo('A'); await h.open();
  assert.equal(h.document.querySelector('.session-tier-option.selected').dataset.tier, 'default');
}
{
  const h = await setup('A', { service_tier: 'priority' });
  h.control.fail = true; await h.choose('session', '');
  assert.match(h.$('connection-error').textContent, /Could not save session settings: save offline/);
  assert(h.$('session-model-picker-dropdown').classList.contains('open'));
  await h.open(); assert.equal(h.document.querySelector('.session-tier-option.selected').dataset.tier, 'priority');
  h.control.fail = false; await h.choose('session', ''); await h.open('session', 'reasoning'); await h.click('[data-effort="xhigh"]');
  assert.deepEqual(h.calls.at(-1).body, { reasoning_config: { enabled: true, effort: 'xhigh' } });
  assert.equal(h.sessions.A.model_config.service_tier, ''); assert.equal(h.$('session-reasoning-picker-trigger').textContent, 'XHigh');
  await h.open(); const fast = h.document.querySelector('[data-tier="priority"]'), count = h.calls.length;
  h.state.dispatch({ type: 'STREAMING_START', payload: { sessionId: 'A' } });
  assert(h.$('session-model-picker-trigger').disabled); assert(h.$('session-reasoning-picker-trigger').disabled);
  assert(!h.$('session-model-picker-dropdown').classList.contains('open')); await h.click(fast); assert.equal(h.calls.length, count);
  h.state.dispatch({ type: 'STREAMING_END', payload: { sessionId: 'A' } }); assert(!h.$('session-model-picker-trigger').disabled);
  h.control.patch = deferred(); await h.choose('session', 'priority'); assert(h.$('session-model-picker-trigger').disabled);
  await h.switchTo('B'); h.control.patch.resolve({ session: { id: 'A', model: 'wrong', model_config: { service_tier: 'priority' } } }); await tick();
  assert.equal(h.$('session-model-picker-trigger').textContent, 'other'); await h.open(); assert.equal(h.document.querySelector('.session-tier-option.selected').dataset.tier, '');
  const stale = deferred(); h.control.gets.set('A', stale); await h.switchTo('A'); await h.switchTo('B');
  h.control.gets.delete('A'); await h.switchTo('A');
  stale.resolve({ session: { id: 'A', model: 'wrong', model_config: { reasoning_config: { effort: 'max' } } } }); await tick();
  assert.equal(h.$('session-reasoning-picker-trigger').textContent, 'XHigh', 'old same-session GET cannot overwrite newer visit');
}
{
  const h = await setup('A', { service_tier: 'priority', reasoning_config: { effort: 'high' } });
  await h.open(); await h.click('[data-model="other"]');
  assert.deepEqual(h.calls.at(-1).body, { model: 'other', provider: 'openai', service_tier: null });
  assert.equal(h.$('session-reasoning-picker-trigger').textContent, 'High');
  await h.open(); assert(h.document.querySelector('[data-tier="priority"]').disabled);
}
for (const tier of ['', 'priority']) for (const text of ['First prompt', '/goal Verify payload']) {
  const h = await setup(); await h.choose('landing', tier);
  h.$('landing-input').value = text; h.$('chat-input').value = text; await h.input.onLandingSend();
  assert.deepEqual(h.calls.find(c => c.method === 'POST').body, { source: 'webui', service_tier: tier });
  assert.equal(h.calls.some(c => c.method === 'PUT'), text.startsWith('/goal'));
}
{
  const h = await setup('A', { provider: 'missing', service_tier: 'priority', reasoning_config: { effort: 'max' } });
  assert.equal(h.$('session-reasoning-picker-trigger').textContent, 'Max', 'catalog errors preserve saved runtime settings');
  await h.open(); assert.equal(h.document.querySelector('.session-tier-option.selected').dataset.tier, 'priority');
  await h.open('session', 'reasoning'); assert(h.document.querySelector('[data-effort="xhigh"]'));
}
console.log('PASS session model picker: Default/Normal/Fast, cost warning, metadata reasoning, XHigh/Max, landing/session isolation, save/reload/errors, streaming and stale-response guards, ordinary and /goal creation payloads');
