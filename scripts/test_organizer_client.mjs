// Run: TEST_DOM_MODULE=/path/to/linkedom node --experimental-vm-modules scripts/test_organizer_client.mjs
// Landing project choice, legacy pin migration and chat pin toggling against a fake organizer API.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import vm from 'node:vm';
const { parseHTML } = createRequire(import.meta.url)(process.env.TEST_DOM_MODULE || 'linkedom');

const html = await readFile(new URL('../static/index.html', import.meta.url), 'utf8');
const { window, document } = parseHTML(html.replace(/<script[\s\S]*?<\/script>/g, ''));
const store = new Map([['hermes_pinned_sessions', JSON.stringify(['s-new', 'gone'])]]);
const server = { projects: { p1: { name: 'Work' } }, chat_projects: {}, pins: {}, pinned_chats: ['older'] };
const calls = [];
async function api(method, path, body) {
  calls.push([method, path, body]);
  const m = path.match(/^\/webui\/chats\/([^/]+)\/(project|pin)$/);
  if (path === '/webui/projects' && method === 'POST') server.projects.p2 = { name: body.name };
  else if (m && m[2] === 'project') server.chat_projects[decodeURIComponent(m[1])] = body.project_id;
  else if (m && m[2] === 'pin') {
    const key = decodeURIComponent(m[1]);
    server.pinned_chats = server.pinned_chats.filter(k => k !== key);
    if (method === 'PUT') server.pinned_chats.unshift(key);
  } else if (path === '/webui/pinned-chats') server.pinned_chats.push(...body.chat_ids.filter(k => !server.pinned_chats.includes(k)));
  return structuredClone(server);
}
const subscribers = [];
const state = {
  activeSessionId: null, organizer: { projects: {}, chat_projects: {}, pins: {}, pinned_chats: [] },
  sessions: [{ id: 's-new', lineage_root_id: 'root-a' }],
  subscribe: fn => subscribers.push(fn),
  dispatch(action) {
    const prev = { ...this };
    if (action.type === 'SET_ORGANIZER') this.organizer = action.payload;
    subscribers.forEach(fn => fn(prev, this, action));
  },
};
const context = vm.createContext({ window, document, console, structuredClone,
  localStorage: { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: k => store.delete(k) } });
const modules = new Map();
const synthetic = (name, values) => modules.set(name, new vm.SyntheticModule(Object.keys(values), function() {
  for (const [key, value] of Object.entries(values)) this.setExport(key, value);
}, { context }));
synthetic('utils', { $: id => document.getElementById(id), escapeHtml: s => String(s) });
synthetic('store', { state });
synthetic('api', { api });
const mod = new vm.SourceTextModule(await readFile(new URL('../static/js/organizer.js', import.meta.url), 'utf8'), { context });
await mod.link(name => modules.get(name));
await mod.evaluate();
const org = mod.namespace;
org.initOrganizer();
await new Promise(resolve => setImmediate(resolve));

// Landing: pick a project before the chat exists, then the created session is filed in it.
const chip = document.getElementById('landing-project-trigger');
const menu = document.getElementById('landing-project-menu');
const click = el => el.dispatchEvent(new window.Event('click', { bubbles: true }));
assert.equal(document.getElementById('landing-project-label').textContent, 'プロジェクトなし');
click(chip);
assert.equal(menu.hidden, false);
assert.equal(menu.querySelector('[data-action="rename"]'), null, 'no rename/delete before a chat exists');
click(menu.querySelector('[data-action="assign"][data-id="p1"]'));
await new Promise(resolve => setImmediate(resolve));
assert.equal(document.getElementById('landing-project-label').textContent, 'Work');
document.dispatchEvent(new window.CustomEvent('session-created', { detail: { session: { id: 's-1' } } }));
await new Promise(resolve => setImmediate(resolve));
assert.equal(server.chat_projects['s-1'], 'p1');
assert.equal(document.getElementById('landing-project-label').textContent, 'プロジェクトなし', 'the choice is used once');

// Landing: create a project from the chip; no chat is filed until the session exists.
context.prompt = () => ' New ';
click(chip);
click(menu.querySelector('[data-action="create"]'));
await new Promise(resolve => setImmediate(resolve));
assert.equal(JSON.stringify(calls.at(-1)), JSON.stringify(['POST', '/webui/projects', { name: 'New' }]));
assert.equal(document.getElementById('landing-project-label').textContent, 'New');
document.dispatchEvent(new window.CustomEvent('session-created', { detail: { session: { id: 's-2', lineage_root_id: 'root-2' } } }));
await new Promise(resolve => setImmediate(resolve));
assert.equal(server.chat_projects['root-2'], 'p2');

// Legacy browser pins move to the server once, mapped to lineage roots, then leave localStorage.
await org.migrateLocalChatPins();
assert.deepEqual(server.pinned_chats, ['older', 'root-a', 'gone']);
assert.equal(store.has('hermes_pinned_sessions'), false);
const before = calls.length;
await org.migrateLocalChatPins();
assert.equal(calls.length, before, 'nothing left to migrate');

await org.toggleChatPin('root-2');
assert.deepEqual([...state.organizer.pinned_chats], ['root-2', 'older', 'root-a', 'gone']);
await org.toggleChatPin('root-2');
assert.deepEqual([...state.organizer.pinned_chats], ['older', 'root-a', 'gone']);
console.log('PASS organizer client: landing project choice/creation, one-shot pin migration, server chat pins');
