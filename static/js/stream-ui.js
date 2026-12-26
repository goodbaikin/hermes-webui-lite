// ============================================================================
// STREAM-UI — ストリーミング中のUI更新関数群
// ============================================================================

import { formatMarkdown, applyHighlight, escapeHtml } from 'utils';
import { settings } from 'settings';

// Fresh and resumed streams share one frame-batched text renderer.
export function createStreamTextRenderer(chatEl) {
  let frame = 0, pending = null;
  function flush() {
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    const block = pending;
    pending = null;
    if (!block?.isConnected || !chatEl?.isConnected) return;
    const nearBottom = chatEl.scrollHeight - chatEl.scrollTop - chatEl.clientHeight < 100;
    const visible = block.querySelector('.text-visible');
    visible.innerHTML = formatMarkdown(block.querySelector('.text-accumulator').textContent);
    applyHighlight(visible);
    if (nearBottom) chatEl.scrollTop = chatEl.scrollHeight;
  }
  return { flush, queue(block) {
    pending = block;
    if (!frame) frame = requestAnimationFrame(flush);
  } };
}


// TUI風 Kaomoji FaceTicker — ツール/コンテンツの種類に応じて切り替え
const KAOMOJI = {
  default:  ['( ´･ω･`)', '( ˘▽˘)っ♨', '(｀・ω・´)', '(｡･ω･｡)', '(*´▽`*)', '(￣▽￣)ノ', '(´-ω-`)', '(・ω・)ノ'],
  thinking: ['( ´･ω･`)', '(´-ω-`)', '(｡ŏ﹏ŏ)', '(・へ・)', '(｀・ω・´)', '(￣ω￣;)'],
  tool:     ['( ˘▽˘)っ♨', 'ヽ(°〇°)ﾉ', '( ﾟдﾟ)つ', '(｀・ω・´)ゞ', '(￣^￣)ゞ', '٩(◕‿◕｡)۶'],
  search:   ['(｀・ω・´)ゞ', 'ヽ(°〇°)ﾉ', '( ﾟдﾟ)つ', '(・ω・)ノ', '٩(◕‿◕｡)۶'],
  code:     ['(｀・ω・´)ゞ', '(￣^￣)ゞ', '٩(◕‿◕｡)۶', '(・ω・)ノ', '(*´▽`*)'],
  done:     ['(*´▽`*)', '(￣▽￣)ノ', '٩(◕‿◕｡)۶', '(・ω・)ノ', '(｡･ω･｡)'],
};

const VERBS = {
  default:  ['thinking', 'pondering', 'working', 'processing'],
  thinking: ['thinking', 'pondering', 'reasoning', 'analyzing'],
  tool:     ['executing', 'running', 'calling', 'invoking'],
  search:   ['searching', 'looking up', 'finding', 'browsing'],
  code:     ['coding', 'generating', 'writing', 'building'],
  done:     ['done', 'complete', 'finished', 'ready'],
};

let _ftMode = 'default';
let _ftKaomojiIdx = 0;
let _ftVerbIdx = 0;

function pickRandomFaceTicker(mode) {
  const kaomojiList = KAOMOJI[mode] || KAOMOJI.default;
  const verbList = VERBS[mode] || VERBS.default;
  _ftKaomojiIdx = Math.floor(Math.random() * kaomojiList.length);
  _ftVerbIdx = Math.floor(Math.random() * verbList.length);
}

function setFaceTickerMode(mode) {
  const validMode = KAOMOJI[mode] ? mode : 'default';
  if (_ftMode !== validMode) {
    _ftMode = validMode;
    pickRandomFaceTicker(validMode);
  }
}

function updateFaceTicker(el) {
  if (!el) return;
  const glyph = el.querySelector('.face-glyph');
  const verb = el.querySelector('.face-verb');
  const kaomojiList = KAOMOJI[_ftMode] || KAOMOJI.default;
  const verbList = VERBS[_ftMode] || VERBS.default;
  if (glyph) glyph.textContent = kaomojiList[_ftKaomojiIdx % kaomojiList.length];
  if (verb) verb.textContent = verbList[_ftVerbIdx % verbList.length] + '…';
}

function getStreamArea(contentEl) {
  let area = contentEl.querySelector('.stream-area');
  if (!area) {
    area = document.createElement('div');
    area.className = 'stream-area';
    contentEl.appendChild(area);
  }
  return area;
}

