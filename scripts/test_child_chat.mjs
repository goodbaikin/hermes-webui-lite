// Run: TEST_DOM_MODULE=/path/to/linkedom node --experimental-vm-modules scripts/test_child_chat.mjs
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import vm from 'node:vm';
const { parseHTML } = createRequire(import.meta.url)(process.env.TEST_DOM_MODULE || 'linkedom');

const { window, document } = parseHTML('<html><body><button id="parent-crumb" hidden><span></span></button><div id="chat-messages"></div></body></html>');
const $ = id => document.getElementById(id);
const chat = $('chat-messages');
Object.assign(chat, { scrollTop: 0 });
let scrollHeight = 100;
Object.defineProperty(chat, 'scrollHeight', { get: () => scrollHeight });
Object.defineProperty(chat, 'clientHeight', { get: () => 100 });
const subscribers = [], timers = [], loads = [], errors = [], opened = [], events = [], posts = [];
const state = { activeSessionId: 'parent', sessions: [{ id: 'parent' }], subscribe: fn => subscribers.push(fn) };
const update = next => { const prev = { ...state }; Object.assign(state, next); subscribers.forEach(fn => fn(prev, state)); };
const waiting = new Map();
let routed = true;
let server = { id: 'kid', message_count: 2, subagent: { running: true, parent_session_id: 'parent', parent_title: '親' } };
const context = vm.createContext({ window, document, console, CustomEvent: window.CustomEvent,
  setTimeout: fn => timers.push(fn), clearTimeout: () => { timers.length = 0; },
  fetch: async (url, options) => { posts.push([url, options.method]); return { ok: true, status: 200 }; } });
const modules = new Map();
const synthetic = (name, values) => modules.set(name, new vm.SyntheticModule(Object.keys(values), function() {
  for (const [key, value] of Object.entries(values)) this.setExport(key, value);
}, { context }));
synthetic('utils', { $, showConnectionError: message => errors.push(message) });
synthetic('store', { state });
synthetic('messages', { loadMessages: async options => { loads.push(options.sessionId); } });
synthetic('sidebar', {
  adoptSession: async id => {
    update({ sessions: [...state.sessions.filter(s => s.id !== id), structuredClone(server)] });
    return server;
  },
  routeChat: (id, how) => routed && !!opened.push(how + ' ' + id), selectSession: id => opened.push('here ' + id) });
synthetic('steer', { waitingFor: () => waiting });
document.addEventListener('steer-event', e => { events.push(e.detail.event); waiting.delete(e.detail.data.steer_id); });
const mod = new vm.SourceTextModule(await readFile(new URL('../static/js/child-chat.js', import.meta.url), 'utf8'), { context });
await mod.link(name => modules.get(name));
await mod.evaluate();
const { initChildChat, childRunning, openChild, stopChild } = mod.namespace;
const poll = async () => { const [fn] = timers.splice(0); await fn(); };

initChildChat();
assert.equal($('parent-crumb').hidden, true);
openChild('kid');
routed = false; openChild('kid');
assert.deepEqual(opened, ['beside kid', 'here kid'], 'beside the parent, or in place without panes');

update({ activeSessionId: 'kid', sessions: [...state.sessions, structuredClone(server)] });
assert.equal($('parent-crumb').hidden, false);
assert.equal($('parent-crumb').textContent, '親');
assert.equal(childRunning('kid'), true);
await poll();
assert.deepEqual(loads, ['kid']);
await poll();
assert.equal(loads.length, 1, 'nothing new: the page is left alone');
server.message_count = 3; scrollHeight = 1000;
await poll();
assert.equal(loads.length, 1, 'the user is reading further up');
scrollHeight = 100;
waiting.set('a', 'use tabs'); waiting.set('b', 'late words');
chat.innerHTML = '<div class="message-wrap user"><span class="text-accumulator">use tabs</span></div>';
await poll();
assert.equal(loads.length, 2);
assert.deepEqual([...waiting.keys()], ['b'], 'only the message the child read is settled');
await stopChild('kid');
assert.deepEqual(posts, [['/api/sessions/kid/run/stop', 'POST']]);
await new Promise(resolve => setImmediate(resolve));
server = { ...server, subagent: { ...server.subagent, running: false } };
await poll();
assert.equal(waiting.size, 0);
assert.equal(errors.length, 1, 'the user hears that the parent got the unread message');
assert.equal(timers.length, 0, 'a finished child is not polled');
$('parent-crumb').dispatchEvent(new window.Event('click'));
assert.equal(opened.at(-1), 'here parent');
console.log('PASS child chat: opens beside the parent, follows a running child, settles messages, stops');
