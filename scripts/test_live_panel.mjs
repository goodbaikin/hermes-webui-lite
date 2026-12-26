// Run: TEST_DOM_MODULE=/path/to/linkedom node --experimental-vm-modules scripts/test_live_panel.mjs
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import vm from 'node:vm';
const { parseHTML } = createRequire(import.meta.url)(process.env.TEST_DOM_MODULE || 'linkedom');

const { window, document } = parseHTML('<html><body><div id="chat-messages"><div data-streaming="true"><div class="content"></div></div></div>' +
  '<section id="live-panel" hidden><form id="live-question" hidden></form><div id="live-todos"></div><div id="live-jobs"></div></section></body></html>');
const $ = id => document.getElementById(id);
const listeners = [], errors = [], opened = [], notes = [], requests = [];
const state = { activeSessionId: 's1', streamingSessions: new Set(), subscribe: fn => listeners.push(fn) };
let live = {}, answerStatus = 200;
const timers = [];
const context = vm.createContext({ document, window, CustomEvent: window.CustomEvent, Date,
  setTimeout: fn => timers.push(fn), clearTimeout: () => { timers.length = 0; },
  fetch: async (url, options = {}) => {
    if (options.method === 'POST') { requests.push([url, options.body && JSON.parse(options.body)]); return { ok: answerStatus < 300, status: answerStatus }; }
    return { ok: true, status: 200, json: async () => structuredClone(live) };
  } });
