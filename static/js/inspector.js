// ============================================================================
// EXECUTION INSPECTOR — read-only view of the active session runtime
// ============================================================================
import { api } from 'api';
import { sendMessage } from 'input';
import { state } from 'store';
import { escapeHtml } from 'utils';

let _modal = null;
let _content = null;
let _activeRequest = 0;
let _initialized = false;
let _lastInspectorData = null;
let _control = null;
let _goalActionPending = false;

function fmtNumber(value) {
  const n = Number(value || 0);
  return Number.isFinite(n) ? n.toLocaleString() : '0';
}

function fmtTokens(value) {
  const n = Number(value || 0);
  if (n >= 1000000) return (n / 1000000).toFixed(1) + 'M';
  if (n >= 1000) return (n / 1000).toFixed(n >= 10000 ? 0 : 1) + 'k';
  return fmtNumber(n);
}

function fmtDuration(ms) {
  const value = Number(ms);
  if (!Number.isFinite(value) || value < 0) return '—';
  if (value < 1000) return Math.round(value) + ' ms';
  if (value < 60000) return (value / 1000).toFixed(value < 10000 ? 1 : 0) + ' s';
  const minutes = Math.floor(value / 60000);
  const seconds = Math.round((value % 60000) / 1000);
  return minutes + 'm ' + seconds + 's';
}

function valueOrDash(value) {
  return value === null || value === undefined || value === '' ? '—' : String(value);
}

function runtimeCard(label, value, detail) {
  return `<div class="inspector-card">
    <span class="inspector-card-label">${escapeHtml(label)}</span>
    <strong>${escapeHtml(valueOrDash(value))}</strong>
    ${detail ? `<small>${escapeHtml(detail)}</small>` : ''}
  </div>`;
}

function usageItem(label, value) {
  return `<div class="inspector-usage-item"><span>${escapeHtml(label)}</span><strong>${escapeHtml(value)}</strong></div>`;
}

function categoryLabel(id, fallback) {
  const labels = {
    system_prompt: 'System prompt',
    tool_definitions: 'Tool definitions',
    rules: 'Rules',
    skills: 'Skills',
    mcp: 'MCP',
    subagent_definitions: 'Subagents',
    memory: 'Memory',
    conversation: 'Conversation',
  };
  return labels[id] || fallback || id;
}

function renderContext(context) {
  const categories = Array.isArray(context?.categories) ? context.categories : [];
  if (!context?.available) {
    return '<div class="inspector-empty">Detailed prompt composition is available after this session has run on the current API Server process.</div>';
  }
  const total = Number(context.estimated_total || 0)
    || categories.reduce((sum, category) => sum + Number(category.tokens || 0), 0);
  if (!categories.length) return '<div class="inspector-empty">No context categories were reported.</div>';
  return categories.map(category => {
    const tokens = Number(category.tokens || 0);
    const pct = total ? Math.max(1, Math.round(tokens / total * 100)) : 0;
    const id = String(category.id || 'other').replace(/[^a-z0-9_-]/gi, '');
    return `<div class="inspector-context-row" data-category="${escapeHtml(id)}">
      <div class="inspector-context-label"><span>${escapeHtml(categoryLabel(id, category.label))}</span><strong>${fmtTokens(tokens)}</strong></div>
      <div class="inspector-context-track"><i style="width:${pct}%"></i></div>
    </div>`;
  }).join('');
}

function renderTools(latestTurn) {
  const tools = Array.isArray(latestTurn?.tool_calls) ? latestTurn.tool_calls : [];
  if (!tools.length) return '<div class="inspector-empty">No tool calls in the latest turn.</div>';
  return tools.map(tool => {
    const status = ['complete', 'error', 'running', 'incomplete'].includes(tool.status)
      ? tool.status
      : 'incomplete';
    return `<div class="inspector-tool-row">
      <span class="inspector-tool-status ${status}" title="${escapeHtml(status)}"></span>
      <code>${escapeHtml(tool.name || 'tool')}</code>
      <span>${escapeHtml(fmtDuration(tool.recorded_span_ms))}</span>
    </div>`;
  }).join('');
}

