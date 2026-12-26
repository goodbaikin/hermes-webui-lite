// ============================================================================
// FIND PANEL — search the whole chat on the server; pins when the query is empty
// ============================================================================
import { $, escapeHtml } from 'utils';
import { state } from 'store';
import { api } from 'api';
import { jumpToMessage } from 'messages';
import { chatKey, pinsOf, togglePin } from 'organizer';

let _request = 0;
let _timer = 0;

const note = text => '<div class="find-note">' + escapeHtml(text) + '</div>';

function row(id, html, pinned) {
  return '<div class="find-row" role="listitem">' +
    '<button type="button" class="find-hit" data-id="' + id + '"><span class="find-text">' + html + '</span></button>' +
    (pinned ? '<button type="button" class="find-unpin" data-id="' + id + '" aria-label="ピン留めを外す" title="ピン留めを外す">×</button>' : '') +
    '</div>';
}

// FTS snippets wrap matches in >>> <<<; split first so message text is always escaped.
function snippetHtml(snippet) {
  return String(snippet || '').split(/(>>>|<<<)/)
    .map(part => part === '>>>' ? '<mark>' : part === '<<<' ? '</mark>' : escapeHtml(part)).join('');
}

function renderPins() {
  const pins = Object.entries(pinsOf(chatKey(state.activeSessionId)))
    .sort((a, b) => a[1].pinned_at - b[1].pinned_at);
  $('find-results').innerHTML = pins.length
    ? '<div class="find-heading">ピン留め ' + pins.length + '件</div>' +
      pins.map(([id, p]) => row(id, escapeHtml(p.excerpt || '（本文なし）'), true)).join('')
    : note('ピン留めした回答はありません');
}

async function search(query) {
  const request = ++_request;
  const results = $('find-results');
  results.innerHTML = note('検索中…');
  try {
    const data = await api('GET', '/sessions/search?limit=50&session_id=' +
      encodeURIComponent(state.activeSessionId) + '&q=' + encodeURIComponent(query));
    if (request !== _request) return;
    const hits = data.results || [];
    results.innerHTML = hits.length
      ? '<div class="find-heading">' + hits.length + (hits.length === 50 ? '件以上' : '件') + '</div>' +
        hits.map(h => row(h.id, '<span class="find-role">' + (h.role === 'user' ? 'あなた' : 'Hermes') +
          '</span>' + snippetHtml(h.snippet), false)).join('')
      : note('見つかりません');
  } catch (e) {
    if (request === _request) results.innerHTML = note('検索に失敗しました');
  }
}

function refresh() {
  clearTimeout(_timer);
  const query = $('find-input').value.trim();
  if (!query) { ++_request; renderPins(); return; }
  _timer = setTimeout(() => search(query), 250);
}

function updateBadge() {
  const count = Object.keys(pinsOf(chatKey(state.activeSessionId))).length;
  $('find-btn-count').textContent = count ? String(count) : '';
}

export function initFindPanel() {
  const btn = $('find-btn');
  const panel = $('find-panel');
  const input = $('find-input');
  const close = () => { panel.hidden = true; btn.setAttribute('aria-expanded', 'false'); };
  btn.addEventListener('click', () => {
    if (!panel.hidden) return close();
    panel.hidden = false;
    btn.setAttribute('aria-expanded', 'true');
    refresh();
    input.focus();
  });
  input.addEventListener('input', refresh);
  panel.addEventListener('click', async e => {
    const unpin = e.target.closest('.find-unpin');
    if (unpin) {
      await togglePin(unpin.dataset.id);
      return;
    }
    const hit = e.target.closest('.find-hit');
    if (!hit || hit.disabled) return;
    hit.disabled = true;
    if (await jumpToMessage(hit.dataset.id)) close();
    else hit.insertAdjacentHTML('afterend', note('この発言は現在の履歴に表示されていません（圧縮・巻き戻し済みの可能性があります）'));
    hit.disabled = false;
  });
  document.addEventListener('click', e => {
    if (!panel.hidden && !panel.contains(e.target) && !btn.contains(e.target)) close();
  });
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && !panel.hidden) { close(); btn.focus(); }
    // Ctrl/Cmd+F searches the whole chat; pressed again inside the field, the browser's own find takes over.
    const findKey = (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'f';
    if (!findKey || e.isComposing || !state.activeSessionId || !btn.offsetParent || document.body.classList.contains('view-hidden')) return;
    if (!panel.hidden && document.activeElement === input) return;
    e.preventDefault();
    if (panel.hidden) btn.click();
    input.focus();
    input.select();
  });
  state.subscribe((prev, next) => {
    if (prev.activeSessionId !== next.activeSessionId) { close(); input.value = ''; }
    if (prev.organizer !== next.organizer || prev.activeSessionId !== next.activeSessionId ||
        prev.sessions !== next.sessions) {
      updateBadge();
      if (!panel.hidden && !input.value.trim()) renderPins();
    }
  });
}
