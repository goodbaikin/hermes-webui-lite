// Token usage over time: headline numbers, a chart per day and who used it. Tap a day to narrow the breakdown.
import { escapeHtml as esc } from 'utils';
import { state } from 'store';

const FETCH_DAYS = 30, MAX_AGE_MS = 5 * 60000, TOP = 6;
const STORE = 'hermes_home_usage';
const SERIES = ['#7c8cff', '#45b8a6', '#e0a04f', '#c08bff', '#8a93a3'];
const TASKS = { background_review: '自動の振り返り', compression: '文脈の圧縮', title_generation: '題名の生成' };
const SOURCES = { webui: 'チャット', subagent: '子エージェント', cron: '定期実行', 'meeting-assist': '会議支援',
  api_server: 'API', oneshot: '単発実行', local: '端末', cli: '端末', discord: 'Discord' };

const allTokens = row => row.input_tokens + row.output_tokens + row.cache_read_tokens + row.cache_write_tokens;
const dollars = value => '$' + value.toFixed(value < 10 ? 2 : 0);
function count(value) {
  for (const [size, unit] of [[1e9, 'B'], [1e6, 'M'], [1e3, 'k']]) {
    if (value >= size) return (value / size).toFixed(value < size * 10 ? 1 : 0) + unit;
  }
  return String(Math.round(value));
}
const METRICS = {
  cost: ['API換算額', row => row.estimated_cost, dollars],
  total: ['トークン', allTokens, count],
  output: ['出力のみ', row => row.output_tokens, count],
};

const view = { metric: 'cost', period: 7, day: null };
try {
  const saved = JSON.parse(localStorage.getItem(STORE));
  if (METRICS[saved?.metric]) view.metric = saved.metric;
  if ([7, 30].includes(saved?.period)) view.period = saved.period;
} catch (error) {}

let rows = null, fetchedAt = 0;

export async function loadUsage(request, force) {
  if (!rows || force || Date.now() - fetchedAt > MAX_AGE_MS) {
    const query = `days=${FETCH_DAYS}&utc_offset=${-new Date().getTimezoneOffset()}`;
    rows = (await request('/api/usage?' + query)).rows;
    fetchedAt = Date.now();
  }
  return rows;
}

function dayKeys(length, skip = 0) {
  return Array.from({ length }, (_, index) => {
    const date = new Date();
    date.setDate(date.getDate() - skip - (length - 1 - index));
    return [date.getFullYear(), date.getMonth() + 1, date.getDate()].map(part => String(part).padStart(2, '0')).join('-');
  });
}
const shortDay = day => Number(day.slice(5, 7)) + '/' + Number(day.slice(8));

function sumBy(items, key, value) {
  const sums = new Map();
  for (const item of items) sums.set(key(item), (sums.get(key(item)) || 0) + value(item));
  return [...sums].filter(([, total]) => total > 0).sort((a, b) => b[1] - a[1]);
}

function choices(kind, options) {
  return `<div class="usage-choices" role="group">${options.map(([value, label]) =>
    `<button type="button" data-usage-${kind}="${value}" aria-pressed="${view[kind] === value}">${label}</button>`).join('')}</div>`;
}

function breakdown(title, entries, format, { label = esc, color } = {}) {
  const total = entries.reduce((sum, [, value]) => sum + value, 0);
  const shown = entries.slice(0, TOP), rest = entries.slice(TOP).reduce((sum, [, value]) => sum + value, 0);
  const line = (name, value, tint) => `<li><span class="usage-name">${tint ? `<i style="background:${tint}"></i>` : ''}${name}</span>
    <span class="usage-value">${format(value)}<small>${value / total < 0.01 ? '&lt;1' : Math.round(value / total * 100)}%</small></span>
    <span class="usage-share"><i style="width:${(value / shown[0][1] * 100).toFixed(1)}%${tint ? `;background:${tint}` : ''}"></i></span></li>`;
  return `<div><h4>${title}</h4><ul>${shown.map(([key, value]) => line(label(key), value, color?.(key))).join('')
    || '<li class="dash-empty">記録がありません</li>'}${rest ? `<li class="usage-rest">ほか${entries.length - TOP}件 ${format(rest)}</li>` : ''}</ul></div>`;
}