function renderGoal(control, isRunning) {
  const goal = control?.goal;
  const contract = goal?.contract || {};
  const disabled = isRunning ? ' disabled' : '';
  const field = (name, label, value, rows = 2) => `
    <label class="goal-field"><span>${label}</span>
      <textarea data-goal-field="${name}" rows="${rows}"${disabled}>${escapeHtml(value || '')}</textarea>
    </label>`;
  const actions = goal ? `
    <button type="button" data-goal-action="save"${disabled}>Save</button>
    <button type="button" data-goal-action="${goal.status === 'paused' ? 'resume' : 'pause'}"${goal.status === 'paused' ? disabled : ''}>${goal.status === 'paused' ? 'Resume' : 'Pause'}</button>
    ${goal.status === 'active' && control?.continuation_prompt ? `<button type="button" class="primary" data-goal-action="continue"${disabled}>Continue</button>` : ''}
    <button type="button" class="danger" data-goal-action="clear">Clear</button>` : `
    <button type="button" class="primary" data-goal-action="save"${disabled}>Set goal</button>`;
  const stateText = goal
    ? `${goal.status} · ${fmtNumber(goal.turns_used)}/${fmtNumber(goal.max_turns)} turns`
    : 'No standing goal';
  return `<section class="inspector-section inspector-goal">
    <div class="inspector-section-title"><span>Goal</span><small>${escapeHtml(stateText)}</small></div>
    ${field('title', 'Objective', goal?.title || '', 2)}
    <label class="goal-field"><span>Turn budget (optional)</span>
      <input type="number" min="1" max="100000" step="1" data-goal-field="max_turns" value="${escapeHtml(goal?.max_turns ?? '')}"${disabled}>
    </label>
    <details${goal ? '' : ' open'}>
      <summary>Completion contract</summary>
      ${field('outcome', 'Outcome', contract.outcome)}
      ${field('verification', 'Verification', contract.verification)}
      ${field('constraints', 'Constraints', contract.constraints)}
      ${field('boundaries', 'Boundaries', contract.boundaries)}
      ${field('stop_when', 'Stop when blocked', contract.stop_when)}
    </details>
    ${goal?.last_reason ? `<div class="goal-decision"><strong>${escapeHtml(goal.last_verdict || 'status')}</strong><span>${escapeHtml(goal.last_reason)}</span></div>` : ''}
    ${control?.decision?.message ? `<div class="goal-decision"><span>${escapeHtml(control.decision.message)}</span></div>` : ''}
    <div class="goal-actions">${actions}</div>
    ${isRunning ? '<div class="inspector-empty">Pause takes effect at the next turn boundary. Clear removes the standing goal, not the current turn.</div>' : ''}
  </section>`;
}

function renderReceipt(control) {
  const receipt = control?.work_receipt;
  if (!receipt) {
    return `<section class="inspector-section">
      <div class="inspector-section-title">Work receipt</div>
      <div class="inspector-empty">No recorded work receipt for this session.</div>
    </section>`;
  }
  const verification = receipt.verification || {};
  const evidence = verification.evidence || {};
  const paths = Array.isArray(receipt.changed_paths) ? receipt.changed_paths : [];
  const failures = receipt.failed_mutations && typeof receipt.failed_mutations === 'object'
    ? Object.entries(receipt.failed_mutations)
    : [];
  return `<section class="inspector-section inspector-receipt">
    <div class="inspector-section-title"><span>Work receipt</span><span class="receipt-status ${escapeHtml(verification.status || 'unknown')}">${escapeHtml(verification.status || 'unknown')}</span></div>
    <div class="inspector-usage-grid">
      ${usageItem('Turn', receipt.turn_completed ? 'complete' : 'incomplete')}
      ${usageItem('Verification', verification.status || 'unverified')}
      ${usageItem('Scope', evidence.scope || '—')}
      ${usageItem('Exit code', evidence.exit_code ?? '—')}
    </div>
    ${evidence.canonical_command ? `<div class="inspector-route"><span>Check</span><code>${escapeHtml(evidence.canonical_command)}</code></div>` : ''}
    ${paths.length ? `<div class="receipt-paths"><span>Changed paths</span>${paths.slice(0, 20).map(path => `<code>${escapeHtml(path)}</code>`).join('')}</div>` : ''}
    ${failures.length ? `<div class="receipt-failures"><span>Failed edits</span>${failures.slice(0, 10).map(([path, info]) => `<code>${escapeHtml(path)} — ${escapeHtml(info?.error_preview || 'failed')}</code>`).join('')}</div>` : ''}
  </section>`;
}

