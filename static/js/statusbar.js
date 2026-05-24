// ============================================================================
// STATUS BAR — TUI StatusRule 風の下部情報帯
// ============================================================================
import { api } from 'api';
import { state } from 'store';

const CTX_BAR_WIDTH = 10;

let _streamStartTime = null;
let _streamEndTime = null;
let _streamTimerId = null;
let _lastResponseDuration = 0;  // 最後の返答にかかった時間（ms）
let _ctxUsed = 0;
let _ctxMax = 0;
let _ctxPct = 0;
let _currentModel = '';

function ctxBar(pct) {
  const p = Math.max(0, Math.min(100, pct || 0));
  const filled = Math.round((p / 100) * CTX_BAR_WIDTH);
  return '█'.repeat(filled) + '░'.repeat(CTX_BAR_WIDTH - filled);
}

function ctxColorClass(pct) {
  if (pct == null) return 'ctx-good';
  if (pct >= 95) return 'ctx-critical';
  if (pct > 80) return 'ctx-bad';
  if (pct >= 50) return 'ctx-warn';
  return 'ctx-good';
}

function fmtDuration(ms) {
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${m}m ${rem.toString().padStart(2, '0')}s`;
}

function shortModelLabel(model) {
  if (!model) return '';
  return String(model)
    .split('/').pop()
    .replace(/^claude[-_]/, '')
    .replace(/^anthropic[-_]/, '')
    .replace(/[-_]/g, ' ')
    .replace(/\b(\d+)\s+(\d+)\b/g, '$1.$2')
    .trim();
}

function modelHtml() {
  const full = _currentModel || state.currentModel || '';
  const label = shortModelLabel(full) || 'model --';
  return `<span class="model-name" title="${escapeAttr(full || 'Model not loaded')}">${escapeHtml(label)}</span>`;
}

function escapeHtml(str) {
  return String(str || '').replace(/[&<>"']/g, function(m) {
    const map = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;' };
    return map[m];
  });
}

function escapeAttr(str) {
  return escapeHtml(str).replace(/`/g, '&#096;');
}

function fmtK(n) {
  if (n >= 1000000) return (n / 1000000).toFixed(1) + 'M';
  if (n >= 1000) return (n / 1000).toFixed(n >= 10000 ? 0 : 1) + 'k';
  return String(n);
}

function $(id) { return document.getElementById(id); }

function renderContextHtml() {
  if (!_ctxMax) return '';
  // 異常値検出: used > max の場合はエラーマークを表示
  if (_ctxUsed > _ctxMax) {
    return `
      <span class="ctx-bar ctx-critical">[!!!!!!!!!!]</span>
      <span class="ctx-pct ctx-critical">ERR</span>
      <span class="sep">│</span>
      <span class="ctx-num ctx-critical">${fmtK(_ctxUsed)}/${fmtK(_ctxMax)}</span>
    `;
  }
  const colorClass = ctxColorClass(_ctxPct);
  const bar = ctxBar(_ctxPct);
  return `
    <span class="ctx-bar ${colorClass}">[${bar}]</span>
    <span class="ctx-pct ${colorClass}">${_ctxPct}%</span>
    <span class="sep">│</span>
    <span class="ctx-num">${fmtK(_ctxUsed)}/${fmtK(_ctxMax)}</span>
  `;
}

function renderStatusBar() {
  const indicator = $('status-indicator');
  if (!indicator) return;

  let html = modelHtml();

  // コンテキストゲージ（左側）
  const ctxHtml = renderContextHtml();
  if (ctxHtml) {
    if (html) html += `<span class="sep">│</span>`;
    html += ctxHtml;
  }

  // 応答時間（サーバーからの elapsed_ms のみ、ローカルタイマーなし）
  if (_lastResponseDuration > 0) {
    if (html) html += `<span class="sep">│</span>`;
    html += `<span class="duration">${fmtDuration(_lastResponseDuration)}</span>`;
  } else {
    if (html) html += `<span class="sep">│</span>`;
    html += `<span class="duration">--</span>`;
  }

  indicator.innerHTML = html;
}

// ============================================================================
// PUBLIC API
// ============================================================================

export function startStreaming(model) {
  _streamStartTime = Date.now();
  _streamEndTime = null;
  _lastResponseDuration = 0;
  if (model) _currentModel = model;
  renderStatusBar();
}

export function stopStreaming(durationMs) {
  _streamEndTime = Date.now();
  if (_streamStartTime) {
    _lastResponseDuration = _streamEndTime - _streamStartTime;
  } else if (durationMs > 0) {
    _lastResponseDuration = durationMs;
  }
  _streamStartTime = null;
  _streamEndTime = null;
  renderStatusBar();
}

export function updateContext(used, max, pct) {
  _ctxUsed = used || 0;
  _ctxMax = max || 0;
  _ctxPct = pct || 0;
  renderStatusBar();
}

export async function initStatusBar(sessionId) {
  let sessionModel = '';
  if (sessionId) {
    try {
      const data = await api('GET', '/sessions/' + sessionId);
      const session = data && data.session ? data.session : data;
      const modelConfig = session && session.model_config ? session.model_config : null;
      sessionModel = (modelConfig && modelConfig.model) || (session && session.model) || '';
    } catch (e) {
      // Fallback to global config
    }
  }

  if (sessionModel) {
    _currentModel = sessionModel;
    state.dispatch({ type: 'SET_MODEL', payload: sessionModel });
  } else {
    try {
      const cfg = await api('GET', '/config');
      _currentModel = (cfg && cfg.model) || state.currentModel || '';
      if (_currentModel) state.dispatch({ type: 'SET_MODEL', payload: _currentModel });
    } catch (e) {
      _currentModel = state.currentModel || _currentModel || '';
    }
  }

  renderStatusBar();
}

// Keep the model chip in sync when settings changes the global model.
state.subscribe((oldState, newState, action) => {
  if (action && action.type === 'SET_MODEL' && oldState.currentModel !== newState.currentModel) {
    _currentModel = newState.currentModel || '';
    renderStatusBar();
  }
});

// Listen for server-sent elapsed time updates
document.addEventListener('stream-elapsed', (e) => {
  const { elapsedMs } = e.detail;
  if (elapsedMs > 0) {
    // Server-only elapsed time — no local timer
    _lastResponseDuration = elapsedMs;
    renderStatusBar();
  }
});
