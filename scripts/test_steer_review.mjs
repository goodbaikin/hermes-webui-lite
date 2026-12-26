// Run: TEST_DOM_MODULE=/path/to/linkedom node --experimental-vm-modules scripts/test_steer_review.mjs
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import vm from 'node:vm';
const { parseHTML } = createRequire(import.meta.url)(process.env.TEST_DOM_MODULE || 'linkedom');

const { window, document } = parseHTML('<html><body><div id="chat-messages">' +
  '<div data-streaming="true"><div class="content"><div class="stream-area"></div></div></div>' +
  '<div class="message-wrap assistant" data-msg-id="7"><div class="content"><div class="message-actions"></div></div></div></div>' +
  '<div id="steer-queue" hidden></div><textarea id="chat-input"></textarea>' +
  '<div id="review-modal" hidden><div id="review-backdrop"></div><button id="review-close"></button><div id="review-files"></div>' +
  '<span id="review-count"></span><button id="review-send"></button></div></body></html>');
const $ = id => document.getElementById(id);
let subscribers = [];
const state = { activeSessionId: 's1', subscribe: fn => subscribers.push(fn) };
const emit = action => subscribers.forEach(fn => fn(state, state, action));
const drafts = {}, stored = new Map(), sent = [];
let replies = [];
const requests = [];
const context = vm.createContext({
  window, document, console, setTimeout, Event: window.Event, CustomEvent: window.CustomEvent,
  localStorage: { getItem: k => stored.get(k) ?? null, setItem: (k, v) => stored.set(k, v) },
  fetch: async (url, options) => {
    requests.push([url, options?.body]);
    const { status = 200, body = {} } = replies.shift();
    return { status, ok: status < 300, json: async () => body };
  },
});
const modules = new Map();
const synthetic = (name, values) => modules.set(name, new vm.SyntheticModule(Object.keys(values), function() {
  for (const [key, value] of Object.entries(values)) this.setExport(key, value);
}, { context }));
synthetic('utils', { $, escapeHtml: s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;') });
synthetic('store', { state });
synthetic('storage', { storage: { loadDraft: id => drafts[id] || '', saveDraft: (id, text) => { drafts[id] = text; } } });
synthetic('stream-ui', { appendSteerNote: (el, text) => { el.dataset.notes = (el.dataset.notes || '') + text; } });
synthetic('input', { sendText: async text => { sent.push(text); return true; } });
async function load(name) {
  const mod = new vm.SourceTextModule(await readFile(new URL('../static/js/' + name + '.js', import.meta.url), 'utf8'), { context });
  await mod.link(dep => modules.get(dep));
  await mod.evaluate();
  return mod.namespace;
}
const tick = () => new Promise(resolve => setTimeout(resolve, 5));
const steerEvent = (event, steer_id, text, sessionId = 's1') =>
  document.dispatchEvent(new window.CustomEvent('steer-event', { detail: { sessionId, event: 'steer.' + event, data: { steer_id, text } } }));

// --- Text sent while an answer runs ---
const steer = await load('steer');
steer.initSteer();
replies = [{}, { status: 409 }, { status: 500 }];
assert.equal(await steer.sendSteer('s1', 'x'), true);
assert.equal(requests[0][0], '/api/sessions/s1/run/steer');
assert.equal(await steer.sendSteer('s1', 'x'), false, 'the run ended first');
await assert.rejects(steer.sendSteer('s1', 'x'));

const queue = $('steer-queue');
steerEvent('accepted', 'a', 'use <b> tabs');
assert.equal(queue.hidden, false);
assert.ok(queue.textContent.includes('use <b> tabs') && !queue.querySelector('b'), 'shown as text');
steerEvent('delivered', 'a', 'use <b> tabs');
assert.equal(queue.hidden, true);
assert.equal(document.querySelector('[data-streaming] .content').dataset.notes, 'use <b> tabs', 'moved into the chat');

steerEvent('accepted', 'b', 'first');
steerEvent('accepted', 'c', 'second');
$('chat-input').value = 'typing';
emit({ type: 'STREAMING_END', payload: { sessionId: 's1' } }); // Stop: nothing was read
assert.equal($('chat-input').value, 'first\nsecond\ntyping', 'unread text returns ahead of the draft');
assert.equal(queue.hidden, true);
steerEvent('accepted', 'd', 'elsewhere', 's2');
assert.equal(queue.hidden, true, 'another chat keeps its own list');
steerEvent('returned', 'd', 'elsewhere', 's2');
assert.equal(drafts.s2, 'elsewhere');

document.dispatchEvent(new window.CustomEvent('run-restored', { detail: { items: [
  { type: 'steer', event: 'accepted', steer_id: 'e', text: 'read' }, { type: 'text', content: 'x' },
  { type: 'steer', event: 'accepted', steer_id: 'f', text: 'unread' }, { type: 'steer', event: 'delivered', steer_id: 'e', text: 'read' }] } }));
assert.ok(queue.textContent.includes('unread') && !queue.textContent.includes('届きますread'), 'a reload shows only what still waits');

// --- Review of an answer's changes ---
const review = await load('review');
const plain = value => JSON.parse(JSON.stringify(value));
assert.deepEqual(plain(review.parseDiff('@@ -3,2 +3,2 @@ def f\n keep\n-old\n+new\n tail\n')), [
  { kind: 'hunk', text: '@@ -3,2 +3,2 @@ def f' }, { kind: 'same', number: 3, text: 'keep' },
  { kind: 'del', number: 4, text: 'old' }, { kind: 'add', number: 4, text: 'new' }, { kind: 'same', number: 5, text: 'tail' }]);
assert.equal(review.parseDiff('@@\n+x\n')[1].number, null, 'an edit without line numbers shows none');

review.initReview();
const app = { path: '/srv/app.py', node: null, added: 1, removed: 1 };
const temp = { path: '/x/cache/scratch/t.py', node: null, added: 9, removed: 0 };
replies = [{ body: { answers: [{ message_id: 7, files: [temp, app] }] } }];
document.dispatchEvent(new window.CustomEvent('transcript-rendered', { detail: { sessionId: 's1' } }));
await tick();
const chip = document.querySelector('.edit-chip');
assert.ok(chip.textContent.includes('1ファイル') && chip.textContent.includes('+1'), 'temporary files are not counted');

replies = [{ body: { answers: [{ message_id: 7, files: [temp] }] } }];
chip.remove();
document.dispatchEvent(new window.CustomEvent('transcript-rendered', { detail: { sessionId: 's1' } }));
await tick();
assert.ok(document.querySelector('.edit-chip').textContent.includes('+9'), 'a project kept in a scratch folder still shows');
document.querySelector('.edit-chip').replaceWith(chip);

const detail = () => ({ body: { answers: [{ message_id: 7, files: [
  { ...temp, diff: '@@ -0,0 +1,1 @@\n+t\n' }, { ...app, diff: '@@ -3,1 +3,1 @@\n-old <i>\n+new\n' }] }] } });
const click = el => el.dispatchEvent(new window.Event('click', { bubbles: true }));
replies = [detail()];
click(chip); await tick();
assert.equal(requests.at(-1)[0], '/api/sessions/s1/edits?message_id=7');
const files = $('review-files');
assert.equal(files.querySelector('.review-name').textContent, 'app.py', 'temporary files come last');
assert.equal(files.querySelectorAll('i').length, 0, 'code is shown as text');
const comment = (kind, text) => {
  click(files.querySelector('.diff-line.' + kind));
  files.querySelector('.note-editor textarea').value = text;
  click(files.querySelector('.note-add'));
};
comment('add', 'rename this');
comment('del', 'why?');
comment('add', 'oops');
click([...files.querySelectorAll('.diff-note')].find(n => n.textContent.includes('oops')).querySelector('.note-remove'));
assert.equal(files.querySelectorAll('.diff-note').length, 2);

click($('review-close'));
replies = [detail()];
click(chip); await tick();
assert.equal(files.querySelectorAll('.diff-note').length, 2, 'comments survive closing the panel');
click($('review-send')); await tick();
assert.equal(sent.length, 1);
assert.ok(sent[0].indexOf('why?') < sent[0].indexOf('rename this'), 'in the order of the diff');
assert.ok(sent[0].includes('`/srv/app.py` 変更前の3行目\n\n```diff\n-old <i>\n```\n\nwhy?'));
assert.ok(sent[0].includes('`/srv/app.py` 3行目\n\n```diff\n+new\n```\n\nrename this'));
assert.equal($('review-modal').hidden, true);
assert.equal(stored.get('webui_review_notes'), '{}', 'sent comments are gone');
console.log('PASS steer and review: waiting text, hand-back, reload, chip, line comments, one batch');
