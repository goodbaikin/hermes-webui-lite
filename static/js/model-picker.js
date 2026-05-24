// ============================================================================
// MODEL PICKER — TUI /model command equivalent for WebUI
// ============================================================================
import { api } from 'api';
import { state } from 'store';

let _modelsCache = null;
let _providersCache = null;
let _currentProvider = null;
let _modelCacheByProvider = {}; // { providerId: { models: [], ts: number } }
const CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 1 day

// Short model label for display (same logic as statusbar.js)
function shortModelLabel(model) {
  if (!model) return '';
  return model
    .split('/').pop()
    .replace(/^claude[-_]/, '')
    .replace(/^anthropic[-_]/, '')
    .replace(/[-_]/g, ' ')
    .replace(/\b(\d+)\s+(\d+)\b/g, '$1.$2')
    .trim();
}

// Provider label map for display
function providerLabel(id) {
  const labels = {
    'openrouter': 'OpenRouter',
    'anthropic': 'Anthropic',
    'openai': 'OpenAI',
    'openai-codex': 'Codex',
    'kimi-coding': 'Kimi',
    'kimi': 'Kimi',
    'deepseek': 'DeepSeek',
    'google': 'Google',
    'gemini': 'Gemini',
    'xai': 'xAI',
    'grok': 'xAI',
    'lmstudio': 'LM Studio',
    'ollama': 'Ollama',
    'nous': 'Nous',
    'xiaomi': 'MiMo',
    'huggingface': 'HF',
    'bedrock': 'Bedrock',
    'azure': 'Azure',
  };
  return labels[id] || id;
}

// Group models by provider prefix (e.g. "anthropic/claude-sonnet-4")
function groupByProvider(models) {
  const groups = {};
  for (const m of models) {
    const id = m.id || m;
    const parts = id.split('/');
    const provider = parts.length > 1 ? parts[0] : 'default';
    if (!groups[provider]) groups[provider] = [];
    groups[provider].push(m);
  }
  return groups;
}

// Fetch available models from API
export async function fetchAvailableModels(provider) {
  // Provider-specific lookups must use HTTP because the WebSocket get_models
  // request has no provider parameter.
  if (provider) return _fetchAvailableModelsHttp(provider);

  // Try WebSocket first if connected
  if (typeof streamClient !== 'undefined' && streamClient.ws && streamClient.ws.readyState === WebSocket.OPEN) {
    return new Promise((resolve) => {
      const handler = (e) => {
        document.removeEventListener('ws-models', handler);
        resolve(e.detail);
      };
      document.addEventListener('ws-models', handler, { once: true });
      streamClient.ws.send(JSON.stringify({ type: 'get_models' }));
      // Fallback to HTTP after 500ms
      setTimeout(() => {
        document.removeEventListener('ws-models', handler);
        _fetchAvailableModelsHttp().then(resolve);
      }, 500);
    });
  }
  return _fetchAvailableModelsHttp();
}

async function _fetchAvailableModelsHttp(provider) {
  const pid = provider || '__default__';
  const now = Date.now();
  const cached = _modelCacheByProvider[pid];
  if (cached && (now - cached.ts) < CACHE_TTL_MS) {
    _modelsCache = cached.models;
    if (cached.providers) _providersCache = cached.providers;
    if (cached.provider) _currentProvider = cached.provider;
    return { models: cached.models, providers: cached.providers, provider: cached.provider };
  }
  try {
    const query = provider ? `?provider=${encodeURIComponent(provider)}` : '';
    const data = await api('GET', '/available-models' + query);
    if (data && data.models) {
      _modelsCache = data.models;
      _providersCache = data.providers || [];
      _currentProvider = data.provider || '';
      _modelCacheByProvider[pid] = {
        models: data.models,
        providers: data.providers || [],
        provider: data.provider || '',
        ts: now,
      };
      return data;
    }
  } catch (e) {
    console.error('[ModelPicker] Failed to fetch models:', e);
  }
  return null;
}

