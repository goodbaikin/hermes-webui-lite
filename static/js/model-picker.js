// ============================================================================
// MODEL PICKER — TUI /model command equivalent for WebUI
// ============================================================================
import { api } from 'api';
import { state } from 'store';

let _modelsCache = null;
let _providersCache = null;
let _currentProvider = null;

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
export async function fetchAvailableModels() {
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

async function _fetchAvailableModelsHttp() {
  try {
    const data = await api('GET', '/available-models');
    if (data && data.models) {
      _modelsCache = data.models;
      _providersCache = data.providers || [];
      _currentProvider = data.provider || '';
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

// Update config with new model
export async function setModel(modelId) {
  try {
    const data = await api('PATCH', '/config', { model: modelId });
    if (data && data.ok) {
      // Update local state
      state.dispatch({ type: 'SET_MODEL', payload: modelId });
      return true;
    }
  } catch (e) {
    console.error('[ModelPicker] Failed to set model:', e);
  }
  return false;
}

// Build dropdown options HTML
function buildDropdownOptions(models, currentModel) {
  const groups = groupByProvider(models);
  let html = '';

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
  const trigger = document.getElementById('model-picker-trigger');
  const dropdown = document.getElementById('model-picker-dropdown');
  if (!trigger || !dropdown) return;

  // Fetch current model and available models in parallel
  const [config, available] = await Promise.all([
    fetchCurrentModel(),
    fetchAvailableModels(),
  ]);

  const currentModel = config.model || '';
  const models = available?.models || [];

  // Set trigger label
  const triggerLabel = trigger.querySelector('.mp-trigger-label');
  if (triggerLabel) {
    triggerLabel.textContent = shortModelLabel(currentModel) || 'Select model';
  }

  // Build dropdown content
  if (models.length) {
    dropdown.innerHTML = buildDropdownOptions(models, currentModel);
  } else {
    dropdown.innerHTML = '<div class="mp-option disabled">No models available</div>';
  }

  // Toggle dropdown on trigger click
  trigger.addEventListener('click', function(e) {
    e.stopPropagation();
    const isOpen = dropdown.classList.contains('open');
    if (isOpen) {
      closeDropdown();
    } else {
      openDropdown();
    }
  });

  // Option selection
  dropdown.addEventListener('click', async function(e) {
    const option = e.target.closest('.mp-option');
    if (!option || option.classList.contains('disabled')) return;

    const modelId = option.dataset.value;
    if (!modelId) return;

    // Visual feedback
    dropdown.querySelectorAll('.mp-option').forEach(o => o.classList.remove('selected'));
    option.classList.add('selected');

    // Update trigger label
    if (triggerLabel) {
      triggerLabel.textContent = shortModelLabel(modelId);
    }

    closeDropdown();

    // Update server config
    const ok = await setModel(modelId);
    if (!ok) {
      // Revert on failure
      if (triggerLabel) {
        triggerLabel.textContent = shortModelLabel(currentModel) || 'Select model';
      }
    }
  });

  // Close on outside click
  document.addEventListener('click', function(e) {
    if (!trigger.contains(e.target) && !dropdown.contains(e.target)) {
      closeDropdown();
    }
  });

  // Close on Escape
  document.addEventListener('keydown', function(e) {
    if (e.key === 'Escape') closeDropdown();
  });

  function openDropdown() {
    dropdown.classList.add('open');
    trigger.classList.add('open');
    // Scroll selected into view
    const selected = dropdown.querySelector('.mp-option.selected');
    if (selected) {
      selected.scrollIntoView({ block: 'nearest' });
    }
  }

  function closeDropdown() {
    dropdown.classList.remove('open');
    trigger.classList.remove('open');
  }
}

// Refresh models (e.g. after provider switch)
export async function refreshModelPicker() {
  const dropdown = document.getElementById('model-picker-dropdown');
  const trigger = document.getElementById('model-picker-trigger');
  if (!dropdown || !trigger) return;

  const config = await fetchCurrentModel();
  const available = await fetchAvailableModels();
  const currentModel = config.model || '';
  const models = available?.models || [];

  const triggerLabel = trigger.querySelector('.mp-trigger-label');
  if (triggerLabel) {
    triggerLabel.textContent = shortModelLabel(currentModel) || 'Select model';
  }

  if (models.length) {
    dropdown.innerHTML = buildDropdownOptions(models, currentModel);
  }
}
