// Run: node --experimental-vm-modules scripts/test_usage_limits.mjs (no dependencies)
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
const tick = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
const fixture = (used = 25) => ({ provider: 'openai-codex', plan: 'Plus', available: true,
  fetched_at: '2026-11-15T11:00:00Z', details: ['3 resets banked'], windows: [
    { label: 'Session', used_percent: used, reset_at: '2026-11-15T12:05:00Z', detail: 'Shared quota' },
    { label: 'Weekly', used_percent: 90.4, reset_at: '2026-11-20T12:00:00Z' },
  ] });
const ids = ['usage-limits', 'landing-usage-limits'];
const elements = new Map(ids.map(id => [id, { innerHTML: '', contains: target => target.owner === id }]));
const listeners = new Map(), timers = new Map(), calls = [];
const on = (type, fn) => { if (!listeners.has(type)) listeners.set(type, []); listeners.get(type).push(fn); };
const emit = event => { for (const fn of listeners.get(event.type) || []) fn(event); };
let sequence = 0, selection = null;
const document = { hidden: false, getElementById: id => elements.get(id), addEventListener: on };
const context = vm.createContext({ document, console, URLSearchParams,
  window: { addEventListener: (type, fn) => on('window:' + type, fn) },
  setInterval(fn, delay) { const id = ++sequence; timers.set(id, { fn, delay }); return id; },
  clearInterval: id => timers.delete(id),
});
const modules = new Map();
function synthetic(name, values) { modules.set(name, new vm.SyntheticModule(Object.keys(values), function() {
  for (const [key, value] of Object.entries(values)) this.setExport(key, value);
}, { context })); }
synthetic('api', { api(method, path) { const pending = deferred(); calls.push({ method, path, ...pending }); return pending.promise; } });
synthetic('session-model-picker', { getCurrentSessionModelSelection: () => selection });
async function load(name) {
  if (!modules.has(name)) modules.set(name, readFile(new URL('../static/js/' + name + '.js', import.meta.url), 'utf8')
    .then(source => new vm.SourceTextModule(source, { context })));
  return modules.get(name);
}
const usageModule = await load('usage-limits'); await usageModule.link(load); await usageModule.evaluate();
const usage = usageModule.namespace;
const state = (await load('store')).namespace.state;
const html = (id = 'usage-limits') => elements.get(id).innerHTML;
const chip = id => html(id).split('</button>')[0];
const last = () => calls.at(-1);
const change = async id => { state.dispatch({ type: 'SET_ACTIVE_SESSION', payload: id }); await tick(); };
const click = async (action, owner = 'usage-limits') => {
  const button = { owner, dataset: { usageAction: action }, disabled: false };
  emit({ type: 'click', target: { owner, closest: () => action ? button : null } }); await tick();
};

usage.initUsageLimits(); usage.initUsageLimits();
assert.equal(listeners.get('click').length, 1, 'idempotent initialization');
// Landing first: no session, default profile and global model.
assert.equal(calls.length, 1); assert.equal(last().path, '/usage-limits?profile=default');
assert.equal(html('landing-usage-limits'), '', 'nothing to report while loading');
last().resolve(fixture()); await tick();
assert.match(chip('landing-usage-limits'), /5h<\/span>.*width:75%.*75%/s);
assert.match(chip('landing-usage-limits'), /7d<\/span>.*width:10%.*10%/s);
assert.equal(chip('landing-usage-limits').replace(/<[^>]*>/g, '').replace(/\s+/g, ''), '5h75%7d10%', 'compact chip carries no prose');
assert.match(chip('landing-usage-limits'), /data-level="bad"/);
// Model and profile choices re-key the landing view.
selection = { model: 'gpt-x', provider: 'openai-codex' };
emit({ type: 'window:hermes:landing-runtime' }); await tick();
assert.equal(last().path, '/usage-limits?profile=default&model=gpt-x&provider=openai-codex');
const staleLanding = last();
state.dispatch({ type: 'SET_PROFILE', payload: 'work' }); await tick();
assert.equal(last().path, '/usage-limits?profile=work&model=gpt-x&provider=openai-codex');
last().resolve(fixture(40)); staleLanding.resolve(fixture(99)); await tick();
assert.match(chip('landing-usage-limits'), /60%/); assert.doesNotMatch(html('landing-usage-limits'), /width:1%/);
await click('details', 'landing-usage-limits');
assert.match(html('landing-usage-limits'), /aria-expanded="true"/);
assert.match(html('landing-usage-limits'), /Resets \d+\/\d+ \d\d:\d\d/); assert.doesNotMatch(html('landing-usage-limits'), /2026/);
assert.match(html('landing-usage-limits'), /3 resets banked/); assert.match(html('landing-usage-limits'), /openai-codex · Plus/);
await click(null, 'elsewhere'); assert.match(html('landing-usage-limits'), /aria-expanded="false"/, 'outside tap closes');

// Session view: opening a session drops the landing request.
const before = calls.length;
await change('A /?');
assert.equal(calls.length, before + 1); assert.equal(last().path, '/sessions/A%20%2F%3F/usage-limits');
last().resolve(fixture()); await tick();
assert.match(chip(), /75%/);
await click('refresh', 'elsewhere'); assert.equal(calls.length, before + 1, 'delegation ignores other controls');
await click('refresh'); await click('refresh'); assert.equal(calls.length, before + 2, 'one in-flight request');
last().reject(Error('<offline>')); await tick();
assert.match(chip(), /usage-stale/); assert.match(html(), /&lt;offline&gt;/); assert.match(html(), /Stale/);
await click('refresh'); const oldA = last();
await change('B'); last().resolve(fixture(80)); await tick(); oldA.resolve(fixture(1)); await tick();
assert.match(chip(), /20%/); assert.doesNotMatch(chip(), /99%/);
assert.equal(timers.size, 1); assert.equal([...timers.values()][0].delay, 60000);
document.hidden = true; emit({ type: 'visibilitychange' }); await tick(); assert.equal(timers.size, 0);
const hiddenCalls = calls.length; await click('refresh'); assert.equal(calls.length, hiddenCalls);
document.hidden = false; emit({ type: 'visibilitychange' }); await tick(); assert.equal(timers.size, 1);
last().resolve({ available: false, unavailable_reason: 'API-key billing has no subscription quota' }); await tick();
for (const used of [null, '25', NaN, -1, 101]) {
  await change('m' + String(used)); last().resolve({ ...fixture(), windows: [{ label: 'Session', used_percent: used }] }); await tick();
  assert.equal(html(), '', 'unknown quota stays off the bar');
}
await change(null); assert.equal(last().path, '/usage-limits?profile=work&model=gpt-x&provider=openai-codex');

const index = await readFile(new URL('../static/index.html', import.meta.url), 'utf8');
const imports = JSON.parse(index.match(/<script type="importmap">([\s\S]*?)<\/script>/)[1]).imports;
assert.match(imports['usage-limits'], /^\/static\/js\/usage-limits.js\?v=/);
for (const id of ids) assert.equal((index.match(new RegExp(`id="${id}"`, 'g')) || []).length, 1);
console.log('PASS usage limits: session + landing views, compact gauges, profile/model re-key, races, refresh, polling, malformed values, import wiring');
