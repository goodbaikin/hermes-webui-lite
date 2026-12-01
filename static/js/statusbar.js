// ============================================================================
// STATUS BAR — TUI StatusRule 風の下部情報帯
// ============================================================================
import { api } from 'api';
import { state } from 'store';
import { shortModelLabel } from 'model-picker';
import { escapeHtml } from 'utils';
import { initUsageLimits } from 'usage-limits';

initUsageLimits();


let _ctxUsed = 0;
let _ctxMax = 0;
let _ctxPct = 0;
let _currentModel = '';
let _goal = null;
let _receipt = null;
let _goalEvaluating = false;


function ctxColorClass(pct) {
  if (pct == null) return 'ctx-good';
  if (pct >= 95) return 'ctx-critical';
  if (pct > 80) return 'ctx-bad';
  if (pct >= 50) return 'ctx-warn';
  return 'ctx-good';
}

function modelHtml() {
  const full = _currentModel || state.currentModel || '';
  const label = shortModelLabel(full) || 'model --';
  return `
    <button id="session-model-picker-trigger" class="status-runtime-chip" title="${escapeAttr(full || 'Model not loaded')}">
      <span class="model-name">${escapeHtml(label)}</span>
    </button>
    <button id="session-reasoning-picker-trigger" class="status-runtime-chip reasoning-chip" title="Reasoning level">
      <span class="reasoning-gauge" aria-hidden="true"><i></i><i></i><i></i><i></i></span>
      <span class="reasoning-label">Default</span>
    </button>`;
}

function goalHtml() {
  const status = _goalEvaluating ? 'evaluating' : (_goal?.status || 'idle');
  const label = _goalEvaluating
    ? 'Goal checking'
    : !_goal
      ? 'Goal'
      : _goal.status === 'active'
        ? `Goal ${Number(_goal.turns_used || 0).toLocaleString()}/${Number(_goal.max_turns || 0).toLocaleString()}`
        : `Goal ${_goal.status}`;
  return `<button id="session-goal-trigger" class="status-runtime-chip goal-chip ${escapeAttr(status)}" aria-label="${escapeAttr(label)}" title="${escapeAttr(_goal?.title || 'Set a standing goal')}">
    <span class="goal-dot" aria-hidden="true"></span><span>${escapeHtml(label)}</span>
  </button>`;
}

function receiptIconHtml() {
  const status = _receipt?.verification?.status || 'unknown';
  const icons = { passed: '✓', failed: '×', stale: '!', unverified: '?', not_applicable: '◎' };
  return `<span class="inspector-chip-icon receipt-${escapeAttr(status)}" aria-hidden="true">${icons[status] || '◎'}</span>`;
}

function applyControl(control) {
  _goal = control?.goal || null;
  _receipt = control?.work_receipt || _receipt;
  _goalEvaluating = false;
  renderStatusBar();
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
  const invalid = _ctxUsed > _ctxMax;
  const color = ctxColorClass(invalid ? 100 : _ctxPct);
  const filled = Math.round(Math.max(0, Math.min(100, _ctxPct)) / 10);
  const bar = invalid ? '!!!!!!!!!!' : '█'.repeat(filled) + '░'.repeat(10 - filled);
  return `<span class="ctx-bar ${color}" aria-hidden="true">[${bar}]</span>
    <span class="ctx-pct ${color}">${invalid ? 'ERR' : `${_ctxPct}%`}</span>`;
}

function renderStatusBar() {
  const indicator = $('status-indicator');
  if (!indicator) return;

  let html = modelHtml();

  // コンテキストゲージ兼インスペクタ入口
  const ctxHtml = renderContextHtml();

  html += goalHtml();
  const verificationStatus = _receipt?.verification?.status || 'unknown';
  html += `<button id="session-inspector-trigger" class="status-runtime-chip status-inspector-chip" title="Context: ${fmtK(_ctxUsed)}/${fmtK(_ctxMax)} · Work receipt: ${escapeAttr(verificationStatus)}">
    ${receiptIconHtml()}
    ${ctxHtml || '<span class="inspector-chip-label">Inspect</span>'}
  </button>`;

  indicator.innerHTML = html;
  document.dispatchEvent(new CustomEvent('status-runtime-rendered'));
}

// ============================================================================
// PUBLIC API
// ============================================================================

export function startStreaming(model) {
  if (model) _currentModel = model;
  renderStatusBar();
}

export function stopStreaming() {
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
  _goal = null;
  _receipt = null;
  _goalEvaluating = false;
  if (sessionId) {
    try {
      const data = await api('GET', '/sessions/' + sessionId);
      const session = data && data.session ? data.session : data;
      const modelConfig = session && session.model_config ? session.model_config : null;
      sessionModel = (modelConfig && modelConfig.model) || (session && session.model) || '';
    } catch (e) {
      // Fallback to global config
    }
    try {
      const control = await api('GET', '/sessions/' + encodeURIComponent(sessionId) + '/control');
      if (state.activeSessionId === sessionId) {
        applyControl(control);
        document.dispatchEvent(new CustomEvent('session-control-stream-update', { detail: control }));
      }
    } catch (e) {
      // Goal controls are optional on older API Servers.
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

document.addEventListener('goal-evaluating', event => {
  if (event.detail?.session_id && event.detail.session_id !== state.activeSessionId) return;
  _goalEvaluating = true;
  renderStatusBar();
});

document.addEventListener('session-control-updated', event => {
  applyControl(event.detail);
});

document.addEventListener('work-receipt-updated', event => {
  if (event.detail?.session_id && event.detail.session_id !== state.activeSessionId) return;
  _receipt = event.detail?.receipt || event.detail || null;
  renderStatusBar();
});
