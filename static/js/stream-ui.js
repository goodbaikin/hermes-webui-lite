// ============================================================================
// STREAM-UI — ストリーミング中のUI更新関数群
// ============================================================================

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

export function deactivateTextBlock(contentEl) {
  const area = getStreamArea(contentEl);
  const blocks = area.querySelectorAll('.text-block');
  blocks.forEach(b => b.dataset.active = 'false');
}

export function appendToolBlock(contentEl, toolName, preview, args, toolCallId) {
  if (!toolName || !toolName.trim()) return null;
  if (!preview || !preview.trim()) return null;  // previewが空ならカードを作らない

  const area = getStreamArea(contentEl);

  // 重複防止: 同じ tool_call_id の running カードが既に存在すればスキップ
  if (toolCallId) {
    const existing = area.querySelector('.tool-card.running[data-tool-call-id="' + CSS.escape(toolCallId) + '"]');
    if (existing) return existing;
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
    '<div class="tool-spinner"></div>';
  area.appendChild(card);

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

export function completeAllToolCards(contentEl) {
  const area = getStreamArea(contentEl);
  area.querySelectorAll('.tool-card.running').forEach(c => {
    c.classList.remove('running');
    c.classList.add('completed');
    const status = c.querySelector('.tool-status');
    if (status) status.textContent = 'done';
    const spinner = c.querySelector('.tool-spinner');
    if (spinner) spinner.remove();
  });
  resetToolHud();
  // FaceTickerをdoneモードに（ランダムピック）
  const ticker = area.querySelector('.face-ticker');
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


