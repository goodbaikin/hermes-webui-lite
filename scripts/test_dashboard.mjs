// Run: TEST_DOM_MODULE=<linkedom> node --experimental-vm-modules scripts/test_dashboard.mjs
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
const { parseHTML } = await import(process.env.TEST_DOM_MODULE + '/esm/index.js');
const read = name => readFile(new URL('../static/' + name, import.meta.url), 'utf8');
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)); };

const { document } = parseHTML(await read('index.html'));
const modal = document.getElementById('dashboard');
modal.showModal = () => { modal.open = true; };
modal.close = () => { modal.open = false; modal.dispatchEvent(new document.defaultView.Event('close')); };

const GB = 1024 ** 3;
const job = (id, extra) => ({ id, name: id, enabled: true, state: 'scheduled', next_run_at: '2026-12-26T04:15:00Z', last_run_at: '2026-12-26T03:15:00Z', last_status: 'ok', ...extra });
const replies = {
  '/api/streaming-sessions': { streaming_sessions: ['s1', 's2'] },
  '/api/jobs': { jobs: [job('fine', { profile: 'work' }), job('<b>bad</b>', { last_status: 'error', last_error: 'boom <img src=x>' }),
    job('held', { enabled: false, state: 'paused' }), job('done', { enabled: false, state: 'completed' }), job('busy', { live_execution: {} })] },
  '/api/profiles': { profiles: ['a', 'b'].map(id => ({ id, name: id, provider: 'claude', model: 'm', skill_count: 1, gateway_running: id === 'a' })) },
  '/api/usage-limits': { windows: [{ label: 'Current session', used_percent: 95, reset_at: '2026-12-26T05:40:00Z' }] },
  '/api/webui/host': { cpus: 4, load: 1, memory: { total: 10 * GB, available: 5 * GB }, disk: { total: 100 * GB, free: 5 * GB } },
  '/v1/nodes': { nodes: [{ nodeId: 'main', platform: 'windows' }] },
};
const calls = [], timers = new Set(), asked = [], opened = [];
let agree = false, down = false;
const context = vm.createContext({ document, console, AbortSignal, setTimeout: fn => setImmediate(fn),
  confirm: text => { asked.push(text); return agree; },
  setInterval: fn => { timers.add(fn); return fn; }, clearInterval: fn => timers.delete(fn),
  fetch: async (path, { method }) => {
    calls.push(method + ' ' + path);
    const body = replies[path.split('?')[0]];
    return down && body ? { ok: false, status: 502, json: async () => ({ error: 'down' }) }
      : { ok: true, status: 200, json: async () => body || {} };
  },
});
const synthetic = values => new vm.SyntheticModule(Object.keys(values), function() {
  for (const [key, value] of Object.entries(values)) this.setExport(key, value);
}, { context });
const source = async name => new vm.SourceTextModule(await read('js/' + name + '.js'), { context });
const modules = {
  utils: await source('utils'), 'usage-limits': await source('usage-limits'),
  api: synthetic({ api: async () => null }), 'session-model-picker': synthetic({ getCurrentSessionModelSelection: () => null }),
  store: synthetic({ state: { sessions: [{ id: 's1', title: 'My chat', profile: 'infra' }] } }),
  sidebar: synthetic({ selectSession: id => opened.push(id) }),
};
const dashboard = await source('dashboard');
await dashboard.link(name => modules[name]); await dashboard.evaluate();
dashboard.namespace.initDashboard();

const section = id => document.getElementById('dash-' + id);
const buttons = (id, name) => [...section(id).querySelectorAll('[data-action]')].filter(b => b.dataset.name === name);
const click = async node => { node.dispatchEvent(new document.defaultView.Event('click', { bubbles: true })); await settle(); };

assert.equal(calls.length, 0, 'nothing is fetched until the dashboard opens');
await click(document.getElementById('dashboard-trigger'));
assert.equal(modal.open, true); assert.equal(timers.size, 1);
assert.equal(calls.filter(call => call.includes('usage-limits')).length, 1, 'one quota request per provider');

assert.match(section('running').textContent, /My chat.*infra.*新しいチャット/s);
assert.equal(section('jobs').querySelector('b, img'), null, 'job names and errors are text');
assert.doesNotMatch(section('jobs').textContent, /done/, 'finished one-shots are left out');
const actions = name => buttons('jobs', name).map(b => b.dataset.action).join();
assert.equal(actions('fine'), 'run,pause'); assert.equal(actions('held'), 'resume'); assert.equal(actions('busy'), 'pause');
const alerts = section('alerts').textContent;
for (const text of ['「<b>bad</b>」が前回失敗', 'ゲートウェイが停止（b）', '5h が残り5%', 'ディスクの空き']) assert.ok(alerts.includes(text), text);
assert.doesNotMatch(alerts, /メモリ/);

const details = section('jobs').querySelector('details');
await click(document.getElementById('dash-refresh'));
assert.equal(section('jobs').querySelector('details'), details, 'an unchanged section is not rebuilt');

const posts = () => calls.filter(call => call.startsWith('POST'));
await click(buttons('jobs', 'fine')[0]); await click(buttons('running', 'My chat')[0]);
assert.equal(asked.length, 2); assert.deepEqual(posts(), [], 'run and stop need a confirmation');
agree = true;
await click(buttons('jobs', 'fine')[0]); await click(buttons('jobs', 'held')[0]); await click(buttons('running', 'My chat')[0]);
assert.deepEqual(posts(), ['POST /api/jobs/fine/run?profile=work', 'POST /api/jobs/held/resume', 'POST /api/sessions/s1/run/stop']);

down = true;
await click(document.getElementById('dash-refresh'));
assert.match(section('alerts').textContent, /一部の情報を取得できません/);
assert.match(section('jobs').textContent, /取得できませんでした/);

down = false;
await click(document.getElementById('dash-refresh'));
await click(section('running').querySelector('[data-action="open"]'));
assert.deepEqual(opened, ['s1']); assert.equal(modal.open, false); assert.equal(timers.size, 0, 'closing stops the refresh');
console.log('PASS dashboard: sections, alerts, escaping, action rules, confirmations, partial failure, lifecycle');
