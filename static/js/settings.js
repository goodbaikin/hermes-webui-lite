// ============================================================================
// SETTINGS — 設定管理（モデル・テーマ・通知・PWA）
// ============================================================================
import { api } from 'api';
import { state } from 'store';
import { fetchAvailableModels, setModel } from 'model-picker';
import { escapeHtml } from 'utils';

const LS_PREFIX = 'hermes_settings_';

// Default settings
const DEFAULTS = {
  notifyOnComplete: true,
  notifyOnError: true,
  notifySound: false,
  petEnabled: true,
  expandReasoning: false,
  expandEdits: false,
  theme: 'graphite',
  pattern: 'none',
};

function _load(key) {
  try {
    const v = localStorage.getItem(LS_PREFIX + key);
    if (v === null) return DEFAULTS[key];
    if (v === 'true') return true;
    if (v === 'false') return false;
    return v;
  } catch (e) {
    return DEFAULTS[key];
  }
}

function _save(key, val) {
  try {
    localStorage.setItem(LS_PREFIX + key, String(val));
  } catch (e) {}
}

export const settings = {
  get notifyOnComplete() { return _load('notifyOnComplete'); },
  set notifyOnComplete(v) { _save('notifyOnComplete', v); },
  get notifyOnError() { return _load('notifyOnError'); },
  set notifyOnError(v) { _save('notifyOnError', v); },
  get notifySound() { return _load('notifySound'); },
  set notifySound(v) { _save('notifySound', v); },
  get petEnabled() { return _load('petEnabled'); },
  set petEnabled(v) { _save('petEnabled', v); },
  get expandReasoning() { return _load('expandReasoning'); },
  set expandReasoning(v) { _save('expandReasoning', v); },
  get expandEdits() { return _load('expandEdits'); },
  set expandEdits(v) { _save('expandEdits', v); },
  get theme() {
    const theme = _load('theme');
    return ['graphite', 'light', 'matrix', 'neon', 'amber'].includes(theme) ? theme : DEFAULTS.theme;
  },
  set theme(v) { _save('theme', v); },
  get pattern() {
    const pattern = _load('pattern');
    return ['none', 'grid', 'dots', 'scanlines'].includes(pattern) ? pattern : DEFAULTS.pattern;
  },
  set pattern(v) { _save('pattern', v); },
};

// ============================================================================
// NOTIFICATION
// ============================================================================
let _notifyPerm = 'default';

export async function initNotification() {
  if (!('Notification' in window)) return;
  _notifyPerm = Notification.permission;
  if (_notifyPerm === 'default') {
    // Don't request immediately — let user toggle in settings
  }
}

export async function requestNotificationPermission() {
  if (!('Notification' in window)) return 'denied';
  _notifyPerm = await Notification.requestPermission();
  return _notifyPerm;
}

export function notify(title, body, tag) {
  if (!('Notification' in window)) return;
  if (Notification.permission !== 'granted') return;
  if (!document.hidden && tag === 'stream-complete') return; // Focused: skip completion notif
  new Notification(title, {
    body: body.substring(0, 120),
    tag: tag || 'hermes',
    icon: '/static/favicon.ico',
    renotify: true,
    requireInteraction: tag === 'stream-error',
  });
  if (settings.notifySound && tag === 'stream-complete') {
    playNotifySound();
  }
}

let _audioCtx = null;
export function playNotifySound() {
  try {
    if (!_audioCtx) _audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    const osc = _audioCtx.createOscillator();
    const gain = _audioCtx.createGain();
    osc.connect(gain);
    gain.connect(_audioCtx.destination);
    osc.frequency.value = 880;
    gain.gain.setValueAtTime(0.1, _audioCtx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, _audioCtx.currentTime + 0.3);
    osc.start(_audioCtx.currentTime);
    osc.stop(_audioCtx.currentTime + 0.3);
  } catch (e) {}
}

// Stream completion notification
export function notifyStreamComplete(sessionId, title, preview) {
  if (!settings.notifyOnComplete) return;
  const t = title || 'Hermes';
  const b = preview || 'Response complete';
  notify(t, b, 'stream-complete');
}

