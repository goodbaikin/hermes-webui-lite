// Home: what needs attention, what was used, what is running and what is left, on one page.
import { $, escapeHtml as esc, formatMarkdown } from 'utils';
import { state } from 'store';
import { routeChat, selectSession, showNewChat } from 'sidebar';
import { LABELS, gauge, level, remaining, time } from 'usage-limits';
import { loadUsage, pickUsage, renderUsage } from 'usage-report';

const REFRESH_MS = 15000;
const PLATFORMS = { win32: 'Windows', windows: 'Windows', linux: 'Linux', darwin: 'macOS' };
const ICONS = {
  run: '<path d="M7 4v16l13-8z"></path>',
  resume: '<path d="M7 4v16l13-8z"></path>',
  pause: '<line x1="8" y1="5" x2="8" y2="19"></line><line x1="16" y1="5" x2="16" y2="19"></line>',
  stop: '<rect x="6" y="6" width="12" height="12" rx="2"></rect>',
};

let home = null, timer = null, version = 0;

async function request(path, method = 'GET') {
  const response = await fetch(path, { method, cache: 'no-store', signal: AbortSignal.timeout(20000) });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) throw new Error(data?.error || 'HTTP ' + response.status);
  return data;
}

function button(action, label, data) {
  const attrs = Object.entries(data).map(([key, value]) => ` data-${key}="${esc(value)}"`).join('');
  return `<button type="button" class="dash-btn" data-action="${action}"${attrs} title="${label}" aria-label="${esc(data.name)}: ${label}">
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[action]}</svg></button>`;
}

function row(status, title, detail, { chip = '', actions = '', extra = '' } = {}) {
  return `<li class="dash-row"><i class="dash-dot" data-status="${status}" aria-hidden="true"></i>
    <div class="dash-main"><div class="dash-title">${title}${chip ? `<span class="session-profile">${esc(chip)}</span>` : ''}</div>
      ${detail ? `<small>${detail}</small>` : ''}${extra}</div>${actions}</li>`;
}

function meter(label, percent, tone, detail) {
  return `<li class="usage-row" data-level="${tone}"><span class="usage-row-label">${esc(label)}</span>
    ${gauge(percent)}<span class="usage-row-pct">${percent}%</span><small>${esc(detail)}</small></li>`;
}

const gb = bytes => (bytes / 1024 ** 3).toFixed(1);
const used = (free, total) => Math.round((1 - free / total) * 100);
const jobFailed = job => job.last_status === 'error' || Boolean(job.last_delivery_error);

function renderRunning({ streaming_sessions: ids }) {
  return ids.map(id => {
    const session = state.sessions.find(item => item.id === id);
    const name = session?.title || '新しいチャット';
    return row('running', `<button type="button" class="dash-link" data-action="open" data-id="${esc(id)}">${esc(name)}</button>`,
      esc(session?.model || ''), { chip: session?.profile, actions: button('stop', '停止', { id, name }) });
  }).join('');
}

function renderJobs({ jobs }) {
  return jobs.filter(job => job.enabled || job.state === 'paused').map(job => {
    const data = { id: job.id, name: job.name || job.id, profile: job.profile || '' };
    const paused = job.state === 'paused', failed = jobFailed(job);
    const status = job.live_execution ? 'running' : failed ? 'bad' : paused ? 'off' : 'good';
    const detail = [
      job.live_execution ? '実行中' : paused ? '一時停止中' : '次回 ' + time(job.next_run_at),
      job.last_run_at ? `前回 ${time(job.last_run_at)} ${failed ? '失敗' : '成功'}` : '未実行',
    ].join(' ・ ');
    const reason = failed && (job.last_error || job.last_delivery_error);
    return row(status, esc(data.name), esc(detail), {
      chip: job.profile,
      // Running a paused job would also resume it, so a paused job only offers resume.
      actions: paused ? button('resume', '再開', data)
        : (job.live_execution ? '' : button('run', '今すぐ実行', data)) + button('pause', '一時停止', data),
      extra: reason ? `<details><summary>失敗の内容</summary><div class="dash-error">${formatMarkdown(reason)}</div></details>` : '',
    });
  }).join('');
}

