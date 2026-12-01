// Execute the real terminal functions and app state subscriber with fake IO.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
const root = new URL('../', import.meta.url);
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return {promise, resolve}; };
const sockets = [], terms = [], scripts = [];
const element = () => ({style: {}, classList: {remove() {}}, appendChild(c) { c.parentNode = this; }, removeChild(c) { c.parentNode = null; }});
const els = Object.fromEntries(['terminal-panel', 'terminal-container', 'terminal-toggle-btn', 'landing-view'].map(id => [id, element()]));
els['landing-view'].style.display = 'none';
class Terminal {
  constructor() { this.writes = []; terms.push(this); }
  loadAddon() {} open() {} dispose() { this.disposed = true; }
  onData(fn) { this.input = fn; } writeln() {} scrollToBottom() {} clear() {}
  write(text, callback) { this.writes.push(text); callback(); }
}
class Socket {
  static OPEN = 1;
  constructor(url) { this.url = url; this.readyState = 1; this.sent = []; sockets.push(this); }
  close() { this.readyState = 3; this.closed = true; }
  send(data) { this.sent.push(data); }
}
const ctx = {console, Terminal, FitAddon: {FitAddon: class {fit() {}}}, WebSocket: Socket, Blob, ArrayBuffer, TextDecoder,
  location: {protocol: 'https:', host: 'fixture'}, state: {activeSessionId: 'a', currentProfile: 'default', sessions: []},
  document: {getElementById: id => els[id], createElement: element, fonts: {ready: Promise.resolve()}, head: {appendChild: s => scripts.push(s)}},
  ResizeObserver: class {observe() {}}, setInterval: () => 1, clearInterval() {}, setTimeout: () => 1,
  updateSendButton() {}, streamClient: {disconnect() {}}, persistSplitSession() {},
  _handleSessionSwitch() { assert(sockets.at(-1).closed, 'old input closed before history load'); return new Promise(() => {}); }};
ctx.window = ctx;
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(new URL('static/js/terminal.js', root), 'utf8'), ctx);
ctx.state.subscribe = fn => { ctx.subscriber = fn; };
const app = fs.readFileSync(new URL('static/js/app.js', root), 'utf8');
vm.runInContext('let _syncRequest=0, _sessionSelection=0, _sessionLoad;\n' + app.slice(app.indexOf('state.subscribe('), app.indexOf('\n});', app.indexOf('state.subscribe(')) + 4), ctx);
const select = id => {
  const old = {...ctx.state}; ctx.state.activeSessionId = id;
  ctx.subscriber(old, ctx.state, {type: 'SET_ACTIVE_SESSION'});
};
ctx.initTerminal('a');
await ctx.toggleTerminal();
const oldTerm = terms.at(-1), oldWs = sockets.at(-1), blob = deferred();
const delayedBlob = new Blob(['old']); delayedBlob.text = () => blob.promise;
oldWs.onmessage({data: delayedBlob});
const fonts = deferred(); ctx.document.fonts.ready = fonts.promise;
select('b');
assert(oldWs.closed && oldTerm.disposed && ctx.isTerminalOpen());
oldTerm.input('must-not-send'); assert.equal(oldWs.sent.length, 0);
select('c'); fonts.resolve(); await new Promise(setImmediate);
assert.equal(sockets.length, 2); assert.match(sockets.at(-1).url, /\/c\?/);
oldTerm.input('must-not-reach-c'); assert.equal(sockets.at(-1).sent.length, 0);
blob.resolve('old output'); await new Promise(setImmediate);
assert.deepEqual(terms.at(-1).writes, []);
const current = terms.at(-1); current.input('new input');
assert.deepEqual(sockets.at(-1).sent, ['new input']);
ctx.initTerminal('b'); assert(!current.disposed, 'stale session callback ignored');
ctx.closeTerminal(); const count = sockets.length;
select('d'); await Promise.resolve(); assert(!ctx.isTerminalOpen()); assert.equal(sockets.length, count);
// Close during the font await; completion must not resurrect terminal input.
const pendingFonts = deferred(); ctx.document.fonts.ready = pendingFonts.promise;
const opening = ctx.toggleTerminal(); ctx.closeTerminal(); pendingFonts.resolve(); await opening;
assert.equal(sockets.length, count);
// Switch while xterm scripts load, including Terminal loaded but FitAddon pending.
ctx.Terminal = null; ctx.FitAddon = null;
const loading = ctx.toggleTerminal();
ctx.Terminal = Terminal; select('e');
assert(ctx.isTerminalOpen()); ctx.closeTerminal();
for (const script of [...scripts]) script.onload();
ctx.FitAddon = {FitAddon: class {fit() {}}};
for (const script of scripts.filter(s => s.src.includes('xterm-addon-fit'))) script.onload();
await loading; await Promise.resolve();
assert.equal(sockets.length, count); assert(!ctx.isTerminalOpen());
console.log('PASS immediate switch isolation, open-state reconnect, stale font/script/blob/input guards');
