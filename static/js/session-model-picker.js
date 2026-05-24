// ============================================================================
// SESSION MODEL PICKER — optional model override for a newly-created session
// ============================================================================
import { escapeHtml } from 'utils';
import { fetchAvailableModels, fetchCurrentModel } from 'model-picker';

let _btn = null;
let _dd = null;
let _models = [];
let _providers = [];
let _currentProvider = '';
let _globalProvider = '';
let _globalModel = '';
let _selectedModel = '';
let _selectedProvider = '';
let _modelCacheByProvider = {};
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
let _initialized = false;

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

function providerLabel(id) {
  const labels = {
    openrouter: 'OpenRouter', anthropic: 'Anthropic', openai: 'OpenAI',
    'openai-codex': 'Codex', 'kimi-coding': 'Kimi', kimi: 'Kimi',
    deepseek: 'DeepSeek', google: 'Google', gemini: 'Gemini', xai: 'xAI',
    grok: 'xAI', lmstudio: 'LM Studio', ollama: 'Ollama', nous: 'Nous',
    xiaomi: 'MiMo', huggingface: 'HF', bedrock: 'Bedrock', azure: 'Azure',
    custom: 'Custom',
  };
  return labels[id] || id || 'Provider';
}

function inferProvider(modelId) {
  if (!modelId) return _currentProvider || _globalProvider || '';
  const s = String(modelId);
  if (s.includes('/')) return _currentProvider || _globalProvider || s.split('/')[0] || '';
  return _currentProvider || _globalProvider || '';
}

async function loadProviderModels(provider) {
  const pid = provider || _currentProvider || _globalProvider || '';
  const cacheKey = pid || '__default__';
  const now = Date.now();
  const cached = _modelCacheByProvider[cacheKey];
  if (cached && (now - cached.ts) < CACHE_TTL_MS) {
    _models = cached.models || [];
    _currentProvider = cached.provider || pid;
    render();
    return;
  }
  _models = [];
  render();
  const data = await fetchAvailableModels(pid || undefined);
  _models = data?.models || [];
  _currentProvider = data?.provider || pid || _currentProvider;
  if (data?.providers) _providers = data.providers;
  _modelCacheByProvider[cacheKey] = {
    models: _models,
    provider: _currentProvider,
    ts: now,
  };
  render();
}

function render() {
  if (!_btn || !_dd) return;
  const label = _btn.querySelector('.smp-trigger-label');
  if (label) {
    label.textContent = _selectedModel ? shortModelLabel(_selectedModel) : 'Global model';
  }
  _btn.classList.toggle('active', !!_selectedModel);

  const globalDesc = _globalModel ? `Global: ${escapeHtml(shortModelLabel(_globalModel))}` : 'Use global config';
  let html = `
    <div class="session-model-option${!_selectedModel ? ' selected' : ''}" data-model="" data-provider="">
      <span class="session-model-name">Global default</span>
      <span class="session-model-id">${globalDesc}</span>
    </div>`;

  const authed = (_providers || []).filter(p => p && p.authenticated);
  if (authed.length) {
    html += '<div class="session-model-group">Provider</div>';
    html += '<div class="session-model-providers">';
    for (const p of authed) {
      const pid = p.id || p;
      const active = pid === _currentProvider;
      html += `<button class="session-model-provider${active ? ' selected' : ''}" data-provider="${escapeHtml(pid)}">${escapeHtml(providerLabel(pid))}</button>`;
    }
    html += '</div>';
  }

  if (_currentProvider) {
    html += `<div class="session-model-group">${escapeHtml(providerLabel(_currentProvider))}</div>`;
  } else if (_models.length) {
    html += '<div class="session-model-group">Models</div>';
  }

  if (!_models.length) {
    html += '<div class="session-model-loading">Loading models...</div>';
  } else {
    for (const m of _models) {
      const id = m.id || m;
      const provider = inferProvider(id);
      const selected = id === _selectedModel;
      html += `<div class="session-model-option${selected ? ' selected' : ''}" data-model="${escapeHtml(id)}" data-provider="${escapeHtml(provider)}">
        <span class="session-model-name">${escapeHtml(shortModelLabel(id))}</span>
        <span class="session-model-id">${escapeHtml(id)}</span>
      </div>`;
    }
  }
  _dd.innerHTML = html;

  _dd.querySelectorAll('.session-model-provider').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const provider = btn.dataset.provider || '';
      if (!provider || provider === _currentProvider) return;
      _currentProvider = provider;
      await loadProviderModels(provider);
    });
  });

  _dd.querySelectorAll('.session-model-option').forEach(opt => {
    opt.addEventListener('click', (e) => {
      e.stopPropagation();
      _selectedModel = opt.dataset.model || '';
      _selectedProvider = opt.dataset.provider || '';
      render();
      closeSessionModelPicker();
    });
  });
}

async function loadModels() {
  try {
    const [current, available] = await Promise.all([fetchCurrentModel(), fetchAvailableModels()]);
    _globalModel = current?.model || '';
    _globalProvider = current?.provider || '';
    _currentProvider = available?.provider || _globalProvider || '';
    _providers = available?.providers || [];
    _models = available?.models || [];
    _modelCacheByProvider[_currentProvider || '__default__'] = {
      models: _models,
      provider: _currentProvider,
      ts: Date.now(),
    };
  } catch (e) {
    console.error('[SessionModelPicker] Failed to load models:', e);
    _models = [];
  }
  render();
}

export async function initSessionModelPicker() {
  _btn = document.getElementById('landing-session-model-picker-trigger');
  _dd = document.getElementById('landing-session-model-picker-dropdown');
  if (!_btn || !_dd || _initialized) return;
  _initialized = true;

  _btn.addEventListener('click', async (e) => {
    e.stopPropagation();
    if (_dd.classList.contains('open')) {
      closeSessionModelPicker();
      return;
    }
    openSessionModelPicker();
    if (!_models.length) await loadModels();
  });

  document.addEventListener('click', (e) => {
    if (_dd.classList.contains('open') && !_dd.contains(e.target) && !_btn.contains(e.target)) {
      closeSessionModelPicker();
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeSessionModelPicker();
  });

  await loadModels();
}

export function openSessionModelPicker() {
  if (!_btn || !_dd) return;
  _dd.classList.add('open');
  _btn.classList.add('open');
}

export function closeSessionModelPicker() {
  if (!_btn || !_dd) return;
  _dd.classList.remove('open');
  _btn.classList.remove('open');
}

export function resetSessionModelSelection() {
  _selectedModel = '';
  _selectedProvider = '';
  render();
}

export function getCurrentSessionModelSelection() {
  if (!_selectedModel) return null;
  return {
    model: _selectedModel,
    provider: _selectedProvider || inferProvider(_selectedModel),
  };
}
