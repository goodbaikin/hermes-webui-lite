// ============================================================================
// SESSION MODEL PICKER — landing defaults and live per-session runtime controls
// ============================================================================
import { api } from 'api';
import { state } from 'store';
import { escapeHtml, showConnectionError } from 'utils';
import { fetchAvailableModels, fetchCurrentModel, providerLabel, shortModelLabel } from 'model-picker';

const REASONING_LEVELS = [
  { value: 'none', label: 'Off', description: 'No reasoning' },
  { value: 'low', label: 'Low', description: 'Fast, light reasoning' },
  { value: 'medium', label: 'Medium', description: 'Balanced for everyday tasks' },
  { value: 'high', label: 'High', description: 'Deeper reasoning for complex tasks' },
  { value: 'xhigh', label: 'XHigh', description: 'Extra-high reasoning depth' },
  { value: 'max', label: 'Max', description: 'Maximum reasoning depth' },
];
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;

let _models = [];
let _providers = [];
let _currentProvider = '';
let _globalProvider = '';
let _globalModel = '';
let _landingModel = '';
let _landingProvider = '';
let _landingReasoning = '';
let _landingTier = null;
let _sessionModel = '';
let _sessionProvider = '';
let _sessionReasoning = '';
let _sessionTier = null;
let _runtimeVersion = 0;
let _runtimePending = false;
let _sessionUsesGlobal = true;
let _modelCacheByProvider = {};
let _initialized = false;

function inferProvider(modelId) {
  if (!modelId) return _currentProvider || _globalProvider || '';
  return _currentProvider || _globalProvider || (String(modelId).includes('/') ? String(modelId).split('/')[0] : '');
}

function isStreaming() {
  return !!state.activeSessionId && state.streamingSessions.has(state.activeSessionId);
}

function runtimeLocked() { return isStreaming() || _runtimePending; }

function selectedMetadata(scope) {
  const model = (scope === 'landing' ? _landingModel : _sessionModel) || _globalModel;
  const provider = (scope === 'landing' ? _landingProvider : _sessionProvider) || _globalProvider;
  return _modelCacheByProvider[provider || '__default__']?.models.find(item => item.id === model);
}

function reasoningConfig(value) {
  if (!value) return null;
  if (value === 'none') return { enabled: false };
  return { enabled: true, effort: value };
}

function renderReasoningTrigger(id, value) {
  const button = document.getElementById(id);
  if (!button) return;
  const selected = REASONING_LEVELS.find(level => level.value === value);
  button.querySelector('.reasoning-label').textContent = selected?.label || 'Default';
  const fill = selected ? REASONING_LEVELS.indexOf(selected) : 0;
  button.querySelectorAll('.reasoning-gauge i').forEach((bar, index) => {
    bar.classList.toggle('filled', value !== 'none' && index < fill);
  });
}

function renderTriggers() {
  const landing = document.querySelector('#landing-session-model-picker-trigger .smp-trigger-label');
  if (landing) landing.textContent = _landingModel ? shortModelLabel(_landingModel) : 'Global model';
  const landingBtn = document.getElementById('landing-session-model-picker-trigger');
  if (landingBtn) landingBtn.classList.toggle('active', !!_landingModel);

  const modelLabel = document.querySelector('#session-model-picker-trigger .model-name');
  if (modelLabel) modelLabel.textContent = shortModelLabel(_sessionModel || _globalModel) || 'model --';

  renderReasoningTrigger('landing-session-reasoning-picker-trigger', _landingReasoning);
  renderReasoningTrigger('session-reasoning-picker-trigger', _sessionReasoning);
  const reasoningBtn = document.getElementById('session-reasoning-picker-trigger');
  if (reasoningBtn) reasoningBtn.disabled = runtimeLocked();
  const modelBtn = document.getElementById('session-model-picker-trigger');
  if (modelBtn) modelBtn.disabled = runtimeLocked();
}

async function loadProviderModels(provider) {
  const pid = provider || _currentProvider || _globalProvider || '';
  const cacheKey = pid || '__default__';
  const cached = _modelCacheByProvider[cacheKey];
  if (cached && Date.now() - cached.ts < CACHE_TTL_MS) {
    _models = cached.models;
    _currentProvider = cached.provider || pid;
    return;
  }
  const data = await fetchAvailableModels(pid || undefined);
  _modelCacheByProvider[cacheKey] = { models: data?.models || [], provider: data?.provider || pid, ts: Date.now() };
  if (_currentProvider !== pid) return;
  _models = data?.models || [];
  _currentProvider = data?.provider || pid;
  if (data?.providers) _providers = data.providers;
}

