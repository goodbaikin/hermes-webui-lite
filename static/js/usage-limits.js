// Subscription quotas, not conversation token usage.
// One view per host: the chat status bar (active session) and the landing page (new-session choice).
import { api } from 'api';
import { state } from 'store';
import { escapeHtml } from 'utils';
import { getCurrentSessionModelSelection } from 'session-model-picker';

let initialized = false, timer = null;
const esc = value => escapeHtml(String(value ?? ''));
export const LABELS = { Session: '5h', 'Current session': '5h', Weekly: '7d', 'Current week': '7d' };

function landingQuery() {
  const params = new URLSearchParams({ profile: state.currentProfile || 'default' });
  const selection = getCurrentSessionModelSelection();
  if (selection?.model) params.set('model', selection.model);
  if (selection?.provider) params.set('provider', selection.provider);
  return params.toString();
}

const views = {
  session: {
    host: 'usage-limits',
    key: () => state.activeSessionId || null,
    url: id => '/sessions/' + encodeURIComponent(id) + '/usage-limits',
  },
  landing: {
    host: 'landing-usage-limits',
    key: () => state.activeSessionId ? null : landingQuery(),
    url: query => '/usage-limits?' + query,
  },
};
for (const view of Object.values(views)) {
  Object.assign(view, { current: null, version: 0, data: null, loading: false, stale: false, expanded: false, reason: '' });
}

function windows(view) {
  return (view.data?.windows || []).filter(window => window && typeof window === 'object')
    .map(window => ({ ...window, label: LABELS[window.label] || window.label }));
}
export function remaining(window) {
  const used = window.used_percent;
  return typeof used === 'number' && Number.isFinite(used) && used >= 0 && used <= 100
    ? Math.round(100 - used) : null;
}
export function level(left) {
  return left <= 10 ? 'bad' : left <= 30 ? 'warn' : 'good';
}
export function time(value) {
  const date = value ? new Date(value) : null;
  if (!date || !Number.isFinite(date.getTime())) return '—';
  const pad = n => String(n).padStart(2, '0');
  return `${date.getMonth() + 1}/${date.getDate()} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
export function gauge(left) {
  return `<span class="usage-bar" aria-hidden="true"><i style="width:${left}%"></i></span>`;
}

function render(view) {
  const node = document.getElementById(view.host);
  if (!node) return;
  const all = windows(view);
  const known = all.filter(window => remaining(window) !== null);
  // Nothing to report (loading, no quota for this provider): stay off the bar.
  if (!known.length) { node.innerHTML = ''; return; }
  const chip = known.map(window => {
    const left = remaining(window);
    return `<span class="usage-item" data-level="${level(left)}"><span class="usage-label">${esc(window.label)}</span>${gauge(left)}<span class="usage-pct">${left}%</span></span>`;
  }).join('');
  const summary = known.map(window => `${window.label} ${remaining(window)}% left`).join(', ') || 'unavailable';
  const rows = all.map(window => {
    const left = remaining(window);
    return `<div class="usage-row" data-level="${left === null ? 'none' : level(left)}">
        <span class="usage-row-label">${esc(window.label)}</span>
        ${left === null ? '<span class="usage-bar" aria-hidden="true"></span>' : gauge(left)}
        <span class="usage-row-pct">${left === null ? '—' : left + '%'}</span>
        <small>Resets ${esc(time(window.reset_at))}${window.detail ? ' · ' + esc(window.detail) : ''}</small>
      </div>`;
  }).join('');
  const meta = [view.data?.provider, view.data?.plan].filter(Boolean).join(' · ');
  const notes = (view.data?.details || []).map(detail => `<p>${esc(detail)}</p>`).join('');
  node.innerHTML = `<button type="button" class="usage-window" data-usage-action="details"
      title="Subscription usage limits" aria-label="Usage limits: ${esc(summary)}"
      aria-expanded="${view.expanded}" aria-controls="${view.host}-details">
      ${chip}${view.reason && view.data ? '<span class="usage-stale" title="Stale">!</span>' : ''}
    </button>
    <div id="${view.host}-details" class="usage-details" ${view.expanded ? '' : 'hidden'}>
      <header><strong>Usage Limits</strong>${meta ? `<span>${esc(meta)}</span>` : ''}</header>
      ${rows}
      ${view.reason ? `<p class="usage-reason">${esc(view.reason)}</p>` : ''}
      ${notes}
      <footer>
        <span>${view.data ? `${view.stale ? 'Stale' : 'Updated'} ${esc(time(view.data.fetched_at))}` : ''}</span>
        <button type="button" class="usage-refresh" data-usage-action="refresh" ${view.loading || !view.current ? 'disabled' : ''}>${view.loading ? 'Refreshing…' : 'Refresh'}</button>
      </footer>
    </div>`;
}

async function refresh(view) {
  if (!view.current || view.loading || document.hidden) return;
  const key = view.current, version = view.version;
  const live = () => version === view.version && view.key() === key;
  view.loading = true;
  view.stale = Boolean(view.data);
  render(view);
  try {
    const response = await api('GET', view.url(key));
    if (!live()) return;
    if (response?.available !== true || !Array.isArray(response.windows) || !response.windows.length) {
      throw new Error(response?.unavailable_reason || 'Subscription quota is not available for this provider.');
    }
    view.data = response;
    view.stale = false;
    view.reason = '';
  } catch (error) {
    if (!live()) return;
    view.reason = error.message || 'Could not retrieve subscription limits.';
  } finally {
    if (live()) {
      view.loading = false;
      render(view);
    }
  }
}

function select(view) {
  const key = view.key();
  if (key === view.current) return;
  view.current = key;
  view.version++;
  view.data = null;
  view.loading = view.stale = view.expanded = false;
  view.reason = '';
  render(view);
  void refresh(view);
}
function syncAll() {
  Object.values(views).forEach(select);
}
function schedule() {
  if (timer !== null) clearInterval(timer);
  timer = document.hidden ? null : setInterval(() => Object.values(views).forEach(refresh), 60000);
}

export function initUsageLimits() {
  if (initialized) return;
  initialized = true;
  document.addEventListener('click', event => {
    const view = Object.values(views).find(item => document.getElementById(item.host)?.contains(event.target));
    for (const other of Object.values(views)) {
      if (other !== view && other.expanded) { other.expanded = false; render(other); }
    }
    const button = event.target.closest?.('[data-usage-action]');
    if (!view || !button || button.disabled) return;
    if (button.dataset.usageAction === 'refresh') void refresh(view);
    else { view.expanded = !view.expanded; render(view); }
  });
  document.addEventListener('visibilitychange', () => {
    schedule();
    if (!document.hidden) Object.values(views).forEach(refresh);
  });
  window.addEventListener('hermes:landing-runtime', () => select(views.landing));
  state.subscribe((before, after) => {
    if (before.activeSessionId !== after.activeSessionId || before.currentProfile !== after.currentProfile) syncAll();
  });
  syncAll();
  schedule();
}