function renderInspector(data, control = _control) {
  const session = data?.session || {};
  const runtime = data?.runtime || {};
  const reasoning = runtime.reasoning || {};
  const execution = data?.execution || {};
  const usage = data?.usage || {};
  const compression = data?.compression || {};
  const contextUsed = Number(usage.context_used || 0);
  const contextMax = Number(usage.context_max || 0);
  const contextText = contextMax
    ? `${fmtTokens(contextUsed)} / ${fmtTokens(contextMax)} (${fmtNumber(usage.context_percent)}%)`
    : fmtTokens(contextUsed);
  const nodeDetail = execution.node_id === 'local'
    ? 'local'
    : `${execution.node_connected ? 'connected' : 'disconnected'}${execution.node_platform ? ' · ' + execution.node_platform : ''}`;
  const runState = session.is_running ? 'Running' : 'Idle';

  _content.innerHTML = `
    ${renderGoal(control, session.is_running)}
    ${renderReceipt(control)}
    <section class="inspector-section">
      <div class="inspector-section-title"><span>Runtime</span><span class="inspector-run-state ${session.is_running ? 'running' : ''}">${runState}</span></div>
      <div class="inspector-card-grid">
        ${runtimeCard('Model', runtime.model, runtime.provider)}
        ${runtimeCard('Reasoning', reasoning.effort || 'default', runtime.api_mode)}
        ${runtimeCard('Profile', execution.profile, execution.workspace_mode)}
        ${runtimeCard('Workspace', execution.workspace, `${execution.node_id || 'local'} · ${nodeDetail}`)}
      </div>
      ${runtime.endpoint ? `<div class="inspector-route"><span>Endpoint</span><code>${escapeHtml(runtime.endpoint)}</code></div>` : ''}
      ${execution.workdir ? `<div class="inspector-route"><span>Workdir</span><code>${escapeHtml(execution.workdir)}</code></div>` : ''}
    </section>

    <section class="inspector-section">
      <div class="inspector-section-title">Usage</div>
      <div class="inspector-usage-grid">
        ${usageItem('Context', contextText)}
        ${usageItem('Input', fmtTokens(usage.input_tokens))}
        ${usageItem('Output', fmtTokens(usage.output_tokens))}
        ${usageItem('Cache read', fmtTokens(usage.cache_read_tokens))}
        ${usageItem('Cache write', fmtTokens(usage.cache_write_tokens))}
        ${usageItem('Reasoning', fmtTokens(usage.reasoning_tokens))}
        ${usageItem('API calls', fmtNumber(usage.api_calls))}
        ${usageItem('Tool calls', fmtNumber(usage.tool_calls))}
      </div>
    </section>

    <section class="inspector-section">
      <div class="inspector-section-title"><span>Context composition</span><small>estimated</small></div>
      <div class="inspector-context-list">${renderContext(data?.context)}</div>
    </section>

    <section class="inspector-section">
      <div class="inspector-section-title"><span>Latest turn</span><small>${escapeHtml(fmtDuration(data?.latest_turn?.recorded_span_ms))}</small></div>
      <div class="inspector-tool-list">${renderTools(data?.latest_turn)}</div>
    </section>

    <section class="inspector-section inspector-compression">
      <div class="inspector-section-title">Compression</div>
      <div class="inspector-usage-grid">
        ${usageItem('Observed', fmtNumber(compression.observed_count))}
        ${usageItem('Continuations', fmtNumber(compression.continuations))}
        ${usageItem('Handoff blocks', fmtNumber(compression.handoff_blocks))}
        ${usageItem('Lineage sessions', fmtNumber(compression.lineage_length))}
      </div>
    </section>`;
}

function ensureModal() {
  if (_modal) return;
  _modal = document.createElement('div');
  _modal.id = 'inspector-modal';
  _modal.setAttribute('aria-hidden', 'true');
  _modal.innerHTML = `
    <div id="inspector-modal-backdrop"></div>
    <aside id="inspector-modal-panel" role="dialog" aria-modal="true" aria-labelledby="inspector-modal-title">
      <header id="inspector-modal-header">
        <div><span id="inspector-modal-title">Execution Inspector</span><small>effective session state</small></div>
        <div class="inspector-header-actions">
          <button id="inspector-refresh" type="button" title="Refresh">↻</button>
          <button id="inspector-close" type="button" title="Close">×</button>
        </div>
      </header>
      <div id="inspector-modal-content"></div>
    </aside>`;
  document.body.appendChild(_modal);
  _content = document.getElementById('inspector-modal-content');
  document.getElementById('inspector-modal-backdrop')?.addEventListener('click', closeInspector);
  document.getElementById('inspector-close')?.addEventListener('click', closeInspector);
  document.getElementById('inspector-refresh')?.addEventListener('click', openInspector);
}

export function closeInspector() {
  if (!_modal) return;
  _activeRequest += 1;
  _modal.style.display = 'none';
  _modal.setAttribute('aria-hidden', 'true');
  document.body.style.overflow = '';
}

