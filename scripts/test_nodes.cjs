// Run: node --experimental-vm-modules scripts/test_nodes.cjs
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.join(__dirname, '..');
class Element {
  constructor(tag = '') { this.tagName = tag; this.children = []; this.listeners = {}; this.attrs = {}; }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  emit(type, extra = {}) { for (const fn of this.listeners[type] || []) fn({ target: this, ...extra }); }
  append(...items) { this.children.push(...items); }
  replaceChildren(...items) { this.children = items; }
  setAttribute(key, value) { this.attrs[key] = value; }
  focus() { document.activeElement = this; }
  showModal() { this.open = true; }
  close() { this.open = false; this.emit('close'); }
  set innerHTML(_) { throw new Error('Node data must never be interpreted as HTML'); }
}
const ids = Object.fromEntries(['modal', 'trigger', 'close', 'refresh', 'note', 'list'].map(id => [id, new Element()]));
const document = {
  getElementById: id => ids[id.replace('nodes-', '')],
  createElement: tag => new Element(tag),
};
const requests = [];
const context = vm.createContext({ document, AbortController,
  fetch: (url, opts) => new Promise((resolve, reject) => requests.push({ url, opts, resolve, reject })),
});
const click = id => ids[id].emit('click');
const flush = () => new Promise(resolve => setImmediate(resolve));
const content = el => [el.textContent || '', ...el.children.map(content)].join(' ');
const reply = (body, extra = {}) => requests.at(-1).resolve({ ok: true, json: async () => body, ...extra });
const row = (nodeId, platform) => ({ nodeId, platform, caps: ['SECRET'], commands: ['SECRET'], token: 'SECRET', cli: 'SECRET' });
const read = name => fs.readFileSync(path.join(root, name), 'utf8');
(async () => {
  const mod = new vm.SourceTextModule(read('static/js/nodes.js'), { context });
  await mod.link(() => { throw new Error('Inventory needs no credential or API imports'); });
  await mod.evaluate(); mod.namespace.initNodes();
  assert.equal(requests.length, 0, 'Fetch only on opening');
  click('trigger');
  assert.equal(ids.modal.open, true); assert.equal(document.activeElement, ids.close);
  assert.match(ids.note.textContent, /Loading/); assert.equal(ids.refresh.disabled, true);
  assert.equal(requests[0].url, '/v1/nodes');
  assert.equal(requests[0].opts.method, 'GET'); assert.equal(requests[0].opts.cache, 'no-store');
  assert.equal(requests[0].opts.headers, undefined, 'No backend credentials');
  const maliciousName = '<img src=x onerror=evil()>', maliciousOS = '<script>evil()</script>';
  reply({ ok: true, nodes: [row(maliciousName, maliciousOS), row('win-pc', 'win32'), row('mac', 'darwin'), row('linux', 'linux')] });
  await flush();
  assert.equal(ids.list.children.length, 4);
  assert.equal(ids.list.children[0].tagName, 'li');
  assert.equal(ids.list.children[0].children[0].textContent, maliciousName);
  assert.equal(ids.list.children[0].children[1].textContent, 'OS: ' + maliciousOS);
  assert.doesNotMatch(content(ids.list), /SECRET/);
  assert.match(content(ids.list), /win-pc.*Windows.*mac.*macOS.*linux.*Linux/);
  assert.equal(ids.refresh.disabled, false);
  click('refresh'); reply({ ok: true, nodes: [] }); await flush();
  assert.equal(ids.list.children.length, 0); assert.equal(ids.note.textContent, 'No nodes available.');
  click('refresh'); reply({ ok: true, nodes: [{ nodeId: 'id-only' }] }); await flush();
  assert.match(content(ids.list), /id-only.*OS: Unknown/);
  for (const body of [null, {}, { ok: false, nodes: [] }, { ok: true, nodes: {} },
    { ok: true, nodes: [null] }, { ok: true, nodes: [{}] }, { ok: true, nodes: [{ nodeId: ' ' }] },
    { ok: true, nodes: [row('id', {})] }, { ok: true, nodes: [row(123, 'linux')] }]) {
    click('refresh'); reply(body); await flush();
    assert.equal(ids.note.attrs.role, 'alert'); assert.match(ids.note.textContent, /Unable to load/);
    assert.equal(ids.list.children.length, 0); assert.equal(ids.refresh.disabled, false);
  }
  for (const failure of ['http', 'network', 'json']) {
    click('refresh');
    if (failure === 'network') requests.at(-1).reject(new TypeError('SECRET'));
    else reply(null, failure === 'http' ? { ok: false, status: 503 } : { json: async () => { throw new Error('SECRET'); } });
    await flush(); assert.equal(ids.note.attrs.role, 'alert'); assert.doesNotMatch(ids.note.textContent, /SECRET/);
  }
  click('refresh'); reply({ ok: true, nodes: [] }); await flush();
  assert.equal(ids.note.attrs.role, 'status'); assert.equal(ids.note.textContent, 'No nodes available.');
  click('refresh'); const stale = requests.at(-1);
  click('close'); assert.equal(ids.modal.open, false); assert.equal(stale.opts.signal.aborted, true);
  assert.equal(document.activeElement, ids.trigger);
  click('trigger'); const fresh = requests.at(-1);
  stale.resolve({ ok: true, json: async () => ({ ok: true, nodes: [row('stale', 'linux')] }) });
  await flush(); assert.match(ids.note.textContent, /Loading/); assert.equal(ids.refresh.disabled, true);
  fresh.resolve({ ok: true, json: async () => ({ ok: true, nodes: [row('fresh', 'linux')] }) });
  await flush(); assert.match(content(ids.list), /fresh/); assert.doesNotMatch(content(ids.list), /stale/);
  let prevented = false;
  ids.modal.emit('cancel', { preventDefault() { prevented = true; } });
  assert.equal(prevented, true); assert.equal(ids.modal.open, false); assert.equal(document.activeElement, ids.trigger);
  click('trigger'); ids.modal.emit('click', { target: ids.list }); assert.equal(ids.modal.open, true);
  ids.modal.emit('click'); assert.equal(ids.modal.open, false, 'Backdrop closes');
  const html = read('static/index.html'), app = read('static/js/app.js'), css = read('static/css/settings.css');
  for (const id of Object.keys(ids)) assert.match(html, new RegExp('id="nodes-' + id + '"'));
  assert.match(html, /<dialog id="nodes-modal" aria-labelledby="nodes-title">/);
  assert.match(html, /"nodes": "\/static\/js\/nodes.js\?v=\{\{VERSION\}\}"/);
  assert.match(app, /import \{ initNodes \} from 'nodes';/); assert.match(app, /initNodes\(\);/);
  assert.match(css, /max-width: 90vw/); assert.match(css, /#nodes-list li \{[^}]*flex-wrap: wrap[^}]*overflow-wrap: anywhere/);
  assert.match(css, /#nodes-modal button \{ min-height: 44px/);
  assert.match(css, /#nodes-modal \{[^}]*margin: auto/, 'Center despite global margin reset');
  console.log('PASS nodes: loading/list/empty/refresh, malformed/HTTP/network/JSON errors, safe text, close/Escape lifecycle, stale replies, integration wiring');
})().catch(error => { console.error(error); process.exitCode = 1; });