async function loadModels() {
  try {
    const [current, available] = await Promise.all([fetchCurrentModel(), fetchAvailableModels()]);
    _globalModel = current?.model || '';
    _globalProvider = current?.provider || '';
    _currentProvider = available?.provider || _globalProvider;
    _providers = available?.providers || [];
    _models = available?.models || [];
    _modelCacheByProvider[_currentProvider || '__default__'] = {
      models: _models, provider: _currentProvider, ts: Date.now(),
    };
  } catch (e) {
    console.error('[SessionModelPicker] Failed to load models:', e);
  }
  renderTriggers();
}

async function loadActiveSessionRuntime() {
  const sessionId = state.activeSessionId;
  const version = ++_runtimeVersion;
  _runtimePending = !!sessionId;
  renderTriggers();
  if (!sessionId) return;
  try {
    const data = await api('GET', '/sessions/' + encodeURIComponent(sessionId));
    if (state.activeSessionId !== sessionId || version !== _runtimeVersion) return;
    const session = data?.session || data || {};
    const config = session.model_config || {};
    _sessionUsesGlobal = !config.model;
    _sessionModel = config.model || session.model || _globalModel;
    _sessionProvider = config.provider || _globalProvider;
    _sessionTier = config.service_tier ?? null;
    _sessionReasoning = config.reasoning_config?.enabled === false
      ? 'none'
      : (config.reasoning_config?.effort || '');
    _currentProvider = _sessionProvider;
    try { await loadProviderModels(_sessionProvider); }
    catch (error) { if (version === _runtimeVersion) showConnectionError('Could not load models: ' + error.message); }
  } catch (e) {
    if (state.activeSessionId !== sessionId || version !== _runtimeVersion) return;
    _sessionModel = state.currentModel || _globalModel;
    _sessionProvider = _globalProvider;
    _sessionReasoning = '';
    _sessionTier = null;
  } finally {
    if (version === _runtimeVersion) { _runtimePending = false; renderTriggers(); }
  }
}

function modelOptionsHtml(scope) {
  const selectedModel = scope === 'landing' ? _landingModel : (_sessionUsesGlobal ? '' : _sessionModel);
  const globalDesc = _globalModel ? `Global: ${escapeHtml(shortModelLabel(_globalModel))}` : 'Use global config';
  const tier = scope === 'landing' ? _landingTier : _sessionTier;
  const fast = selectedMetadata(scope)?.supports_fast_mode === true;
  let html = '<div class="session-model-group">Speed · next turn</div><div class="session-model-providers">';
  for (const [value, label] of [['default', 'Default'], ['', 'Normal'], ['priority', 'Fast']]) {
    html += `<button class="session-model-provider session-tier-option${(tier ?? 'default') === value ? ' selected' : ''}" data-tier="${value}"${value === 'priority' && !fast ? ' disabled' : ''}>${label}</button>`;
  }
  html += `</div><div class="session-model-loading">${fast ? 'Fast: higher usage/cost.' : 'Fast unavailable for this model.'}</div>`;
  html += `
    <div class="session-model-option${!selectedModel ? ' selected' : ''}" data-model="" data-provider="">
      <span class="session-model-name">Global default</span>
      <span class="session-model-id">${globalDesc}</span>
    </div>`;

  const authed = _providers.filter(provider => provider && provider.authenticated);
  if (authed.length) {
    html += '<div class="session-model-group">Provider</div><div class="session-model-providers">';
    for (const provider of authed) {
      const id = provider.id || provider;
      html += `<button class="session-model-provider${id === _currentProvider ? ' selected' : ''}" data-provider="${escapeHtml(id)}">${escapeHtml(providerLabel(id))}</button>`;
    }
    html += '</div>';
  }

  html += `<div class="session-model-group">${escapeHtml(providerLabel(_currentProvider))}</div>`;
  if (!_models.length) {
    html += '<div class="session-model-loading">Loading models...</div>';
  } else {
    for (const model of _models) {
      const id = model.id || model;
      html += `<div class="session-model-option${id === selectedModel ? ' selected' : ''}" data-model="${escapeHtml(id)}" data-provider="${escapeHtml(inferProvider(id))}">
        <span class="session-model-name">${escapeHtml(shortModelLabel(id))}</span>
        <span class="session-model-id">${escapeHtml(id)}</span>
      </div>`;
    }
  }
  return html;
}