export function notifyStreamError(sessionId, err) {
  if (!settings.notifyOnError) return;
  notify('Hermes Error', err || 'An error occurred', 'stream-error');
}

// ============================================================================
// SETTINGS MODAL UI
// ============================================================================
let _modal = null;
let _modelsCache = null;
let _currentModelCache = null;
let _providersCache = null;
let _currentProviderCache = null;
let _runtimeDefaults = {};
let _runtimeSaving = false;
let _modelCacheByProvider = {}; // { providerId: { models: [], ts: number } }
const SETTINGS_CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 1 day

export async function openSettingsModal() {
  _modal = document.getElementById('settings-modal');
  if (!_modal) return;

  // Always fetch fresh data when opening settings
  const [cfg, avail] = await Promise.all([api('GET', '/config'), fetchAvailableModels()]);
  _runtimeDefaults = cfg;
  _currentModelCache = cfg.model || '';
  _currentProviderCache = cfg.provider || avail?.provider || '';
  _modelsCache = avail?.models || [];
  _providersCache = avail?.providers || [];
  // Populate cache for current provider
  if (_currentProviderCache && _modelsCache.length) {
    _modelCacheByProvider[_currentProviderCache] = { models: _modelsCache, ts: Date.now() };
  }

  _renderSettingsContent();
  _modal.style.display = 'flex';
  document.body.style.overflow = 'hidden';
}

export function closeSettingsModal() {
  if (_modal) {
    _modal.style.display = 'none';
    document.body.style.overflow = '';
  }
}

function _renderSettingsContent() {
  const content = document.getElementById('settings-modal-content');
  if (!content) return;

  const notifyPerm = ('Notification' in window) ? Notification.permission : 'unsupported';
  const notifyPermText = {
    granted: 'Granted',
    denied: 'Denied',
    default: 'Not requested',
    unsupported: 'Not supported',
  }[notifyPerm] || notifyPerm;

  content.innerHTML = `
    <div class="settings-section">
      <h3 class="settings-section-title">Model</h3>
      <div id="settings-provider-bar">${_buildProviderBarHtml()}</div>
      <div id="settings-model-list">${_buildModelOptionsHtml()}</div>
    </div>

    <div class="settings-section" id="settings-runtime-defaults">
      <h3 class="settings-section-title">Model defaults</h3>
      <p class="settings-desc">Saved in the server's default profile, shared across devices. Used unless a model or conversation overrides them. Applied on the next turn, not during a running response.</p>
      <div id="settings-runtime-controls"></div>
      <div class="settings-desc" id="settings-runtime-status" role="status" aria-live="polite"></div>
    </div>

    <div class="settings-section">
      <h3 class="settings-section-title">Color</h3>
      <div class="settings-theme-grid">
        ${_buildThemeOptionsHtml()}
      </div>
    </div>

    <div class="settings-section">
      <h3 class="settings-section-title">Background</h3>
      <div class="settings-theme-grid">
        ${_buildPatternOptionsHtml()}
      </div>
    </div>

    <div class="settings-section">
      <h3 class="settings-section-title">Pet</h3>
      <div class="settings-row">
        <label class="settings-label" for="setting-pet-enabled">
          <span>Hermes companion</span>
          <span class="settings-desc">Show an animated agent status pet</span>
        </label>
        <label class="settings-toggle">
          <input type="checkbox" id="setting-pet-enabled" ${settings.petEnabled ? 'checked' : ''}>
          <span class="settings-toggle-slider"></span>
        </label>
      </div>
    </div>

    <div class="settings-section">
      <h3 class="settings-section-title">Streaming details</h3>
      ${[['expandReasoning', 'Reasoning', 'Automatically expand reasoning supplied by the model'],
         ['expandEdits', 'Patch / write', 'Automatically expand edit contents while they are generated']].map(([key, label, desc]) => `
        <div class="settings-row">
          <label class="settings-label" for="setting-${key}"><span>${label}</span><span class="settings-desc">${desc}</span></label>
          <label class="settings-toggle"><input type="checkbox" id="setting-${key}" ${settings[key] ? 'checked' : ''}><span class="settings-toggle-slider"></span></label>
        </div>`).join('')}
    </div>

    <div class="settings-section">
      <h3 class="settings-section-title">Notifications</h3>
      <div class="settings-row">
        <label class="settings-label">
          <span>On response complete</span>
          <span class="settings-desc">Notify when streaming finishes</span>
        </label>
        <label class="settings-toggle">
          <input type="checkbox" id="setting-notify-complete" ${settings.notifyOnComplete ? 'checked' : ''}>
          <span class="settings-toggle-slider"></span>
        </label>
      </div>
      <div class="settings-row">
        <label class="settings-label">
          <span>On error</span>
          <span class="settings-desc">Notify when an error occurs</span>
        </label>
        <label class="settings-toggle">
          <input type="checkbox" id="setting-notify-error" ${settings.notifyOnError ? 'checked' : ''}>
          <span class="settings-toggle-slider"></span>
        </label>
      </div>
      <div class="settings-row">
        <label class="settings-label">
          <span>Sound</span>
          <span class="settings-desc">Play sound with notification</span>
        </label>
        <label class="settings-toggle">
          <input type="checkbox" id="setting-notify-sound" ${settings.notifySound ? 'checked' : ''}>
          <span class="settings-toggle-slider"></span>
        </label>
      </div>
      <div class="settings-row">
        <label class="settings-label">
          <span>Browser permission</span>
          <span class="settings-desc">${notifyPermText}</span>
        </label>
        <button class="settings-btn-small" id="settings-request-notify"
          ${notifyPerm === 'granted' || notifyPerm === 'unsupported' ? 'disabled' : ''}>
          ${notifyPerm === 'granted' ? 'Granted' : 'Request'}
        </button>
      </div>
    </div>

    <div class="settings-section">
      <h3 class="settings-section-title">About</h3>
      <div class="settings-about">
        <span>Hermes Chat</span>
        <span class="settings-about-version">v1.0</span>
      </div>
    </div>
  `;

  _renderRuntimeDefaults();
  _wireSettingsEvents();
}

