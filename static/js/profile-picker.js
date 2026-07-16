// Profile Picker
import { escapeHtml } from 'utils';
import { state } from 'store';

let _profiles = [];
let _dd = null;
let _btn = null;

export async function initProfilePicker() {
  _btn = document.getElementById('landing-profile-picker-trigger');
  _dd = document.getElementById('landing-profile-picker-dropdown');
  if (!_btn || !_dd) return;

  _dd.style.display = 'none';
  _dd.style.position = 'absolute';
  _dd.style.bottom = 'calc(100% + 8px)';
  _dd.style.left = '0';
  _dd.style.minWidth = '200px';
  _dd.style.maxWidth = '280px';
  _dd.style.background = '#2D2D2D';
  _dd.style.border = '1px solid #4d4d4f';
  _dd.style.borderRadius = '8px';
  _dd.style.boxShadow = '0 8px 32px rgba(0,0,0,0.4)';
  _dd.style.zIndex = '200';
  _dd.style.padding = '4px 0';
  _dd.style.minHeight = '40px';

  try {
    const data = await api('GET', '/profiles');
    _profiles = data.profiles || [];
  } catch (e) {
    _profiles = [];
  }
  render();

  state.subscribe((oldState, newState) => {
    if (oldState.currentProfile !== newState.currentProfile) {
      render();
    }
  });

  _btn.addEventListener('click', function(e) {
    e.stopPropagation();
    toggle();
  });

  document.addEventListener('click', function(e) {
    if (_dd.style.display === 'block' && !_dd.contains(e.target) && !_btn.contains(e.target)) {
      close();
    }
  });

  document.addEventListener('keydown', function(e) {
    if (e.key === 'Escape' && _dd.style.display === 'block') close();
  });
}

function render() {
  // API already includes 'default' — don't duplicate it
  const items = _profiles;
  _dd.innerHTML = items.map(p => {
    const sel = (state.currentProfile || '') === (p.id || p.name || '');
    return '<div class="profile-option' + (sel ? ' selected' : '') + '" data-pid="' + escapeHtml(p.id || p.name || '') + '">' +
      '<span class="profile-option-name">' + escapeHtml(p.name || p.id || 'unnamed') + '</span>' +
      (p.model ? '<span class="profile-option-model">' + escapeHtml(p.model) + '</span>' : '') +
    '</div>';
  }).join('');

  _dd.querySelectorAll('div[data-pid]').forEach(opt => {
    opt.addEventListener('click', function(e) {
      e.stopPropagation();
      const selectedProfile = this.dataset.pid || 'default';
      state.dispatch({ type: 'SET_PROFILE', payload: selectedProfile });
      close();
    });
  });
  updateLabel();
}

function updateLabel() {
  const cur = state.currentProfile;
  const label = _btn.querySelector('.pp-trigger-label');
  if (!cur) {
    label.textContent = 'default';
    _btn.classList.remove('active');
  } else {
    const p = _profiles.find(x => (x.id || x.name) === cur);
    label.textContent = p ? (p.name || cur) : cur;
    _btn.classList.add('active');
  }
}

function toggle() {
  if (_dd.style.display === 'block') close(); else open();
}

function open() {
  _dd.style.display = 'block';
  _dd.style.height = 'auto';
  _dd.style.overflow = 'visible';
  _btn.classList.add('open');
}

function close() {
  _dd.style.display = 'none';
  _btn.classList.remove('open');
}

export function getCurrentProfile() {
  return state.currentProfile || 'default';
}