function updateControl(control) {
  _control = control || null;
  document.dispatchEvent(new CustomEvent('session-control-updated', { detail: _control }));
  if (_modal?.style.display === 'flex' && _lastInspectorData) {
    renderInspector(_lastInspectorData, _control);
  }
}

function goalBody() {
  const value = name => _content.querySelector(`[data-goal-field="${name}"]`)?.value?.trim() || '';
  const budget = value('max_turns');
  if (budget && (!Number.isSafeInteger(Number(budget)) || Number(budget) < 1)) {
    throw new Error('Turn budget must be a positive integer.');
  }
  return {
    ...(budget ? { max_turns: Number(budget) } : _control?.goal?.max_turns ? { max_turns: _control.goal.max_turns } : {}),
    title: value('title'),
    contract: {
      outcome: value('outcome'),
      verification: value('verification'),
      constraints: value('constraints'),
      boundaries: value('boundaries'),
      stop_when: value('stop_when'),
    },
  };
}

async function handleGoalAction(action) {
  const sessionId = state.activeSessionId;
  const requestId = _activeRequest;
  if (!sessionId || (state.streamingSessions.has(sessionId) && !['pause', 'clear'].includes(action))) return;
  if (action === 'continue') {
    const prompt = _control?.continuation_prompt;
    if (!prompt) return;
    closeInspector();
    await sendMessage({ sessionId, prompt });
    return;
  }

  let control;
  if (action === 'save') {
    const body = goalBody();
    if (!body.title) {
      _content.querySelector('[data-goal-field="title"]')?.focus();
      return;
    }
    control = await api('PUT', '/sessions/' + encodeURIComponent(sessionId) + '/goal', body);
  } else {
    control = await api('POST', '/sessions/' + encodeURIComponent(sessionId) + '/goal/action', { action });
  }
  if (state.activeSessionId !== sessionId || requestId !== _activeRequest) return;
  updateControl(control);
  if (['save', 'resume'].includes(action) && control?.continuation_prompt && !state.streamingSessions.has(sessionId)) {
    closeInspector();
    await sendMessage({ sessionId, prompt: control.continuation_prompt });
  }
}

export async function openInspector() {
  const sessionId = state.activeSessionId;
  if (!sessionId) return;
  ensureModal();
  const requestId = ++_activeRequest;
  _modal.style.display = 'flex';
  _modal.setAttribute('aria-hidden', 'false');
  document.body.style.overflow = 'hidden';
  _content.innerHTML = '<div class="inspector-loading">Loading execution state…</div>';
  try {
    const [data, control] = await Promise.all([
      api('GET', '/sessions/' + encodeURIComponent(sessionId) + '/inspector'),
      api('GET', '/sessions/' + encodeURIComponent(sessionId) + '/control'),
    ]);
    if (requestId !== _activeRequest || state.activeSessionId !== sessionId) return;
    _lastInspectorData = data;
    _control = control;
    document.dispatchEvent(new CustomEvent('session-control-updated', { detail: control }));
    renderInspector(data, control);
  } catch (error) {
    if (requestId !== _activeRequest || state.activeSessionId !== sessionId) return;
    _content.innerHTML = `<div class="inspector-error">Could not load inspector data.<small>${escapeHtml(error?.message || String(error))}</small></div>`;
  }
}

export function initInspector() {
  if (_initialized) return;
  _initialized = true;
  ensureModal();
  document.addEventListener('click', event => {
    const trigger = event.target.closest?.('#session-inspector-trigger, #session-goal-trigger');
    if (trigger) {
      event.preventDefault();
      openInspector();
      return;
    }
    const actionButton = event.target.closest?.('[data-goal-action]');
    if (!actionButton || !_modal?.contains(actionButton)) return;
    event.preventDefault();
    if (_goalActionPending) return;
    _goalActionPending = true;
    actionButton.disabled = true;
    handleGoalAction(actionButton.dataset.goalAction).catch(error => {
      if (_content) {
        _content.insertAdjacentHTML('afterbegin', `<div class="inspector-error">Goal action failed.<small>${escapeHtml(error?.message || String(error))}</small></div>`);
      }
    }).finally(() => {
      _goalActionPending = false;
      actionButton.disabled = false;
    });
  });
  document.addEventListener('session-control-stream-update', event => {
    if (event.detail?.session_id && event.detail.session_id !== state.activeSessionId) return;
    updateControl(event.detail?.control || event.detail);
  });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && _modal?.style.display === 'flex') closeInspector();
  });
  state.subscribe((oldState, newState, action) => {
    if (action?.type === 'SET_ACTIVE_SESSION' && oldState.activeSessionId !== newState.activeSessionId) {
      closeInspector();
    }
  });
}