// Fetch current config (to know selected model)
export async function fetchCurrentModel() {
  // Try WebSocket first if connected
  if (typeof streamClient !== 'undefined' && streamClient.ws && streamClient.ws.readyState === WebSocket.OPEN) {
    return new Promise((resolve) => {
      const handler = (e) => {
        document.removeEventListener('ws-config', handler);
        const data = e.detail;
        resolve({
          model: data.model || '',
          provider: data.provider || '',
        });
      };
      document.addEventListener('ws-config', handler, { once: true });
      streamClient.ws.send(JSON.stringify({ type: 'get_config' }));
      // Fallback to HTTP after 500ms
      setTimeout(() => {
        document.removeEventListener('ws-config', handler);
        _fetchCurrentModelHttp().then(resolve);
      }, 500);
    });
  }
  return _fetchCurrentModelHttp();
}

async function _fetchCurrentModelHttp() {
  try {
    const data = await api('GET', '/config');
    if (data) {
      return {
        model: data.model || '',
        provider: data.provider || '',
      };
    }
  } catch (e) {
    console.error('[ModelPicker] Failed to fetch config:', e);
  }
  return { model: '', provider: '' };
}

// Update config with new model and/or provider
export async function setModel(modelId, provider) {
  try {
    const body = {};
    if (modelId) body.model = modelId;
    if (provider) body.provider = provider;
    const data = await api('PATCH', '/config', body);
    if (data && data.ok) {
      // Update local state
      if (modelId) state.dispatch({ type: 'SET_MODEL', payload: modelId });
      return true;
    }
  } catch (e) {
    console.error('[ModelPicker] Failed to set model:', e);
  }
  return false;
}

// Build dropdown options HTML with provider selector
function buildDropdownOptions(models, currentModel, providers, currentProvider) {
  let html = '';

  // Only show authenticated (configured) providers
  const authedProviders = (providers || []).filter(p => p.authenticated);
  if (authedProviders.length) {
    html += '<div class="mp-optgroup-label">Configured Providers</div>';
    html += '<div class="mp-provider-selector">';
    for (const p of authedProviders) {
      const pid = p.id || p;
      const label = providerLabel(pid);
      const isSel = pid === currentProvider;
      html += `<button class="mp-provider-btn${isSel ? ' selected' : ''}" data-provider="${escapeHtml(pid)}">${escapeHtml(label)}</button>`;
    }
    html += '</div>';
  }

  const groups = groupByProvider(models);

  // Add "Current" section at top if we have a current model
  if (currentModel) {
    const short = shortModelLabel(currentModel);
    html += `<div class="mp-optgroup-label">Current</div>`;
    html += `<div class="mp-option selected" data-value="${escapeHtml(currentModel)}">
      <span class="mp-option-name">${escapeHtml(short)}</span>
      <span class="mp-option-id">${escapeHtml(currentModel)}</span>
    </div>`;
  }

  // Group by provider
  const providerOrder = Object.keys(groups).sort();
  for (const provider of providerOrder) {
    const providerModels = groups[provider];
    if (!providerModels.length) continue;

    const label = providerLabel(provider);
    html += `<div class="mp-optgroup-label">${escapeHtml(label)}</div>`;

    for (const m of providerModels) {
      const id = m.id || m;
      const short = shortModelLabel(id);
      const isSelected = id === currentModel;
      const desc = m.description ? ` · ${m.description}` : '';
      html += `<div class="mp-option${isSelected ? ' selected' : ''}" data-value="${escapeHtml(id)}">
        <span class="mp-option-name">${escapeHtml(short)}</span>
        <span class="mp-option-meta">${escapeHtml(id)}${escapeHtml(desc)}</span>
      </div>`;
    }
  }

  return html;
}

function escapeHtml(str) {
  if (!str) return '';
  return String(str).replace(/[&<>"']/g, function(m) {
    const map = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;' };
    return map[m];
  });
}

// Initialize the model picker
export async function initModelPicker() {
  // Header model picker removed — model selection is now settings-only.
  // Just warm up the cache silently.
  try {
    await Promise.all([fetchCurrentModel(), fetchAvailableModels()]);
  } catch (e) {
    console.log('[ModelPicker] Silent warmup failed:', e);
  }
}

// Refresh models (e.g. after provider switch)
export async function refreshModelPicker() {
  // Header model picker removed — model selection is now settings-only.
  // Just warm up the cache silently.
  try {
    await Promise.all([fetchCurrentModel(), fetchAvailableModels()]);
  } catch (e) {
    console.log('[ModelPicker] Silent warmup failed:', e);
  }
}
