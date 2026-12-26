// Run: TEST_DOM_MODULE=<linkedom> node --experimental-vm-modules scripts/test_dashboard.mjs
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
const { parseHTML } = await import(process.env.TEST_DOM_MODULE + '/esm/index.js');
const read = name => readFile(new URL('../static/' + name, import.meta.url), 'utf8');
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)); };

const { document } = parseHTML(await read('index.html'));
const home = document.getElementById('home-view');
const localDay = back => { const d = new Date(); d.setDate(d.getDate() - back); return d.toLocaleDateString('sv-SE'); };
const usage = (back, chat, profile, cost, extra) => ({ day: localDay(back), chat_id: chat, title: chat && 'T-' + chat, profile, source: 'webui', task: '', model: 'opus[1m]',
  api_calls: 2, input_tokens: 10, output_tokens: 90, cache_read_tokens: 900, cache_write_tokens: 0, estimated_cost: cost, ...extra });

const GB = 1024 ** 3;
const job = (id, extra) => ({ id, name: id, enabled: true, state: 'scheduled', next_run_at: '2026-12-26T04:15:00Z', last_run_at: '2026-12-26T03:15:00Z', last_status: 'ok', ...extra });
const replies = {
  '/api/streaming-sessions': { streaming_sessions: ['s1', 's2'] },
  '/api/jobs': { jobs: [job('fine', { profile: 'work' }), job('<b>bad</b>', { last_status: 'error', last_error: 'boom <img src=x>' }),
    job('held', { enabled: false, state: 'paused' }), job('done', { enabled: false, state: 'completed' }), job('busy', { live_execution: {} })] },
  '/api/profiles': { profiles: ['a', 'b'].map(id => ({ id, name: id, provider: 'claude', model: 'm', skill_count: 1, gateway_running: id === 'a' })) },
  '/api/usage-limits': { windows: [{ label: 'Current session', used_percent: 95, reset_at: '2026-12-26T05:40:00Z' }] },
  '/api/webui/host': { cpus: 4, load: 1, memory: { total: 10 * GB, available: 5 * GB }, disk: { total: 100 * GB, free: 5 * GB } },
  '/api/usage': { rows: [usage(0, 's1', 'infra', 6), usage(1, '<i>x</i>', 'work', 2, { source: 'cron' }),
    usage(1, 's1', 'infra', 2, { task: 'background_review' }), usage(8, 's1', 'infra', 5), usage(20, 'old', 'infra', 85)] },
  '/v1/nodes': { nodes: [{ nodeId: 'main', platform: 'windows' }] },
};
const saved = new Map(), subscribers = [];
const calls = [], timers = new Set(), asked = [], opened = [];
let agree = false, down = false;
const context = vm.createContext({ document, console, AbortSignal, Event: document.defaultView.Event, setTimeout: fn => setImmediate(fn),
  history: { replaceState: (_, __, url) => { context.url = url; } },
  localStorage: { getItem: key => saved.get(key) ?? null, setItem: (key, value) => saved.set(key, value) },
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
  'usage-report': await source('usage-report'),
  store: synthetic({ state: { sessions: [{ id: 's1', title: 'My chat', profile: 'infra' }], subscribe: fn => subscribers.push(fn) } }),
  sidebar: synthetic({
    selectSession: id => { opened.push(id); subscribers.forEach(fn => fn({ activeSessionId: null }, { activeSessionId: id })); },
    routeChat: () => false,
    showNewChat: () => document.dispatchEvent(new document.defaultView.Event('show-landing')),
  }),
};
const dashboard = await source('dashboard');
await dashboard.link(name => modules[name]); await dashboard.evaluate();
dashboard.namespace.initDashboard();

const section = id => document.getElementById('dash-' + id);
const buttons = (id, name) => [...section(id).querySelectorAll('[data-action]')].filter(b => b.dataset.name === name);
const click = async node => { node.dispatchEvent(new document.defaultView.Event('click', { bubbles: true })); await settle(); };

assert.equal(calls.length, 0, 'nothing is fetched until the dashboard opens');
await click(document.getElementById('home-btn'));
assert.equal(home.hidden, false); assert.equal(timers.size, 1); assert.equal(context.url, '#home');
assert.equal(calls.filter(call => call.includes('usage-limits')).length, 1, 'one quota request per provider');

assert.match(section('running').textContent, /My chat.*infra.*新しいチャット/s);
assert.equal(section('jobs').querySelector('b, img'), null, 'job names and errors are text');
assert.doesNotMatch(section('jobs').textContent, /done/, 'finished one-shots are left out');
const actions = name => buttons('jobs', name).map(b => b.dataset.action).join();
assert.equal(actions('fine'), 'run,pause'); assert.equal(actions('held'), 'resume'); assert.equal(actions('busy'), 'pause');
const alerts = section('alerts').textContent;
for (const text of ['「<b>bad</b>」が前回失敗', 'ゲートウェイが停止（b）', '5h が残り5%', 'ディスクの空き']) assert.ok(alerts.includes(text), text);
assert.doesNotMatch(alerts, /メモリ/);

const report = () => section('usage'), text = selector => [...report().querySelectorAll(selector)].map(node => node.textContent.replace(/\s+/g, ' ').trim());
assert.deepEqual(text('.usage-facts dd'), ['$6.00', '$10', '$1.43', '6', '99%']);
assert.match(text('.usage-facts')[0], /前の7日より\+100%/);
assert.equal(text('.usage-chart button').length, 7);
assert.equal(report().querySelector('.usage-breakdown li i i, .usage-breakdown li > i'), null);
assert.match(text('.usage-breakdown')[0], /infra \$8\.00 ?80%.*work \$2\.00 ?20%.*チャット \$6\.00.*(定期実行|自動の振り返り).*opus \$10 ?100%.*T-s1 \$8\.00.*T-<i>x<\/i>/);
assert.equal(report().querySelectorAll('.usage-breakdown [data-action="open"]').length, 1, 'only chats in the list can be opened');
const press = (kind, value) => click(report().querySelector(`[data-usage-${kind}="${value}"]`));
const fetched = () => calls.filter(call => call.includes('/api/usage?')).length;
assert.match(calls.find(call => call.includes('/api/usage?')), /days=30&utc_offset=-?\d+$/);
await press('day', localDay(1));
assert.match(text('.usage-scope')[0], /の内訳 ・ \$4\.00/); assert.match(text('.usage-breakdown')[0], /infra \$2\.00 ?50%/);
await press('day', localDay(1)); await press('period', '30'); await press('metric', 'total');
assert.equal(text('.usage-chart button').length, 30); assert.equal(text('.usage-facts dd')[1], '5.0k');
assert.deepEqual(JSON.parse(saved.get('hermes_home_usage')), { metric: 'total', period: 30 });
assert.equal(fetched(), 1, 'switching the view asks the server for nothing');

const details = section('jobs').querySelector('details');
await click(document.getElementById('dash-refresh'));
assert.equal(section('jobs').querySelector('details'), details, 'an unchanged section is not rebuilt');
assert.equal(fetched(), 2, 'refresh reads usage again');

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
assert.deepEqual(opened, ['s1']); assert.equal(home.hidden, true); assert.equal(timers.size, 0, 'leaving home stops the refresh');
console.log('PASS home: usage report, sections, alerts, escaping, action rules, confirmations, partial failure, lifecycle');
