// Run: TEST_DOM_MODULE=/path/to/linkedom node --experimental-vm-modules scripts/test_conversation_ui.mjs
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import vm from 'node:vm';
const { parseHTML } = createRequire(import.meta.url)(process.env.TEST_DOM_MODULE || 'linkedom');
const { window, document } = parseHTML('<html><body><main id="main"><span id="sync-state"></span><div id="chat-messages"><div id="content"></div></div><button id="scroll-latest" hidden>最新へ</button><div id="input-area"></div><div id="status-bar"></div></main></body></html>');
let hidden = false, online = true, reduced = false;
Object.defineProperty(document, 'hidden', { get: () => hidden });
const frames = new Map(), timers = new Map(), mutations = [], resizes = [], sockets = [];
const chat = document.getElementById('chat-messages');
Object.defineProperties(chat, { scrollHeight: { value: 2000, configurable: true }, clientHeight: { value: 500 } });
chat.scrollTop = 200;
let scrollOptions;
chat.scrollTo = options => { scrollOptions = options; chat.scrollTop = options.top; };
for (const id of ['input-area', 'status-bar']) document.getElementById(id).getBoundingClientRect = () => ({ height: 40 });
const storage = new Map();
const context = vm.createContext({ window, document, console, performance,
  navigator: { get onLine() { return online; } },
  requestAnimationFrame: fn => { const id = Symbol(); frames.set(id, fn); return id; }, cancelAnimationFrame: id => frames.delete(id),
  setTimeout: fn => { const id = Symbol(); timers.set(id, fn); return id; }, clearTimeout: id => timers.delete(id),
  setInterval: () => 1, clearInterval() {},
  MutationObserver: class { constructor(fn) { mutations.push(fn); } observe() {} },
  ResizeObserver: class { constructor(fn) { resizes.push(fn); } observe() {} },
  matchMedia: () => ({ matches: reduced }),
  localStorage: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) },
  location: { protocol: 'http:', host: 'test', hash: '#A' }, CustomEvent: window.CustomEvent,
  CSS: { escape: value => value.replace(/["\\]/g, '\\$&') },
  fetch: async () => ({ ok: true, text: async () => '{}' }),
  WebSocket: class { constructor(url) { this.url = url; sockets.push(this); } close() {} },
});
vm.runInContext(await readFile(new URL('../static/marked.min.js', import.meta.url), 'utf8'), context);
const modules = new Map();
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
function paint() { const jobs = [...frames.values()]; frames.clear(); jobs.forEach(fn => fn()); }
const ui = await imports('stream-ui');
const { settings } = await imports('settings');
assert.equal(settings.theme, 'graphite');
settings.theme = 'amber'; assert.equal(settings.theme, 'amber');
settings.theme = 'graphite'; assert.equal(settings.theme, 'graphite');
const { state } = await imports('store');
const { renderMessages, scrollToBottom } = await imports('messages');
const { restoreStreamingDOM } = await imports('stream-restore');
// A turn that background results started: one line in the reader's language, the raw text on demand.
const notice = { id: 7, role: 'user', display_kind: 'process_complete', content: '[IMPORTANT: <b>raw</b>]',
  display_metadata: { display_text: 'Background Process Failed (exit 3): make <all>' } };
const { renderMessage } = await imports('messages');
{
  const box = document.createElement('div');
  box.innerHTML = renderMessage(notice);
  assert.equal(box.querySelector('summary').textContent, '裏の処理が失敗しました（終了コード 3）：make <all>');
  assert.equal(box.querySelector('pre').textContent, '[IMPORTANT: <b>raw</b>]');
  assert.equal(box.querySelector('.message-wrap.user'), null); assert(box.querySelector('[data-msg-id="7"]'));
  for (const [text, title] of [['Background Process Finished: make', '裏の処理が終わりました：make'],
    ['Background Process Lost', '裏の処理を見失いました'], ['2 Background Processes Finished', '裏の処理から知らせがありました']]) {
    box.innerHTML = renderMessage({ ...notice, display_metadata: { display_text: text } });
    assert.equal(box.querySelector('summary').textContent, title);
  }
  // Joining the running turn shows the row once, whether or not the history holds it already.
  const live = { is_streaming: true, notice: notice.display_metadata.display_text, stream_items: [], tool_cards: [] };
  for (const stored of ['', renderMessage(notice)]) {
    box.innerHTML = renderMessage(notice) + '<div class="message-wrap assistant"></div>' + stored; // an earlier one, answered
    document.body.append(box);
    restoreStreamingDOM(box, live); restoreStreamingDOM(box, live);
    assert.deepEqual([...box.children].map(row => row.className), ['message-wrap run-notice', 'message-wrap assistant',
      'message-wrap run-notice', 'message-wrap assistant']);
    box.remove();
  }
}
// Questions of the agent stay readable in the chat, outside the folded work.
{
  const { answersOf, renderMessages } = await imports('messages');
  const responses = [{ question: 'Color <b>?', status: 'answered', user_response: 'blue' },
    { question: 'Parts?', status: 'answered', user_response: ['x', 'y'] }, { question: 'Name?', status: 'skipped', user_response: null }];
  const chat = document.getElementById('chat-messages'), before = chat.innerHTML;
  renderMessages([{ role: 'user', content: 'go' },
    { role: 'assistant', content: '', tool_calls: [{ function: { name: 'clarify', arguments: '{}' } }] },
    { role: 'tool', tool_name: 'clarify', content: JSON.stringify({ responses }) },
    { role: 'tool', tool_name: 'clarify', content: '{"error": "bad"}' }, { role: 'assistant', content: 'done' }]);
  const notes = chat.querySelectorAll('.qa-note');
  assert.equal(notes.length, 1);
  assert.deepEqual([...notes[0].children].map(el => el.textContent), ['Color <b>?', 'blue', 'Parts?', 'x、y', 'Name?', 'おまかせ']);
  assert.equal(notes[0].closest('.activity-group'), null);
  chat.innerHTML = '';
  const item = { type: 'question', questions: [{ qid: 'q0', question: 'Color?' }], answers: {}, outcome: 'timed_out' };
  assert.equal(answersOf(item)[0].skipped, false);
  document.body.append(chat);
  restoreStreamingDOM(chat, { is_streaming: true, stream_items: [{ type: 'text', content: 'before' }, item], tool_cards: [] });
  assert.equal(chat.querySelector('.qa-note').textContent, 'Color?回答なし');
  chat.innerHTML = before;
}
const content = document.getElementById('content');
settings.expandEdits = false;
const first = ui.appendToolBlock(content, 'terminal', 'inspect', {}, 'one');
const second = ui.appendToolBlock(content, 'write_file', 'edit', {}, 'two');
assert.equal(content.querySelectorAll('.activity-group').length, 1, 'consecutive live tools form one group');
const group = content.querySelector('.activity-group');
assert(!group.hasAttribute('open')); assert.match(group.querySelector('summary').textContent, /2/);
group.setAttribute('open', '');
ui.completeToolCard(first, 'ok');
assert(group.hasAttribute('open')); assert.match(group.querySelector('summary').textContent, /1/);
ui.appendToolArgumentsDelta(content, { tool_call_id: 'two', tool_name: 'write_file', delta: '{"content":"安全な本文"}' });
assert.equal(content.querySelectorAll('.tool-card').length, 2);
ui.completeToolCard(second, 'saved');
assert.match(group.querySelector('summary').textContent, /完了/);
ui.appendReasoningDelta(content, 'check results');
ui.appendToolBlock(content, '<img src=x>', 'literal tool name', {}, 'three');
assert.equal(content.querySelectorAll('.activity-group').length, 2);
assert.equal(content.querySelector('img'), null);
ui.completeAllToolCards(content);
assert.equal(content.querySelectorAll('.activity-group[data-running="true"]').length, 0);
settings.expandEdits = true;
const preferenceProbe = document.createElement('div');
preferenceProbe.innerHTML = ui.renderActivityGroup('', '作業の記録', '1件', true);
assert(preferenceProbe.querySelector('details').hasAttribute('open'));
settings.expandEdits = false;
renderMessages([
  { role: 'user', content: 'Review this.' },
  { role: 'assistant', tool_calls: [{ function: { name: 'terminal', arguments: '{"command":"read"}' } }] },
  { role: 'tool', name: 'terminal', content: 'result <safe>' },
  { role: 'assistant', id: 9, content: 'Answer remains visible.' },
], { preserveScroll: true });
assert.equal(chat.querySelectorAll('.history-activity').length, 1);
assert.equal(chat.querySelectorAll('.history-activity .tool-card').length, 2);
assert(chat.querySelector('.history-activity').textContent.includes('result <safe>'));
assert(chat.lastElementChild.textContent.includes('Answer remains visible.'));
assert.equal(chat.querySelectorAll('.copy-btn').length, 1); assert.equal(chat.scrollTop, 200);
renderMessages([
  { role: 'user', content: 'Fix it.' },
  { role: 'assistant', content: 'Checking first.', tool_calls: [{ function: { name: 'read_file', arguments: '{}' } }] },
  { role: 'tool', name: 'read_file', content: 'file body' },
  { role: 'assistant', content: 'Now patching.', tool_calls: [{ function: { name: 'patch', arguments: '{}' } }, { function: { name: 'terminal', arguments: '{}' } }] },
  { role: 'tool', name: 'patch', content: 'ok' },
  { role: 'assistant', id: 11, content: 'Fixed.' },
]);
assert.equal(chat.querySelectorAll(':scope > .message-wrap').length, 3, 'user, one work row, final answer');
assert.match(chat.querySelector('.history-activity .activity-meta').textContent, /^3件$/, 'counts tool calls');
assert(chat.querySelector('.history-activity').textContent.includes('Now patching.'), 'narration folds into the work row');
assert(chat.lastElementChild.textContent.includes('Fixed.'));
const { formatMarkdown } = await imports('utils');
const markupCases = ['<script>', '<SCRIPT>', '<style>', '<textarea>', '<!--',
  '<script>alert(12345)</script>', '<img src=x onerror=alert(1)>'];
for (const markup of markupCases) {
  const text = '説明用の ' + markup + ' です。';
  renderMessages([
    { role: 'assistant', content: text },
    { role: 'user', content: '後続の質問' },
    { role: 'assistant', content: '後続の回答' },
  ]);
  assert.equal(chat.querySelectorAll(':scope > .message-wrap').length, 3, markup);
  assert.equal(chat.querySelector('script, style, textarea, img'), null, markup);
  assert(chat.firstElementChild.querySelector('.text-visible').textContent.includes(markup), markup);
  assert(chat.lastElementChild.textContent.includes('後続の回答'), markup);
  chat.innerHTML = '';
  restoreStreamingDOM(chat, { partial_response: text });
  assert.equal(chat.querySelector('script, style, textarea, img'), null, 'restored ' + markup);
  const block = chat.querySelector('.text-block');
  block.querySelector('.text-accumulator').textContent = text + ' 続き';
  const renderer = ui.createStreamTextRenderer(chat);
  renderer.queue(block); paint();
  assert.equal(block.querySelector('.text-visible').textContent.trim(), text + ' 続き', 'streamed ' + markup);
  assert.equal(chat.querySelector('script, style, textarea, img'), null, 'streamed ' + markup);
}
const markdownProbe = document.createElement('div');
markdownProbe.innerHTML = formatMarkdown('**bold** [link](https://example.invalid) ![image](https://example.invalid/a.png)\n\n`<script>`\n\n```html\n<script>\n```\n\n| A | B |\n| - | - |\n| 1 | 2 |');
assert.equal(markdownProbe.querySelector('strong').textContent, 'bold');
assert.equal(markdownProbe.querySelector('a').getAttribute('href'), 'https://example.invalid');
assert.equal(markdownProbe.querySelector('img').getAttribute('src'), 'https://example.invalid/a.png');
assert.equal(markdownProbe.querySelector('code').textContent, '<script>');
assert.equal(markdownProbe.querySelector('pre code').textContent.trim(), '<script>');
assert.equal(markdownProbe.querySelectorAll('table td').length, 2);
assert.equal(markdownProbe.querySelector('script'), null);
chat.scrollTop = 200;
chat.innerHTML = '';
restoreStreamingDOM(chat, { stream_items: [
  { type: 'tool', event: 'started', tool_call_id: 'r1', tool_name: 'terminal' },
  { type: 'tool', event: 'completed', tool_call_id: 'r1', tool_name: 'terminal' },
  { type: 'text', content: 'interleaved answer' },
  { type: 'tool', event: 'started', tool_call_id: 'r2', tool_name: 'terminal' },
], tool_cards: [{ tool_call_id: 'r1', tool_name: 'terminal', completed: true }, { tool_call_id: 'r2', tool_name: 'terminal' }] });
assert.equal(chat.querySelectorAll('.activity-group').length, 2, 'restore keeps text/tool order');
ui.completeAllToolCards(chat.querySelector('.message-wrap.assistant .content'), true);
assert.equal(chat.querySelectorAll('.tool-card.unconfirmed').length, 1);
assert.match(chat.querySelectorAll('.activity-group')[1].querySelector('summary').textContent, /未確認/);
const { initConversationUI } = await imports('conversation-ui');
state.dispatch({ type: 'SET_ACTIVE_SESSION', payload: 'A' });
initConversationUI(); paint();
const latest = document.getElementById('scroll-latest');
assert(!latest.hidden); resizes.forEach(fn => fn()); paint();
latest.click(); assert.equal(scrollOptions.behavior, 'smooth');
reduced = true; chat.scrollTop = 200; chat.dispatchEvent(new window.Event('scroll')); paint();
latest.click(); assert.equal(scrollOptions.behavior, 'auto');
chat.scrollTop = 200; scrollToBottom(); chat.scrollTop = 300; paint();
assert.equal(chat.scrollTop, 300, 'queued scrolling never overrides a reader gesture');
const { connection } = await imports('connection');
connection.init();
const status = document.getElementById('sync-state');
assert.equal(status.dataset.state, 'connecting');
sockets.at(-1).onmessage(); assert.equal(status.dataset.state, 'connected');
const oldSocket = sockets.at(-1); oldSocket.onclose(); assert.equal(status.dataset.state, 'reconnecting');
hidden = true; document.dispatchEvent(new window.Event('visibilitychange'));
assert.equal(status.dataset.state, 'paused'); oldSocket.onmessage(); assert.equal(status.dataset.state, 'paused');
hidden = false; online = false; document.dispatchEvent(new window.Event('visibilitychange'));
assert.equal(status.dataset.state, 'offline');
online = true; window.dispatchEvent(new window.Event('online'));
sockets.at(-1).onmessage(); assert.equal(status.dataset.state, 'connected');
connection.destroy();
console.log('PASS live/history/restored activity groups, disclosure state, edit reuse, escaping, answer actions, latest button, reduced motion, reader gestures and connection states');
