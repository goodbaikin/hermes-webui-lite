// Run: TEST_DOM_MODULE=/path/to/linkedom node --experimental-vm-modules scripts/test_panes.mjs
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import vm from 'node:vm';
const { parseHTML } = createRequire(import.meta.url)(process.env.TEST_DOM_MODULE || 'linkedom');

const source = await readFile(new URL('../static/js/panes.js', import.meta.url), 'utf8');
const settle = () => new Promise(resolve => setImmediate(resolve));

// One page load. `saved` is the localStorage shared by reloads.
async function boot({ saved = new Map(), hash = '', search = '', narrow = false, embedded = false } = {}) {
  const { window, document } = parseHTML('<html><body class="' + (embedded ? 'split-pane-mode' : '') + '"><button id="home-btn"></button>' +
    '<div id="workspace"><div id="main"></div><div id="pane-ring"></div><div id="pane-drop"></div></div><div id="pane-ghost"></div>' +
    '<textarea id="chat-input"></textarea><textarea id="landing-input"></textarea></body></html>');
  const $ = id => document.getElementById(id);
  const listeners = [], sent = [], upward = [], cleared = [];
  const parent = { postMessage: message => upward.push(message) };
  const location = { origin: 'http://test', hash, search };
  const win = { location, parent, innerWidth: narrow ? 744 : 1280,
    matchMedia: () => ({ matches: narrow, addEventListener() {} }),
    addEventListener: (type, fn) => type === 'message' && listeners.push(fn) };
  $('workspace').getBoundingClientRect = () => ({ left: 0, top: 0, width: 1200, height: 800 });
  const create = document.createElement.bind(document);
  document.createElement = tag => {
    const el = create(tag);
    if (tag === 'iframe') {
      const contentWindow = { postMessage: message => sent.push([el, message]) };
      Object.defineProperty(el, 'contentWindow', { get: () => contentWindow });
    }
    return el;
  };
  const subscribers = [];
  const state = { activeSessionId: null, attachments: [], sessions: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].map(id => ({ id, title: 'Chat ' + id })),
    subscribe: fn => subscribers.push(fn), dispatch() {} };
  const show = id => { const prev = { ...state }; state.activeSessionId = id; subscribers.forEach(fn => fn(prev, state)); };
  let router;
  const context = vm.createContext({ window: win, document, console, location, URLSearchParams, queueMicrotask, setTimeout,
    localStorage: { getItem: key => saved.get(key) ?? null, setItem: (key, value) => saved.set(key, value) } });
  const stubs = {
    utils: { $, escapeHtml: text => String(text) }, store: { state },
    storage: { storage: { landingKey: 'landing', clearDraft: key => cleared.push(key) } },
    input: { renderAttachments() {} }, dashboard: { openHome: () => { document.body.classList.add('home-open'); show(null); } },
    sidebar: { chatStatus: id => ({ b: 'running', c: 'unread' })[id] || '', closeSidebar() {}, loadSessions() {}, renderSessions: () => router?.changed?.(),
      selectHere: show, setChatRouter: value => { router = value; }, showNewChat: () => show(null), toggleSidebar() {} },
  };
  const mod = new vm.SourceTextModule(source, { context });
  await mod.link(name => new vm.SyntheticModule(Object.keys(stubs[name]), function() {
    for (const [key, value] of Object.entries(stubs[name])) this.setExport(key, value);
  }, { context }));
  await mod.evaluate();
  const start = mod.namespace.initPanes();
  if (start !== 'landing' && start !== 'home') show(start);
  mod.namespace.panesReady();
  await settle();
  const frames = () => [...document.querySelectorAll('iframe')];
  const message = async (sourceWindow, data) => {
    listeners.forEach(fn => fn({ origin: 'http://test', source: sourceWindow, data }));
    await settle();
  };
  return {
    start, state, router, sent, upward, cleared, saved, show, frames, message, document, parent, $,
    storage: stubs.storage.storage,
    open: async (target, how) => { router.open(target, how); await settle(); },
    ready: (el, target, extra) => message(el.contentWindow, { type: 'hermes-tab-state', target, title: 'Chat ' + target, ...extra }),
    // Titles per bar, the active one starred.
    bars: () => [...document.querySelectorAll('.pane-bar')].map(bar => [...bar.querySelectorAll('.pane-tab')]
      .map(tab => (tab.classList.contains('active') ? '*' : '') + tab.querySelector('.pane-tab-title').textContent).join(' ')),
    click: async (selector, index = 0) => {
      document.querySelectorAll(selector)[index].dispatchEvent(new document.defaultView.Event('click', { bubbles: true }));
      await settle();
    },
  };
}

// One chat looks as before: no bar, no iframe.
let page = await boot({ hash: '#a' });
assert.equal(page.start, 'a');
assert.deepEqual([page.bars(), page.frames().length], [[], 0]);
await page.open('b');
assert.equal(page.state.activeSessionId, 'b', 'the current tab is reused');
assert.equal(page.frames().length, 0);