function _renderRuntimeDefaults() {
  const controls = document.getElementById('settings-runtime-controls');
  if (!controls) return;
  const metadata = (_modelsCache || []).find(model => model.id === _runtimeDefaults.model);
  const efforts = metadata?.reasoning_efforts;
  const fast = metadata?.supports_fast_mode === true;
  const fields = [
    ['reasoning_effort', 'Default reasoning', 'System default leaves reasoning to Hermes and the model.',
      [['', 'System default'], ['none', 'Off'], ['minimal', 'Minimal'], ['low', 'Low'], ['medium', 'Medium'], ['high', 'High'], ['xhigh', 'XHigh'], ['max', 'Max']]],
    ['service_tier', 'Default speed', fast ? 'Fast uses more quota and may cost more. Reasoning stays unchanged.' : 'Fast is unavailable for the current model / provider route.',
      [['', 'Normal'], ['priority', 'Fast']]],
  ];
  const supported = Object.hasOwn(_runtimeDefaults, 'reasoning_effort');
  controls.innerHTML = fields.map(([key, label, description, choices]) => {
    const current = _runtimeDefaults[key] || '';
    if (!choices.some(([value]) => value === current)) choices.push([current, current]);
    return `<div class="settings-row">
      <label class="settings-label" for="setting-${key}"><span>${label}</span><span class="settings-desc">${description}</span></label>
      <select class="settings-runtime-select" id="setting-${key}" data-runtime-key="${key}"${!supported || _runtimeSaving ? ' disabled' : ''}>
        ${choices.map(([value, text]) => {
          const unavailable = key === 'service_tier' ? value === 'priority' && !fast : value && Array.isArray(efforts) && !efforts.includes(value);
          return `<option value="${escapeHtml(value)}"${value === current ? ' selected' : ''}${unavailable && value !== current ? ' disabled' : ''}>${escapeHtml(text)}</option>`;
        }).join('')}
      </select></div>`;
  }).join('');
  if (!supported) document.getElementById('settings-runtime-status').textContent = 'Update the API Server to edit model defaults.';
  controls.querySelectorAll('[data-runtime-key]').forEach(select => {
    select.addEventListener('change', async () => {
      if (_runtimeSaving) return;
      const key = select.dataset.runtimeKey;
      const value = select.value;
      const status = document.getElementById('settings-runtime-status');
      _runtimeSaving = true;
      _renderRuntimeDefaults();
      status.textContent = 'Saving…';
      try {
        const saved = await api('PATCH', '/config', { [key]: value });
        if (!saved?.ok || !Object.hasOwn(saved, key)) throw new Error('Server did not save the setting');
        _runtimeDefaults = { ..._runtimeDefaults, ...saved };
        status.textContent = 'Saved. Conversation overrides are unchanged.';
      } catch (error) {
        status.textContent = 'Could not save model defaults: ' + error.message;
      } finally {
        _runtimeSaving = false;
        _renderRuntimeDefaults();
      }
    });
  });
}