function renderModelDropdown(dropdown, scope) {
  dropdown.dataset.scope = scope;
  dropdown.innerHTML = modelOptionsHtml(scope);
  dropdown.querySelectorAll('.session-tier-option').forEach(button => {
    button.addEventListener('click', async event => {
      event.stopPropagation();
      if (button.disabled || (scope === 'session' && runtimeLocked())) return;
      const tier = button.dataset.tier === 'default' ? null : button.dataset.tier;
      if (scope === 'landing') _landingTier = tier;
      else if (!await applySessionRuntime({ service_tier: tier })) return;
      closeSessionModelPicker();
    });
  });
  dropdown.querySelectorAll('.session-model-provider[data-provider]').forEach(button => {
    button.addEventListener('click', async event => {
      event.stopPropagation();
      if (scope === 'session' && runtimeLocked()) return;
      const provider = button.dataset.provider || '';
      if (!provider || provider === _currentProvider) return;
      _currentProvider = provider;
      dropdown.innerHTML = '<div class="session-model-loading">Loading models...</div>';
      const version = _runtimeVersion;
      try { await loadProviderModels(provider); }
      catch (error) { if (version === _runtimeVersion && dropdown.classList.contains('open')) showConnectionError('Could not load models: ' + error.message); }
      if (version === _runtimeVersion && dropdown.classList.contains('open')) renderModelDropdown(dropdown, scope);
    });
  });
  dropdown.querySelectorAll('.session-model-option').forEach(option => {
    option.addEventListener('click', async event => {
      event.stopPropagation();
      if (scope === 'session' && runtimeLocked()) return;
      const model = option.dataset.model || '';
      const provider = option.dataset.provider || '';
      const catalog = model ? _models : _modelCacheByProvider[_globalProvider || '__default__']?.models;
      const unsupported = catalog?.find(item => item.id === (model || _globalModel))?.supports_fast_mode !== true;
      if (scope === 'landing') {
        _landingModel = model;
        _landingProvider = provider;
        if (_landingTier === 'priority' && unsupported) _landingTier = null;
      } else {
        const body = model ? { model, provider } : { model_config: null };
        if (model && unsupported && _sessionTier === 'priority') body.service_tier = null;
        if (!await applySessionRuntime(body)) return;
      }
      closeSessionModelPicker();
      renderTriggers();
      if (scope === 'landing') window.dispatchEvent(new Event('hermes:landing-runtime'));
    });
  });
}

function renderReasoningDropdown(dropdown, scope) {
  const current = scope === 'landing' ? _landingReasoning : _sessionReasoning;
  let html = `<button class="session-reasoning-option${!current ? ' selected' : ''}" data-effort="">
    <span>Default</span><small>Use profile setting</small></button>`;
  const efforts = selectedMetadata(scope)?.reasoning_efforts;
  const levels = Array.isArray(efforts) ? efforts.map(value => REASONING_LEVELS.find(level => level.value === value)
    || { value, label: value, description: 'Reasoning effort' }) : REASONING_LEVELS;
  for (const level of levels) {
    html += `<button class="session-reasoning-option${level.value === current ? ' selected' : ''}" data-effort="${escapeHtml(level.value)}">
      <span>${escapeHtml(level.label)}</span><small>${escapeHtml(level.description)}</small></button>`;
  }
  dropdown.innerHTML = html;
  dropdown.querySelectorAll('.session-reasoning-option').forEach(option => {
    option.addEventListener('click', async event => {
      event.stopPropagation();
      if (scope === 'session' && runtimeLocked()) return;
      const effort = option.dataset.effort || '';
      if (scope === 'landing') {
        _landingReasoning = effort;
        renderTriggers();
      } else {
        if (!await applySessionRuntime({ reasoning_config: reasoningConfig(effort) })) return;
      }
      closeSessionModelPicker();
    });
  });
}

function syncUpdatedSession(session) {
  if (!session) return;
  const config = session.model_config || {};
  _sessionUsesGlobal = !config.model;
  _sessionModel = config.model || session.model || _globalModel;
  _sessionProvider = config.provider || _globalProvider;
  _sessionTier = config.service_tier ?? null;
  _sessionReasoning = config.reasoning_config?.enabled === false
    ? 'none'
    : (config.reasoning_config?.effort || '');
  state.dispatch({ type: 'SET_MODEL', payload: _sessionModel });
  if (Array.isArray(state.sessions)) {
    state.dispatch({
      type: 'SET_SESSIONS',
      payload: state.sessions.map(item => item.id === session.id ? { ...item, ...session } : item),
    });
  }
  renderTriggers();
}