// Where the window ends up if the rest of it is used like the part so far.
function pace(window, left) {
  const hours = LABELS[window.label] === '5h' ? 5 : /week/i.test(window.label) ? 168 : 0;
  const elapsed = 1 - (new Date(window.reset_at) - Date.now()) / (hours * 3600000);
  if (!hours || !(elapsed >= 0.1 && elapsed <= 1)) return '';
  const end = Math.round((100 - left) / elapsed);
  return end >= 100 ? ' ・ このペースだと途中で使い切る' : ` ・ このペースなら${100 - end}%残る`;
}

function renderLimits(accounts) {
  return accounts.flatMap(account => (account.windows || []).map(window => {
    const left = remaining(window);
    return left === null ? '' : meter(LABELS[window.label] || window.label, left, level(left), `${time(window.reset_at)} に回復${pace(window, left)}`);
  })).join('');
}

function renderHost({ cpus, load, memory, disk }) {
  const cpu = Math.min(100, Math.round(load / cpus * 100));
  const mem = used(memory.available, memory.total), space = used(disk.free, disk.total);
  return meter('CPU', cpu, level(100 - cpu), `負荷 ${load.toFixed(2)} / ${cpus}コア`)
    + meter('メモリ', mem, level(100 - mem), `空き ${gb(memory.available)} / ${gb(memory.total)} GB`)
    + meter('ディスク', space, level(100 - space), `空き ${gb(disk.free)} / ${gb(disk.total)} GB`);
}

const renderProfiles = ({ profiles }) => profiles.map(profile =>
  row(profile.gateway_running ? 'good' : 'bad', esc(profile.name),
    esc(`${profile.model} ・ スキル ${profile.skill_count}`))).join('');

const renderNodes = ({ nodes }) => nodes.map(node =>
  row('good', esc(node.nodeId), esc(PLATFORMS[node.platform] || node.platform || '不明'))).join('');

// Section → [renderer, text when there is nothing to list].
const SECTIONS = {
  usage: [renderUsage, ''],
  running: [renderRunning, '実行中のチャットはありません'],
  jobs: [renderJobs, '定期実行はありません'],
  limits: [renderLimits, '残量を取得できる契約がありません'],
  host: [renderHost, ''],
  profiles: [renderProfiles, 'プロファイルはありません'],
  nodes: [renderNodes, '接続中のノードはありません'],
};

function problems({ jobs, limits, host, profiles }) {
  const found = (jobs?.jobs || []).filter(job => job.enabled && jobFailed(job)).map(job => `「${job.name || job.id}」が前回失敗`);
  const stopped = (profiles?.profiles || []).filter(profile => !profile.gateway_running).map(profile => profile.name);
  if (stopped.length) found.push(`ゲートウェイが停止（${stopped.join('、')}）`);
  for (const window of (limits || []).flatMap(account => account.windows || [])) {
    const left = remaining(window);
    if (left !== null && level(left) === 'bad') found.push(`利用枠 ${LABELS[window.label] || window.label} が残り${left}%`);
  }
  if (host && level(100 - used(host.memory.available, host.memory.total)) === 'bad') found.push('メモリの空きが少ない');
  if (host && level(100 - used(host.disk.free, host.disk.total)) === 'bad') found.push('ディスクの空きが少ない');
  return found;
}

// Leave unchanged markup alone so a refresh keeps focus, scroll and opened details.
function put(id, html) {
  const node = $('dash-' + id);
  if (node.dashHtml === html) return;
  node.dashHtml = html;
  node.innerHTML = html;
}