async function _refreshRuntimeDefaults() {
  _runtimeDefaults = await api('GET', '/config');
  _renderRuntimeDefaults();
}

function _buildProviderBarHtml() {
  // Only show authenticated (configured) providers
  const authed = (_providersCache || []).filter(p => p.authenticated);
  if (!authed.length) return '<div class="settings-no-providers">No providers configured. Run <code>hermes config set provider ...</code> in terminal.</div>';
  const providerNames = {
    openrouter: 'OpenRouter', anthropic: 'Anthropic', openai: 'OpenAI',
    'openai-codex': 'Codex', 'kimi-coding': 'Kimi', kimi: 'Kimi',
    deepseek: 'DeepSeek', google: 'Google', gemini: 'Gemini',
    xai: 'xAI', grok: 'xAI', lmstudio: 'LM Studio', ollama: 'Ollama',
    nous: 'Nous', xiaomi: 'MiMo', huggingface: 'HF', bedrock: 'Bedrock',
    azure: 'Azure', custom: 'Custom',
  };
  // Sort: selected first, then by name
  const sorted = [...authed].sort((a, b) => {
    const aid = a.id || a;
    const bid = b.id || b;
    const aSel = aid === _currentProviderCache;
    const bSel = bid === _currentProviderCache;
    if (aSel && !bSel) return -1;
    if (!aSel && bSel) return 1;
    return (providerNames[aid] || aid).localeCompare(providerNames[bid] || bid);
  });
  let html = '';
  for (const p of sorted) {
    const pid = p.id || p;
    const label = providerNames[pid] || pid;
    const isSel = pid === _currentProviderCache;
    html += `<button class="settings-provider-btn${isSel ? ' selected' : ''}" data-provider="${pid}">${label}</button>`;
  }
  return html;
}

function _buildModelOptionsHtml() {
  if (!_modelsCache || !_modelsCache.length) {
    return '<div class="settings-model-loading">Loading models...</div>';
  }
  const groups = {};
  for (const m of _modelsCache) {
    const id = m.id || m;
    const p = id.includes('/') ? (id.split('/')[0] || 'default') : 'default';
    if (!groups[p]) groups[p] = [];
    groups[p].push(m);
  }

  function shortLabel(model) {
    return (model.id || model)
      .split('/').pop()
      .replace(/^claude[-_]/, '')
      .replace(/^anthropic[-_]/, '')
      .replace(/[-_]/g, ' ')
      .replace(/\b(\d+)\s+(\d+)\b/g, '$1.$2')
      .trim();
  }

  const providerNames = {
    openrouter: 'OpenRouter', anthropic: 'Anthropic', openai: 'OpenAI',
    'openai-codex': 'Codex', 'kimi-coding': 'Kimi', kimi: 'Kimi',
    deepseek: 'DeepSeek', google: 'Google', gemini: 'Gemini',
    xai: 'xAI', grok: 'xAI', lmstudio: 'LM Studio', ollama: 'Ollama',
    nous: 'Nous', xiaomi: 'MiMo', huggingface: 'HF', bedrock: 'Bedrock', azure: 'Azure',
  };

  let html = '';
  for (const p of Object.keys(groups).sort()) {
    html += `<div class="settings-model-group">${providerNames[p] || p}</div>`;
    for (const m of groups[p]) {
      const id = m.id || m;
      const isSel = id === _currentModelCache;
      html += `<div class="settings-model-option${isSel ? ' selected' : ''}" data-value="${id}">
        <span class="settings-model-name">${shortLabel(m)}</span>
        <span class="settings-model-id">${id}</span>
      </div>`;
    }
  }
  return html;
}