export function getActiveTextBlock(contentEl) {
  const area = getStreamArea(contentEl);
  area.querySelectorAll('.reasoning-details').forEach(b => b.dataset.active = 'false');
  const blocks = area.querySelectorAll('.text-block');
  const last = blocks[blocks.length - 1];
  if (last && last.dataset.active === 'true') return last;

  // Move face-ticker to bottom before adding new text block
  const ft = area.querySelector('.face-ticker');

  const block = document.createElement('div');
  block.className = 'text-block';
  block.dataset.active = 'true';
  area.appendChild(block);

  // Ensure face-ticker stays at bottom
  if (ft) area.appendChild(ft);

  return block;
}

// A message the user sent while this answer was running, at the point where the model read it.
export function appendSteerNote(contentEl, text) {
  appendNote(contentEl, '<div class="steer-note">' + escapeHtml(text) + '</div>');
}

export function appendNote(contentEl, html) {
  deactivateTextBlock(contentEl);
  const area = getStreamArea(contentEl);
  area.insertAdjacentHTML('beforeend', html);
  const ticker = area.querySelector('.face-ticker');
  if (ticker) area.appendChild(ticker);
}

export function deactivateTextBlock(contentEl) {
  const area = getStreamArea(contentEl);
  const blocks = area.querySelectorAll('.text-block, .reasoning-details');
  blocks.forEach(b => b.dataset.active = 'false');
}