async function applySessionRuntime(body) {
  const sessionId = state.activeSessionId;
  if (!sessionId || runtimeLocked()) return false;
  const version = ++_runtimeVersion;
  _runtimePending = true;
  renderTriggers();
  try {
    const data = await api('PATCH', '/sessions/' + encodeURIComponent(sessionId), body);
    if (state.activeSessionId !== sessionId || version !== _runtimeVersion) return false;
    if (!data?.session) throw new Error('Missing updated session');
    syncUpdatedSession(data.session);
    return true;
  } catch (error) {
    if (state.activeSessionId === sessionId && version === _runtimeVersion) showConnectionError('Could not save session settings: ' + error.message);
    return false;
  } finally {
    if (version === _runtimeVersion) { _runtimePending = false; renderTriggers(); }
  }
}

function openDropdown(trigger, dropdown) {
  closeSessionModelPicker();
  dropdown.classList.add('open');
  trigger.classList.add('open');
}

export async function initSessionModelPicker() {
  if (_initialized) return;
  _initialized = true;

  document.addEventListener('click', async event => {
    const landingTrigger = event.target.closest('#landing-session-model-picker-trigger');
    const landingReasoningTrigger = event.target.closest('#landing-session-reasoning-picker-trigger');
    const modelTrigger = event.target.closest('#session-model-picker-trigger');
    const reasoningTrigger = event.target.closest('#session-reasoning-picker-trigger');
    if (landingTrigger) {
      event.stopPropagation();
      const dropdown = document.getElementById('landing-session-model-picker-dropdown');
      if (!dropdown) return;
      renderModelDropdown(dropdown, 'landing');
      openDropdown(landingTrigger, dropdown);
      return;
    }
    if (landingReasoningTrigger) {
      event.stopPropagation();
      const dropdown = document.getElementById('landing-session-reasoning-picker-dropdown');
      renderReasoningDropdown(dropdown, 'landing');
      openDropdown(landingReasoningTrigger, dropdown);
      return;
    }
    if (modelTrigger && !modelTrigger.disabled) {
      event.stopPropagation();
      const dropdown = document.getElementById('session-model-picker-dropdown');
      if (!dropdown) return;
      renderModelDropdown(dropdown, 'session');
      openDropdown(modelTrigger, dropdown);
      return;
    }
    if (reasoningTrigger && !reasoningTrigger.disabled) {
      event.stopPropagation();
      const dropdown = document.getElementById('session-reasoning-picker-dropdown');
      if (!dropdown) return;
      renderReasoningDropdown(dropdown, 'session');
      openDropdown(reasoningTrigger, dropdown);
      return;
    }
    if (!event.target.closest('.session-model-option, .session-model-provider, .session-reasoning-option')) {
      closeSessionModelPicker();
    }
  });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape') closeSessionModelPicker();
  });
  document.addEventListener('status-runtime-rendered', renderTriggers);
  state.subscribe((oldState, newState, action) => {
    if (action?.type === 'SET_ACTIVE_SESSION' && oldState.activeSessionId !== newState.activeSessionId) {
      closeSessionModelPicker();
      void loadActiveSessionRuntime();
    }
    if (action?.type === 'STREAMING_START' || action?.type === 'STREAMING_END') {
      closeSessionModelPicker();
      renderTriggers();
    }
  });

  await loadModels();
  await loadActiveSessionRuntime();
}

export function closeSessionModelPicker() {
  document.querySelectorAll('#landing-session-model-picker-dropdown, #landing-session-reasoning-picker-dropdown, #session-model-picker-dropdown, #session-reasoning-picker-dropdown').forEach(dropdown => dropdown.classList.remove('open'));
  document.querySelectorAll('#landing-session-model-picker-trigger, #landing-session-reasoning-picker-trigger, #session-model-picker-trigger, #session-reasoning-picker-trigger').forEach(trigger => trigger.classList.remove('open'));
}

export function resetSessionModelSelection() {
  _landingModel = '';
  _landingProvider = '';
  _landingReasoning = '';
  _landingTier = null;
  renderTriggers();
  window.dispatchEvent(new Event('hermes:landing-runtime'));
}

export function getCurrentSessionModelSelection() {
  if (!_landingModel && !_landingReasoning && _landingTier === null) return null;
  const selection = {};
  if (_landingModel) {
    selection.model = _landingModel;
    selection.provider = _landingProvider || inferProvider(_landingModel);
  }
  if (_landingReasoning) selection.reasoning_config = reasoningConfig(_landingReasoning);
  if (_landingTier !== null) selection.service_tier = _landingTier;
  return selection;
}
