// Run: TEST_DOM_MODULE=/path/to/linkedom node --experimental-vm-modules scripts/test_stream_details.mjs
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import vm from 'node:vm';
const require = createRequire(import.meta.url);
const { parseHTML } = require(process.env.TEST_DOM_MODULE || 'linkedom');
const { window, document } = parseHTML('<html><body><div id="chat-messages"><div id="content"></div></div></body></html>');
const storage = new Map();
const context = vm.createContext({
  window, document, console, setTimeout, clearTimeout, performance,
  fetch: async () => ({ ok: true, text: async () => JSON.stringify({ models: [], providers: [] }) }),
  requestAnimationFrame: fn => fn(),
  CSS: { escape: s => s.replace(/["\\]/g, '\\$&') },
  localStorage: { getItem: k => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, v) },
  location: { protocol: 'http:', host: 'localhost', hash: '#test' },
  CustomEvent: window.CustomEvent,
  WebSocket: class { close() {} },
});
const modules = new Map();
async function load(name) {
  if (modules.has(name)) return modules.get(name);
  const pending = readFile(resolve('static/js', name + '.js'), 'utf8').then(source => new vm.SourceTextModule(source, { context }));
  modules.set(name, pending);
  return pending;
}
async function imports(name) {
  const module = await load(name);
  if (module.status === 'unlinked') await module.link(load);
  if (module.status !== 'evaluated') await module.evaluate();
  return module.namespace;
}
const ui = await imports('stream-ui');
const { settings, openSettingsModal } = await imports('settings');
const { renderMessage } = await imports('messages');
const { restoreStreamingDOM } = await imports('stream-restore');
const { streamClient } = await imports('stream');
const { state } = await imports('store');
const content = document.getElementById('content');
assert.equal(settings.expandReasoning, false);
assert.equal(settings.expandEdits, false);
assert(!ui.renderReasoningDetails('reason').includes(' open'));
assert.equal(ui.renderEditDetails('terminal', {}), '');
settings.expandReasoning = true;
settings.expandEdits = true;
assert.equal(storage.get('hermes_settings_expandEdits'), 'true');
ui.showTypingIndicator(content);
ui.appendReasoningDelta(content, 'Inspect <script>');
ui.appendReasoningDelta(content, ' then edit.');
assert.equal(content.querySelectorAll('.reasoning-details').length, 1);
assert.equal(content.querySelector('.reasoning-details pre').textContent, 'Inspect <script> then edit.');
assert(content.querySelector('.reasoning-details').hasAttribute('open'));
assert.equal(content.querySelector('script'), null);
const raw = JSON.stringify({ path: 'a.txt', content: 'first\n日本語 <b> & "quote"\\path' });
for (let i = 0; i < raw.length; i += 3) {
  ui.appendToolArgumentsDelta(content, { tool_call_id: 'call-1', tool_name: 'functions.write_file', delta: raw.slice(i, i + 3) });
}
assert.equal(content.querySelectorAll('.tool-card').length, 1);
assert.equal(content.querySelector('.tool-status').textContent, 'generating');
const card = ui.appendToolBlock(content, 'functions.write_file', 'a.txt', JSON.parse(raw), 'call-1');
assert.equal(content.querySelectorAll('.tool-card').length, 1);
assert.equal(card.querySelector('.tool-status').textContent, 'running');
assert.equal(card.querySelector('.edit-details pre').textContent, 'path:\na.txt\n\ncontent:\nfirst\n日本語 <b> & "quote"\\path');
card.querySelector('.edit-details').removeAttribute('open');
ui.updateToolCard(card, '', JSON.parse(raw));
assert(!card.querySelector('.edit-details').hasAttribute('open'), 'manual collapse survives deltas');
ui.completeToolCard(card, 'ok');
ui.appendReasoningDelta(content, 'Check results');
assert.equal(content.querySelectorAll('.reasoning-details').length, 2);
assert(ui.formatEditArguments('{"content":"first\\nsecond').includes('first\nsecond'));
assert(ui.formatEditArguments('{"content":"ok\\u65').includes('ok'));
const history = renderMessage({ role: 'assistant', reasoning: 'historical <b>', tool_calls: [{ function: { name: 'patch', arguments: JSON.stringify({ patch: '*** Begin Patch\n' + 'x'.repeat(700) }) } }] });
const historyEl = document.createElement('div');
historyEl.innerHTML = history;
assert.equal(historyEl.querySelector('.reasoning-details pre').textContent, 'historical <b>');
assert(historyEl.querySelector('.edit-details pre').textContent.includes('x'.repeat(700)));
const chat = document.getElementById('chat-messages');
chat.innerHTML = '';
const restored = restoreStreamingDOM(chat, { stream_items: [
  { type: 'reasoning', content: 'Restore reasoning' },
  { type: 'tool_arguments', tool_call_id: 'call-2', tool_name: 'patch', content: '{"patch":"*** Begin Patch\\npartial' },
] });
const restoredContent = document.getElementById(restored.contentElId);
assert.equal(restoredContent.querySelector('.reasoning-details pre').textContent, 'Restore reasoning');
ui.appendToolArgumentsDelta(restoredContent, { tool_call_id: 'call-2', tool_name: 'patch', delta: ' end"}' });
assert(restoredContent.querySelector('.edit-details pre').textContent.includes('partial end'));
assert.equal(restoredContent.querySelectorAll('.tool-card').length, 1);
state.dispatch({ type: 'STREAMING_START', payload: { sessionId: 'test', msgId: 'message' } });
let reasoning = '', args = '';
const client = streamClient.startStream('test', null, null, {
  onThinking: delta => { reasoning += delta; }, onToolArguments: ev => { args += ev.delta; },
}, 1);
for (const [event, data, offset] of [
  ['reasoning.delta', { delta: 'one' }, 2],
  ['reasoning.delta', { delta: 'one' }, 2],
  ['tool.arguments.delta', { delta: 'two', tool_call_id: 'c', tool_name: 'patch' }, 3],
]) client._onMessage(JSON.stringify({ event, data, offset }));
assert.equal(reasoning, 'one');
assert.equal(args, 'two');
client.disconnect();
document.body.insertAdjacentHTML('beforeend', '<div id="settings-modal"><div id="settings-modal-content"></div></div>');
await openSettingsModal();
for (const [key, selector] of [['expandReasoning', '.reasoning-details'], ['expandEdits', '.edit-details']]) {
  const toggle = document.getElementById('setting-' + key);
  assert(toggle, 'setting exists in actual modal');
  toggle.checked = false;
  toggle.dispatchEvent(new window.Event('change'));
  assert.equal(settings[key], false);
  document.querySelectorAll(selector).forEach(details => assert.equal(details.open, false));
}
console.log('PASS: settings persistence, live reasoning/edit generation, escaping, card reuse, history, restore and event deduplication');