export function formatEditArguments(args) {
  let parsed = args;
  if (typeof args === 'string') {
    try { parsed = JSON.parse(args); } catch {
      // A display-only decoder: never execute or persist incomplete JSON as tool input.
      const fields = [];
      for (const match of args.matchAll(/"([^"\\]+)"\s*:\s*"((?:[^"\\]|\\[\s\S])*)/g)) {
        const value = match[2].replace(/\\u[\da-f]{0,3}$/i, '').replace(/\\$/, '');
        try { fields.push(match[1] + ':\n' + JSON.parse('"' + value + '"')); } catch {}
      }
      return fields.join('\n\n') || args;
    }
  }
  if (!parsed || typeof parsed !== 'object') return String(parsed || '');
  return Object.entries(parsed).map(([key, value]) => key + ':\n' +
    (typeof value === 'string' ? value : JSON.stringify(value, null, 2))).join('\n\n');
}

export function renderEditDetails(toolName, args) {
  if (!['patch', 'write_file'].includes(toolName.split('.').pop())) return '';
  return '<details class="edit-details stream-details"' + (settings.expandEdits ? ' open' : '') +
    '><summary>Edit contents</summary><pre>' + escapeHtml(formatEditArguments(args)) + '</pre></details>';
}

export function renderReasoningDetails(text) {
  if (!text) return '';
  return '<details class="reasoning-details stream-details"' + (settings.expandReasoning ? ' open' : '') +
    '><summary>Reasoning</summary><pre>' + escapeHtml(text) + '</pre></details>';
}

function scrollDetailTail(contentEl, nearBottom) {
  const chat = contentEl.closest('#chat-messages');
  if (chat && nearBottom) chat.scrollTop = chat.scrollHeight;
}

export function appendReasoningDelta(contentEl, delta) {
  if (!delta) return;
  const chat = contentEl.closest('#chat-messages');
  const nearBottom = chat && chat.scrollHeight - chat.scrollTop - chat.clientHeight < 100;
  const area = getStreamArea(contentEl);
  let details = area.querySelector('.reasoning-details[data-active="true"]');
  if (!details) {
    deactivateTextBlock(contentEl);
    area.insertAdjacentHTML('beforeend', renderReasoningDetails(delta));
    details = area.querySelector('.reasoning-details:last-child');
    details.dataset.active = 'true';
  } else {
    details.querySelector('pre').appendChild(document.createTextNode(delta));
  }
  const ticker = area.querySelector('.face-ticker');
  if (ticker) area.appendChild(ticker);
  scrollDetailTail(contentEl, nearBottom);
}

export function appendToolArgumentsDelta(contentEl, ev) {
  if (!ev.tool_call_id || !ev.tool_name || !ev.delta) return;
  const chat = contentEl.closest('#chat-messages');
  const nearBottom = chat && chat.scrollHeight - chat.scrollTop - chat.clientHeight < 100;
  let card = findRunningToolCard(contentEl, '', ev.tool_call_id);
  if (!card) card = appendToolBlock(contentEl, ev.tool_name, 'Generating edit contents…', {}, ev.tool_call_id);
  if (!card) return;
  card._argumentsText = (card._argumentsText || '') + ev.delta;
  updateToolCard(card, '', card._argumentsText);
  card.querySelector('.tool-status').textContent = 'generating';
  scrollDetailTail(contentEl, nearBottom);
}

function updateActivityGroup(group) {
  if (!group) return;
  const total = group.querySelectorAll('.tool-card').length;
  const running = group.querySelectorAll('.tool-card.running').length;
  const unconfirmed = group.querySelectorAll('.tool-card.unconfirmed').length;
  group.dataset.running = String(running > 0);
  group.querySelector('.activity-label').textContent = running
    ? running + '件の処理を実行中' : unconfirmed
      ? (total - unconfirmed) + '件完了・' + unconfirmed + '件未確認' : total + '件の処理が完了';
  group.querySelector('.activity-meta').textContent = running
    ? (total - running - unconfirmed) + '件完了' : '詳細を見る';
}

export function renderActivityGroup(content, label, meta, history = false) {
  return '<details class="activity-group' + (history ? ' history-activity' : '') + '"' +
    (settings.expandEdits ? ' open' : '') + '><summary><span class="activity-label">' +
    escapeHtml(label) + '</span><span class="activity-meta">' + escapeHtml(meta) +
    '</span></summary><div class="activity-items">' + content + '</div></details>';
}

function getActivityGroup(area) {
  const previous = Array.from(area.children).filter(el =>
    !el.matches('.face-ticker, .tool-hud')).pop();
  if (previous?.classList.contains('activity-group')) return previous;
  area.insertAdjacentHTML('beforeend', renderActivityGroup('', '', ''));
  return area.lastElementChild;
}

export function appendToolBlock(contentEl, toolName, preview, args, toolCallId) {
  if (!toolName || !toolName.trim()) return null;
  preview = preview || toolName;

  const area = getStreamArea(contentEl);

  // 重複防止: 同じ tool_call_id の running カードが既に存在すればスキップ
  if (toolCallId) {
    const existing = area.querySelector('.tool-card.running[data-tool-call-id="' + CSS.escape(toolCallId) + '"]');
    if (existing) {
      updateToolCard(existing, preview, args);
      existing.querySelector('.tool-status').textContent = 'running';
      return existing;
    }
  }

  deactivateTextBlock(contentEl);

  // FaceTickerをツールモードに切り替え（ランダムピック）
  const ticker = area.querySelector('.face-ticker');
  if (ticker) {
    setFaceTickerMode('tool');
    updateFaceTicker(ticker);
  }

  updateToolHud(area, +1);

  const card = document.createElement('div');
  card.className = 'tool-card running';
  card.dataset.toolCallId = toolCallId || '';
  card.dataset.toolName = toolName || '';
  card.innerHTML =
    '<div class="tool-header">' +
      '<span class="tool-icon">🔧</span>' +
      '<span class="tool-name">' + escapeHtml(toolName) + '</span>' +
      '<span class="tool-status">running</span>' +
    '</div>' +
    (preview ? '<div class="tool-preview">' + escapeHtml(preview) + '</div>' : '') +
    renderEditDetails(toolName, args) +
    '<div class="tool-spinner"></div>';
  const group = getActivityGroup(area);
  group.querySelector('.activity-items').appendChild(card);
  updateActivityGroup(group);

  // Move face-ticker to bottom after adding tool card
  const ft = area.querySelector('.face-ticker');
  if (ft) area.appendChild(ft);

  return card;
}
export function findRunningToolCard(contentEl, toolName, toolCallId) {
  const area = getStreamArea(contentEl);
  // toolCallId で優先マッチ
  if (toolCallId) {
    const byId = area.querySelector('.tool-card.running[data-tool-call-id="' + CSS.escape(toolCallId) + '"]');
    if (byId) return byId;
  }
  // toolName でマッチ（空文字列は無視）
  if (toolName) {
    const cards = area.querySelectorAll('.tool-card.running');
    for (const c of cards) {
      if (c.dataset.toolName === toolName) return c;
    }
  }
  // マッチなし — 新規カードを作成すべきなので null を返す
  return null;
}
export function updateToolCard(card, preview, args) {
  const previewEl = card.querySelector('.tool-preview');
  if (previewEl && preview) previewEl.textContent = preview;
  const details = card.querySelector('.edit-details pre');
  if (details && args != null) details.textContent = formatEditArguments(args);
}

export function completeToolCard(card, resultPreview) {
  card.classList.remove('running');
  card.classList.add('completed');
  const status = card.querySelector('.tool-status');
  if (status) status.textContent = 'done';
  const spinner = card.querySelector('.tool-spinner');
  if (spinner) spinner.remove();

  if (resultPreview) {
    const resultDiv = document.createElement('div');
    resultDiv.className = 'tool-result';
    resultDiv.innerHTML = '<details><summary>result</summary><pre>' + escapeHtml(resultPreview) + '</pre></details>';
    card.appendChild(resultDiv);
  }

  updateActivityGroup(card.closest('.activity-group'));
  const area = card.closest('.stream-area');
  if (area) {
    updateToolHud(area, -1);
    // ツールが全部終わったら FaceTicker をデフォルトに戻す
    const remaining = area.querySelectorAll('.tool-card.running').length;
    if (remaining === 0) {
      const ticker = area.querySelector('.face-ticker');
      if (ticker) {
        setFaceTickerMode('default');
        updateFaceTicker(ticker);
      }
    }
    // Move face-ticker to bottom after tool completion
    const ft = area.querySelector('.face-ticker');
    if (ft) area.appendChild(ft);
  }
}

export function completeAllToolCards(contentEl, unconfirmed = false) {
  const area = getStreamArea(contentEl);
  area.querySelectorAll('.tool-card.running').forEach(c => {
    c.classList.remove('running');
    c.classList.add(unconfirmed ? 'unconfirmed' : 'completed');
    const status = c.querySelector('.tool-status');
    if (status) status.textContent = unconfirmed ? '未確認' : 'done';
    const spinner = c.querySelector('.tool-spinner');
    if (spinner) spinner.remove();
  });
  area.querySelectorAll('.activity-group').forEach(updateActivityGroup);
  resetToolHud();
  // FaceTickerをdoneモードに（ランダムピック）
  const ticker = area.querySelector('.face-ticker');
  if (unconfirmed) { ticker?.remove(); return; }
  if (ticker) {
    setFaceTickerMode('done');
    updateFaceTicker(ticker);
    // Move face-ticker to bottom
    area.appendChild(ticker);
  }
}

// ツールHUD
let _toolHudEl = null;
let _runningTools = 0;

function updateToolHud(area, delta) {
  _runningTools = Math.max(0, _runningTools + delta);

  if (!_toolHudEl) {
    _toolHudEl = document.createElement('div');
    _toolHudEl.className = 'tool-hud';
    if (area.firstChild) {
      area.insertBefore(_toolHudEl, area.firstChild);
    } else {
      area.appendChild(_toolHudEl);
    }
  }

  if (_runningTools > 0) {
    _toolHudEl.innerHTML =
      '<span class="hud-badge">' + _runningTools + '</span>' +
      '<span> tool' + (_runningTools > 1 ? 's' : '') + ' running</span>';
    _toolHudEl.style.display = '';
  } else {
    _toolHudEl.style.display = 'none';
  }
}

export function resetToolHud() {
  _runningTools = 0;
  if (_toolHudEl) _toolHudEl.style.display = 'none';
}

// Thinking bubble
export function showThinkingBubble(contentEl, label) {
  const area = getStreamArea(contentEl);
  const bubble = document.createElement('div');
  bubble.className = 'thinking-bubble';
  bubble.innerHTML =
    '<span class="thinking-label">' + escapeHtml(label || 'thinking') + '</span>' +
    '<span class="thinking-dot"></span><span class="thinking-dot"></span><span class="thinking-dot"></span>';
  area.appendChild(bubble);
  return bubble;
}

export function finalizeThinkingBubble(contentEl) {
  const area = getStreamArea(contentEl);
  const bubble = area.querySelector('.thinking-bubble');
  if (bubble) {
    bubble.classList.add('finalized');
    const dots = bubble.querySelectorAll('.thinking-dot');
    dots.forEach(d => d.style.animation = 'none');
  }
}

export function finalizeAllThinkingBubbles(contentEl) {
  const area = getStreamArea(contentEl);
  area.querySelectorAll('.thinking-bubble').forEach(b => {
    b.classList.add('finalized');
    b.querySelectorAll('.thinking-dot').forEach(d => d.style.animation = 'none');
  });
}

// Typing / FaceTicker indicator
export function showTypingIndicator(contentEl) {
  const area = getStreamArea(contentEl);

  // Remove existing ticker first to ensure it's always at the bottom
  const existing = area.querySelector('.face-ticker');
  if (existing) existing.remove();

  const ticker = document.createElement('div');
  ticker.className = 'face-ticker';
  ticker.innerHTML =
    '<span class="face-glyph">( ´･ω･`)</span>' +
    '<span class="face-verb">thinking…</span>';
  area.appendChild(ticker);

  pickRandomFaceTicker('default');
  updateFaceTicker(ticker);

  return ticker;
}

export function hideTypingIndicator(contentEl) {
  const area = getStreamArea(contentEl);
  const ticker = area.querySelector('.face-ticker');
  if (ticker) {
    ticker.remove();
  }
}