function _buildThemeOptionsHtml() {
  const themes = [
    { key: 'graphite', label: 'Graphite' },
    { key: 'light', label: 'Light' },
    { key: 'matrix', label: 'Matrix' },
    { key: 'neon', label: 'Neon' },
    { key: 'amber', label: 'Amber' },
  ];
  const current = settings.theme;
  return themes.map(t => `
    <div class="settings-theme-option settings-color-option${t.key === current ? ' selected' : ''}" data-theme="${t.key}">
      <div class="settings-theme-preview theme-preview-${t.key}"></div>
      <span class="settings-theme-label">${t.label}</span>
    </div>
  `).join('');
}

function _buildPatternOptionsHtml() {
  const patterns = [
    { key: 'none', label: 'None' },
    { key: 'grid', label: 'Grid' },
    { key: 'dots', label: 'Dots' },
    { key: 'scanlines', label: 'Scanlines' },
  ];
  const current = settings.pattern;
  return patterns.map(p => `
    <div class="settings-theme-option settings-pattern-option${p.key === current ? ' selected' : ''}" data-pattern="${p.key}">
      <div class="settings-theme-preview pattern-preview-${p.key}"></div>
      <span class="settings-theme-label">${p.label}</span>
    </div>
  `).join('');
}

function _wireSettingsEvents() {
  // Provider selection — switch provider and reload models
  const providerBar = document.getElementById('settings-provider-bar');
  if (providerBar) {
    providerBar.addEventListener('click', async (e) => {
      const btn = e.target.closest('.settings-provider-btn');
      if (!btn || _runtimeSaving) return;
      const newProvider = btn.dataset.provider;
      if (newProvider === _currentProviderCache) return;

      providerBar.querySelectorAll('.settings-provider-btn').forEach(b => b.classList.remove('selected'));
      btn.classList.add('selected');
      _currentProviderCache = newProvider;

      // Show loading state
      const modelList = document.getElementById('settings-model-list');
      if (modelList) {
        modelList.innerHTML = '<div class="settings-model-loading">Loading models...</div>';
      }

      // Use cached models if available and not stale, otherwise fetch
      const now = Date.now();
      const cached = _modelCacheByProvider[newProvider];
      let data = null;
      if (cached && (now - cached.ts) < SETTINGS_CACHE_TTL_MS) {
        data = { models: cached.models };
      } else {
        const fetched = await api('GET', '/available-models?provider=' + encodeURIComponent(newProvider)).catch(err => {
          console.error('[Settings] Failed to fetch models for provider:', err);
          return null;
        });
        if (fetched && fetched.models) {
          _modelCacheByProvider[newProvider] = { models: fetched.models, ts: now };
          data = { models: fetched.models };
        }
      }

      // Also update server config
      const ok = await setModel(null, newProvider);

      if (data && data.models) {
        _modelsCache = data.models;
      }
      if (ok) await _refreshRuntimeDefaults();

      // Rebuild model list
      if (modelList) {
        modelList.innerHTML = _buildModelOptionsHtml();
      }
    });
  }

  // Model selection
  const modelList = document.getElementById('settings-model-list');
  if (modelList) {
    modelList.addEventListener('click', async (e) => {
      const opt = e.target.closest('.settings-model-option');
      if (!opt || _runtimeSaving) return;
      const modelId = opt.dataset.value;
      if (!modelId || modelId === _currentModelCache) return;

      modelList.querySelectorAll('.settings-model-option').forEach(o => o.classList.remove('selected'));
      opt.classList.add('selected');

      const ok = await setModel(modelId, _currentProviderCache);
      if (ok) {
        _currentModelCache = modelId;
        await _refreshRuntimeDefaults();
        // Update header model picker label
        // Update header model picker label inline
        const headerLabel = document.querySelector('#model-picker-trigger .mp-trigger-label');
        if (headerLabel) {
          headerLabel.textContent = modelId.split('/').pop()
            .replace(/^claude[-_]/, '').replace(/^anthropic[-_]/, '')
            .replace(/[-_]/g, ' ').replace(/(\d+)\s+(\d+)/g, '.').trim();
        }
      }
    });
  }

  // Color selection
  document.querySelectorAll('.settings-color-option').forEach(el => {
    el.addEventListener('click', () => {
      const theme = el.dataset.theme;
      settings.theme = theme;
      _applyTheme(theme);
      document.querySelectorAll('.settings-color-option').forEach(o => o.classList.remove('selected'));
      el.classList.add('selected');
      // Update header theme picker dropdown too
      document.querySelectorAll('#theme-picker-dropdown .theme-option, #landing-theme-picker-dropdown .theme-option')
        .forEach(o => o.classList.toggle('active', o.dataset.theme === theme));
    });
  });

  // Background pattern selection
  document.querySelectorAll('.settings-pattern-option').forEach(el => {
    el.addEventListener('click', () => {
      const pattern = el.dataset.pattern;
      settings.pattern = pattern;
      _applyPattern(pattern);
      document.querySelectorAll('.settings-pattern-option').forEach(o => o.classList.remove('selected'));
      el.classList.add('selected');
    });
  });

  for (const key of ['expandReasoning', 'expandEdits']) {
    document.getElementById('setting-' + key).addEventListener('change', event => {
      settings[key] = event.target.checked;
      const selector = key === 'expandReasoning' ? '.reasoning-details' : '.edit-details';
      document.querySelectorAll(selector).forEach(details => { details.open = settings[key]; });
    });
  }

  // Notification toggles
  const notifyComplete = document.getElementById('setting-notify-complete');
  if (notifyComplete) {
    notifyComplete.addEventListener('change', () => { settings.notifyOnComplete = notifyComplete.checked; });
  }
  const notifyError = document.getElementById('setting-notify-error');
  if (notifyError) {
    notifyError.addEventListener('change', () => { settings.notifyOnError = notifyError.checked; });
  }
  const notifySound = document.getElementById('setting-notify-sound');
  if (notifySound) {
    notifySound.addEventListener('change', () => { settings.notifySound = notifySound.checked; });
  }

  const petEnabled = document.getElementById('setting-pet-enabled');
  if (petEnabled) {
    petEnabled.addEventListener('change', () => {
      settings.petEnabled = petEnabled.checked;
      document.dispatchEvent(new CustomEvent('pet-setting-changed'));
    });
  }

  // Request notification permission
  const reqBtn = document.getElementById('settings-request-notify');
  if (reqBtn) {
    reqBtn.addEventListener('click', async () => {
      const perm = await requestNotificationPermission();
      reqBtn.textContent = perm === 'granted' ? 'Granted' : perm === 'denied' ? 'Denied' : 'Request';
      reqBtn.disabled = perm === 'granted' || perm === 'denied';
      const desc = reqBtn.closest('.settings-row').querySelector('.settings-desc');
      if (desc) desc.textContent = perm === 'granted' ? 'Granted' : perm === 'denied' ? 'Denied' : 'Not requested';
    });
  }
}

function _applyTheme(theme) {
  const body = document.body;
  body.classList.remove('theme-graphite', 'theme-light', 'theme-matrix', 'theme-neon', 'theme-amber');
  body.classList.add('theme-' + theme);
}

function _applyPattern(pattern) {
  const body = document.body;
  body.classList.remove('pattern-none', 'pattern-grid', 'pattern-dots', 'pattern-scanlines');
  body.classList.add('pattern-' + pattern);
}

// ============================================================================
// PWA — Service Worker registration
// ============================================================================
export async function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  try {
    const reg = await navigator.serviceWorker.register('/static/sw.js');
    console.log('[PWA] SW registered:', reg.scope);
  } catch (e) {
    console.log('[PWA] SW registration failed:', e);
  }
}