export function renderUsage(all) {
  const [, value, format] = METRICS[view.metric];
  const days = dayKeys(view.period), today = days.at(-1);
  const inside = all.filter(row => row.day >= days[0]);
  const sum = (items, of = value) => items.reduce((total, row) => total + of(row), 0);
  const profiles = sumBy(all, row => row.profile, allTokens).map(([name]) => name); // Largest first, whatever is shown.
  const color = name => SERIES[Math.min(profiles.indexOf(name), SERIES.length - 1)];

  const byDay = days.map(day => ({ day, parts: sumBy(inside.filter(row => row.day === day), row => row.profile, value) }));
  const totals = byDay.map(({ parts }) => parts.reduce((total, [, part]) => total + part, 0));
  const peak = Math.max(...totals), total = sum(inside);

  let change = '';
  if (view.period === 7) {
    const before = dayKeys(7, 7), previous = sum(all.filter(row => before.includes(row.day)));
    if (previous) change = `前の7日より${total >= previous ? '+' : '−'}${Math.abs(Math.round((total / previous - 1) * 100))}%`;
  }
  const read = sum(inside, row => row.cache_read_tokens), sent = read + sum(inside, row => row.input_tokens + row.cache_write_tokens);
  const facts = [
    ['今日', format(totals.at(-1)), ''],
    [`${view.period}日の合計`, format(total), change],
    ['1日平均', format(total / view.period), ''],
    ['モデルの呼び出し', count(sum(inside, row => row.api_calls)), `${new Set(inside.map(row => row.chat_id)).size}チャット`],
    ['キャッシュ利用率', sent ? Math.round(read / sent * 100) + '%' : '—', ''],
  ].map(([name, main, note]) => `<div><dt>${name}</dt><dd>${main}</dd>${note ? `<small>${note}</small>` : ''}</div>`).join('');

  const step = view.period === 7 ? 1 : 5;
  const bars = byDay.map(({ day, parts }, index) => {
    const label = day === today ? '今日' : shortDay(day);
    return `<button type="button" data-usage-day="${day}" aria-pressed="${view.day === day}" title="${label} ${format(totals[index])}" aria-label="${label} ${format(totals[index])}">
      <span class="usage-stack">${parts.map(([name, part]) => `<i style="height:${(part / peak * 100).toFixed(2)}%;background:${color(name)}"></i>`).join('')}</span>
      <small>${(days.length - 1 - index) % step ? '' : label}</small></button>`;
  }).join('');

  const day = days.includes(view.day) ? view.day : null;
  const picked = day ? inside.filter(row => row.day === day) : inside;
  const titles = new Map(picked.map(row => [row.chat_id, row.title]));
  const chat = id => {
    const title = esc(titles.get(id) || '名前のないチャット');
    return state.sessions.some(session => session.id === id)
      ? `<button type="button" class="dash-link" data-action="open" data-id="${esc(id)}">${title}</button>` : title;
  };
  return `<div class="usage-head"><h3>トークン消費</h3>
      ${choices('metric', Object.entries(METRICS).map(([key, [label]]) => [key, label]))}${choices('period', [[7, '7日'], [30, '30日']])}</div>
    <dl class="usage-facts">${facts}</dl>
    <div class="usage-chart" style="--bars:${days.length}">${bars}</div>
    <div class="usage-scope">${day ? `${shortDay(day)} の内訳 ・ ${format(sum(picked))} <button type="button" data-usage-day="${day}">全期間に戻す</button>`
      : `${view.period}日の内訳`}</div>
    <div class="usage-breakdown">
      ${breakdown('プロファイル', sumBy(picked, row => row.profile, value), format, { color })}
      ${breakdown('用途', sumBy(picked, row => TASKS[row.task] || row.task || SOURCES[row.source] || row.source, value), format)}
      ${breakdown('モデル', sumBy(picked, row => row.model.replace(/\[1m\]$/, ''), value), format)}
      ${breakdown('消費の多いチャット', sumBy(picked, row => row.chat_id, value), format, { label: chat })}
    </div>
    <p class="usage-footnote">API換算額は従量課金だった場合の目安で、定額プランの請求額ではありません。日をまたぐチャットは返答の数で日割りしています。</p>`;
}

/** Apply a click on one of the report's controls; false when the click was not on one. */
export function pickUsage({ usageMetric, usagePeriod, usageDay }) {
  if (usageMetric) view.metric = usageMetric;
  else if (usagePeriod) view.period = Number(usagePeriod);
  else if (usageDay) view.day = view.day === usageDay ? null : usageDay;
  else return false;
  try { localStorage.setItem(STORE, JSON.stringify({ metric: view.metric, period: view.period })); } catch (error) {}
  return true;
}
