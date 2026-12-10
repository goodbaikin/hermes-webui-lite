// Run: TEST_DOM_MODULE=/path/to/linkedom node --experimental-vm-modules scripts/test_find_shortcut.mjs
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import vm from 'node:vm';
const { parseHTML } = createRequire(import.meta.url)(process.env.TEST_DOM_MODULE || 'linkedom');

const { window, document } = parseHTML('<html><body><button id="find-btn" aria-expanded="false"></button><span id="find-btn-count"></span>' +
  '<div id="find-panel" hidden><input id="find-input"><div id="find-results"></div></div><textarea id="chat-input"></textarea></body></html>');
const btn = document.getElementById('find-btn');
let visible = true;
Object.defineProperty(btn, 'offsetParent', { get: () => (visible ? document.body : null) });
const state = { activeSessionId: 's1', organizer: { pins: {} }, subscribe() {} };
const context = vm.createContext({ window, document, console, setTimeout, clearTimeout });
const modules = new Map();
const synthetic = (name, values) => modules.set(name, new vm.SyntheticModule(Object.keys(values), function() {
  for (const [key, value] of Object.entries(values)) this.setExport(key, value);
}, { context }));
synthetic('utils', { $: id => document.getElementById(id), escapeHtml: s => String(s) });
synthetic('store', { state });
synthetic('api', { api: async () => ({ results: [] }) });
synthetic('messages', { jumpToMessage: async () => true });
synthetic('organizer', { chatKey: id => id, pinsOf: () => ({}), togglePin: async () => {} });
const mod = new vm.SourceTextModule(await readFile(new URL('../static/js/find-panel.js', import.meta.url), 'utf8'), { context });
await mod.link(name => modules.get(name));
await mod.evaluate();
mod.namespace.initFindPanel();

const panel = document.getElementById('find-panel');
const input = document.getElementById('find-input');
// linkedom has no focus model: track it on the field the test cares about.
let focused = null;
Object.defineProperty(document, 'activeElement', { get: () => focused, configurable: true });
input.focus = () => { focused = input; };
input.select = () => {};
const press = (init) => {
  const event = new window.Event('keydown', { bubbles: true, cancelable: true });
  Object.assign(event, { key: 'f', ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...init });
  document.dispatchEvent(event);
  return event.defaultPrevented;
};

assert.equal(press({ ctrlKey: true }), true, 'Ctrl+F is taken over in a chat');
assert.equal(panel.hidden, false);
assert.equal(document.activeElement, input);
assert.equal(press({ ctrlKey: true }), false, 'again inside the field: the browser find');
panel.hidden = true; btn.setAttribute('aria-expanded', 'false'); focused = null;
assert.equal(press({ metaKey: true }), true, 'Cmd+F on iPad and Mac');
panel.hidden = true;
assert.equal(press({ ctrlKey: true, shiftKey: true }), false, 'other chords are left alone');
assert.equal(press({ key: 'g', ctrlKey: true }), false);
visible = false;
assert.equal(press({ ctrlKey: true }), false, 'landing view: no chat header, browser find');
visible = true; state.activeSessionId = null;
assert.equal(press({ ctrlKey: true }), false, 'no chat open');
assert.equal(panel.hidden, true);
console.log('PASS find shortcut: Ctrl/Cmd+F opens chat search, second press and non-chat views fall through');