// One account per provider: profiles sharing a subscription share its limits.
async function loadLimits(profiles) {
  const byProvider = new Map((await profiles).profiles.map(profile => [profile.provider, profile.id]));
  return Promise.all([...byProvider.values()].map(id => request('/api/usage-limits?profile=' + encodeURIComponent(id))));
}

async function load(force = false) {
  const current = ++version;
  const profiles = request('/api/profiles');
  const sources = {
    usage: loadUsage(request, force),
    running: request('/api/streaming-sessions'),
    jobs: request('/api/jobs?profile=all&include_disabled=true'),
    limits: loadLimits(profiles),
    host: request('/api/webui/host'),
    profiles,
    nodes: request('/v1/nodes'),
  };
  const names = Object.keys(sources);
  const results = await Promise.allSettled(Object.values(sources));
  if (current !== version) return;
  const data = {}, failed = [];
  names.forEach((name, index) => {
    const [render, empty] = SECTIONS[name];
    if (results[index].status === 'fulfilled') {
      data[name] = results[index].value;
      put(name, render(data[name]) || `<li class="dash-empty">${empty}</li>`);
    } else {
      failed.push(name);
      put(name, '<li class="dash-empty">取得できませんでした</li>');
    }
  });
  const found = problems(data);
  if (failed.length) found.unshift('一部の情報を取得できません');
  put('alerts', found.length ? found.map(text => `<li>${esc(text)}</li>`).join('') : '');
  $('dash-updated').textContent = (found.length ? '' : '問題なし ・ ') + new Date().toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' }) + ' 更新';
}

async function act({ action, id, name, profile }) {
  if (action === 'open') return selectSession(id);
  if (action === 'stop' && !confirm(`「${name}」の実行を停止しますか？`)) return;
  if (action === 'run' && !confirm(`「${name}」を今すぐ実行しますか？`)) return;
  const path = action === 'stop' ? `/api/sessions/${encodeURIComponent(id)}/run/stop`
    : `/api/jobs/${encodeURIComponent(id)}/${action}` + (profile ? '?profile=' + encodeURIComponent(profile) : '');
  const note = $('dash-note');
  note.textContent = '';
  try {
    await request(path, 'POST');
    // The server drops a stopped chat from the running set once its last event arrives.
    if (action === 'stop') await new Promise(resolve => setTimeout(resolve, 1000));
    if (action === 'run') note.textContent = `「${name}」の実行を予約しました。1分以内に始まります。`;
  } catch (error) {
    note.textContent = `「${name}」を操作できませんでした: ${error.message}`;
  }
  await load();
}

export function showHome() {
  home.hidden = false;
  document.body.classList.add('home-open');
  document.dispatchEvent(new Event('home-shown'));
  $('dash-note').textContent = '';
  load();
  clearInterval(timer);
  timer = setInterval(() => { if (!document.hidden) load(); }, REFRESH_MS);
}

function hideHome() {
  if (home.hidden) return;
  home.hidden = true;
  document.body.classList.remove('home-open');
  clearInterval(timer);
  version++;
}

export function openHome() {
  showNewChat(); // Leaves the open chat like New chat does; its run keeps going on the server.
  history.replaceState(null, '', '#home');
  showHome();
}

export function initDashboard() {
  home = $('home-view');
  $('home-btn').addEventListener('click', () => { if (!routeChat('home')) openHome(); });
  document.addEventListener('show-landing', hideHome);
  state.subscribe((before, after) => { if (after.activeSessionId && before.activeSessionId !== after.activeSessionId) hideHome(); });
  $('dash-refresh').addEventListener('click', () => load(true));
  home.addEventListener('click', async event => {
    const target = event.target.closest('button');
    if (!target || target.disabled) return;
    if (pickUsage(target.dataset)) return put('usage', renderUsage(await loadUsage(request)));
    if (!target.dataset.action) return;
    target.disabled = true;
    try { await act(target.dataset); } finally { target.disabled = false; }
  });
}