const modules = new Map();
const synthetic = (name, values) => modules.set(name, new vm.SyntheticModule(Object.keys(values), function() {
  for (const [key, value] of Object.entries(values)) this.setExport(key, value);
}, { context }));
synthetic('utils', { $, escapeHtml: s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;'), showConnectionError: text => errors.push(text) });
synthetic('store', { state });
synthetic('child-chat', { openChild: id => opened.push(id) });
synthetic('messages', { answersOf: event => event.answers, renderAnswers: answers => JSON.stringify(answers) });
synthetic('stream-ui', { appendNote: (el, html) => notes.push(html) });
synthetic('settings', { notify: () => {} });
const mod = new vm.SourceTextModule(await readFile(new URL('../static/js/live-panel.js', import.meta.url), 'utf8'), { context });
await mod.link(name => modules.get(name));
await mod.evaluate();
const settle = () => new Promise(resolve => setTimeout(resolve, 5));
const fire = (name, detail) => document.dispatchEvent(new window.CustomEvent(name, { detail }));
const click = el => el.dispatchEvent(new window.Event('click', { bubbles: true }));
const type = (el, value) => { el.value = value; el.dispatchEvent(new window.Event('input', { bubbles: true })); };
const poll = async next => { live = next; const run = timers.pop(); assert(run, 'polling'); run(); await settle(); };

const empty = { running: false, todos: [], jobs: [], question: null };
live = empty;
mod.namespace.initLivePanel();
await settle();
assert.equal($('live-panel').hidden, true);
assert.equal(timers.length, 0, 'an idle chat is not polled');

// --- Task list and jobs ---
const todos = [{ id: '1', content: 'build <x>', status: 'completed' }, { id: '2', content: 'test', status: 'in_progress' },
  { id: '3', content: 'skip', status: 'cancelled' }];
const job = { id: 'proc_1', command: 'make <all>', started_at: 0, output: 'one\r\ntwo\n' };
live = { ...empty, running: true, todos, jobs: [job] };
fire('live-event', { sessionId: 's2', event: 'tool.completed', data: { tool_name: 'todo_list' } });
await settle();
assert.equal($('live-panel').hidden, true, 'another chat');
fire('live-event', { sessionId: 's1', event: 'tool.completed', data: { tool_name: 'todo_list' } });
await settle();
assert.equal($('live-panel').hidden, false);
assert.equal($('live-todos').querySelector('.live-count').textContent, '1/2', 'cancelled work is not counted');
assert.equal($('live-todos').querySelector('.live-text').textContent, 'test');
assert.equal($('live-jobs').querySelector('.live-text code').textContent, 'make <all>');
assert.equal($('live-jobs').querySelector('.live-text small').textContent, 'two');
const kept = $('live-todos').firstElementChild;
await poll(live);
assert.equal($('live-todos').firstElementChild, kept, 'unchanged rows stay in place');
click($('live-jobs').querySelector('.live-stop'));
await settle();
assert.equal(requests.pop()[0], '/api/sessions/s1/jobs/proc_1/stop');
await poll({ ...empty, todos: todos.map(item => ({ ...item, status: 'completed' })) });
assert.equal($('live-panel').hidden, true, 'a finished list goes away with the answer');
assert.equal(timers.length, 0);
fire('subagents-changed', { running: [{ session_id: 'child', goal: 'look', last_tool: 'terminal' }] });
click($('live-jobs').querySelector('.live-child'));
assert.deepEqual(opened, ['child']);
fire('subagents-changed', { running: [] });

// --- One question: a tap answers ---
const ask = (id, ...questions) => ({ question_id: id, questions: questions.map((q, i) => ({ qid: 'q' + i, multi_select: false, choices: [], ...q })) });
const form = $('live-question');
const choice = (n, i) => form.querySelectorAll('fieldset')[n].querySelectorAll('.ask-choice')[i];
const show = async question => { live = { ...empty, running: true, question }; fire('live-event', { sessionId: 's1', event: 'question.asked', data: question }); await settle(); };
await show(ask('a', { question: 'Color?', choices: ['blue', 'green'] }));
assert.equal(form.hidden, false);
answerStatus = 500;
click(choice(0, 1));
await settle();
assert.equal(errors.length, 1);
assert.equal(choice(0, 1).disabled, false, 'can be sent again');
answerStatus = 200;
click(choice(0, 0));
await settle();
assert.deepEqual(requests.pop(), ['/api/sessions/s1/question', { question_id: 'a', answers: { q0: 'blue' } }]);
live = empty;
fire('live-event', { sessionId: 's1', event: 'question.closed', data: { answers: ['blue'] } });
await settle();
assert.equal(form.hidden, true);
assert.deepEqual(notes, ['["blue"]']);

// --- Several questions: collected, then sent; polling keeps what was typed ---
await show(ask('b', { question: 'Color?', choices: ['blue', 'green'] }, { question: 'Parts?', choices: ['x', 'y'], multi_select: true }, { question: 'Name?' }));
const send = form.querySelector('.ask-send');
assert.equal(send.disabled, true);
click(choice(0, 0)); click(choice(0, 1)); click(choice(1, 0)); click(choice(1, 1)); click(choice(1, 0));
type(form.querySelectorAll('.ask-other')[1], ' z ');
assert.equal(send.disabled, false);
await poll(live);
assert.equal(form.querySelectorAll('.ask-other')[1].value, ' z ');
form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
await settle();
assert.deepEqual(requests.pop()[1].answers, { q0: 'green', q1: ['y', 'z'], q2: null });
await show(ask('c', { question: 'Name?' }));
click(form.querySelector('.ask-skip'));
await settle();
assert.deepEqual(requests.pop()[1].answers, { q0: null });

// --- Stop: the card goes at once, although the server still lists the question ---
await show(ask('d', { question: 'Go on?' }));
listeners.forEach(fn => fn(state, state, { type: 'STREAMING_END' }));
assert.equal(form.hidden, true);
await settle();
assert.equal(form.hidden, true);
listeners.forEach(fn => fn(state, state, { type: 'STREAMING_START' })); // joined again: still open
await settle();
assert.equal(form.hidden, false);

// --- Another chat starts clean ---
live = empty;
const previous = { ...state, activeSessionId: 's1' };
state.activeSessionId = 's2';
listeners.forEach(fn => fn(previous, state, { type: 'SET_ACTIVE_SESSION' }));
assert.equal($('live-panel').hidden, true);
await settle();
console.log('PASS live panel');