// A new tab gets an iframe; choosing an open chat goes to its tab.
await page.open('c', 'tab');
assert.deepEqual(page.bars(), ['Chat b *Chat c']);
const [frame] = page.frames();
assert.match(frame.src, /^\/\?pane=1&tab=\w+#c$/);
assert(page.document.body.classList.contains('view-hidden'));
assert.equal(page.router.focused(), 'c');
assert.equal(page.document.querySelector('.pane-tab .session-status').dataset.status, 'running');
await page.open('b');
assert.deepEqual(page.bars(), ['*Chat b Chat c']);
assert.equal(page.document.querySelectorAll('.pane-tab [data-status="unread"]').length, 1, 'unread shows on a hidden tab only');
assert.equal(page.state.activeSessionId, 'b');

// A chat picked while the iframe loads is sent once it is ready; later ones at once.
await page.open('c');
await page.open('d');
assert.equal(page.sent.length, 0);
await page.ready(frame, 'c');
assert.equal(page.sent.find(([, m]) => m.type === 'hermes-tab-show')[1].target, 'd');
await page.ready(frame, 'd');
assert.deepEqual(page.bars(), ['Chat b *Chat d']);
// A new chat created inside the iframe is followed.
await page.ready(frame, 'e');
assert.deepEqual(page.bars(), ['Chat b *Chat e']);

// Splitting, then a click in the other pane moves the focus.
await page.click('[data-pane-action="split"]');
assert.deepEqual(page.bars(), ['Chat b *Chat e', '*New chat']);
assert(page.document.body.classList.contains('panes-split'));
await page.message(frame.contentWindow, { type: 'hermes-split-pane-active' });
assert.equal(page.router.focused(), 'e');
await page.open('landing', 'tab');
assert.deepEqual(page.bars(), ['Chat b Chat e *New chat', '*New chat'], 'several new chats may be open');
const tabIds = [...page.document.querySelectorAll('.pane-tab')].map(el => el.dataset.tab);
assert.equal(new Set(page.frames().map(el => el.src)).size, 3);

// Reload: same tabs, only visible ones are loaded, #main keeps its chat without stealing the focus.
let again = await boot({ saved: page.saved, hash: '#b' });
assert.equal(again.start, 'b');
assert.deepEqual(again.bars(), page.bars());
assert.equal(again.frames().length, 2);
assert.equal(again.router.focused(), 'landing');
assert.equal(again.storage.landingKey, 'landing:' + tabIds[0]);
// A link to another chat goes to its tab.
again = await boot({ saved: new Map(page.saved), hash: '#e' });
assert.equal(again.router.focused(), 'e'); assert.equal(again.start, 'b');
// Narrow: one bar with every tab, one view.
again = await boot({ saved: new Map(page.saved), hash: '#b', narrow: true });
assert.deepEqual(again.bars(), ['Chat b Chat e *New chat New chat']);
assert.equal(again.frames().length, 1);
assert.equal(again.document.querySelector('[data-pane-action="split"]'), null);

// Closing: the last tab of a pane removes the pane, #main is reused by the next tab.
await page.click('.pane-close', 3);
assert.deepEqual(page.bars(), ['Chat b Chat e *New chat']);
assert(page.cleared.includes('landing:' + tabIds[3]));
await page.click('.pane-close', 0);
assert.equal(page.state.activeSessionId, null);
await page.open('f', 'tab');
assert.equal(page.state.activeSessionId, 'f');
assert.equal(page.document.body.classList.contains('view-hidden'), false);
// A deleted chat takes its tab along.
page.router.deleted('e'); await settle();
assert.deepEqual(page.bars(), ['New chat *Chat f']);
await page.click('.pane-close', 0);
assert.deepEqual([page.bars(), page.frames().length], [[], 0]);

// Hidden iframes are unloaded beyond the limit, but not one holding unsent files.
page = await boot({ hash: '#a' });
await page.open('b', 'tab');
await page.ready(page.frames()[0], 'b', { keep: true });
for (const id of ['c', 'd', 'e', 'f', 'g']) await page.open(id, 'tab');
const loaded = page.frames().map(el => el.src.split('#')[1]);
assert.deepEqual(loaded, ['b', 'd', 'e', 'f', 'g']);
await page.open('c');
assert(page.frames().some(el => el.src.endsWith('#c')), 'an unloaded tab loads again when shown');

// Subagents open beside, and the next one reuses that tab.
page = await boot({ hash: '#a' });
await page.open('b', 'beside');
assert.deepEqual(page.bars(), ['*Chat a', '*Chat b']);
await page.ready(page.frames()[0], 'b', { agent: true });
await page.message(page.frames()[0].contentWindow, { type: 'hermes-tab-open', target: 'a' });
assert.equal(page.router.focused(), 'a', 'back to the parent goes to its tab');
await page.open('c', 'beside');
assert.deepEqual(page.bars(), ['*Chat a', '*Chat c']);

// Broken storage falls back to one tab.
for (const text of ['{', '{"root":{"tabs":[]}}', '{"root":{"dir":"row","ratio":0.5,"a":{"tabs":[]}}}']) {
  assert.deepEqual((await boot({ saved: new Map([['hermes_tabs', text]]), hash: '#a' })).bars(), []);
}

// Inside an iframe: requests go up, views come from the parent, foreign windows are ignored.
const child = await boot({ embedded: true, search: '?pane=1&tab=t1', hash: '#b' });
assert.equal(child.start, 'b'); assert.equal(child.storage.landingKey, 'landing:t1');
assert.equal(child.upward.at(-1).target, 'b');
await child.open('c');
assert.equal(child.state.activeSessionId, 'b'); assert.deepEqual({ ...child.upward.at(-1) }, { type: 'hermes-tab-open', target: 'c', how: undefined });
await child.message({}, { type: 'hermes-tab-show', target: 'd' });
assert.equal(child.state.activeSessionId, 'b');
await child.message(child.parent, { type: 'hermes-tab-show', target: 'c' });
assert.equal(child.upward.at(-1).target, 'c');
await child.message(child.parent, { type: 'hermes-tab-view', visible: false, split: false });
assert(child.document.body.classList.contains('view-hidden'));
assert.equal((await boot({ embedded: true, search: '?pane=1&tab=t1&landing=1' })).start, 'landing');
console.log('PASS panes: tabs, split, focus, reload, narrow, close, unload, subagents, bad storage, embedded side');
