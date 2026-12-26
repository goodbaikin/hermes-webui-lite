import { state } from 'store';
import { settings } from 'settings';

let petEl = null;

function setPetState(petState) {
  if (!petEl) return;
  const labels = {
    idle: 'Hermes pet: idle',
    working: 'Hermes pet: working',
    ready: 'Hermes pet: response ready',
  };
  petEl.dataset.state = petState;
  petEl.setAttribute('aria-label', labels[petState]);
  petEl.querySelector('.pet-bubble').textContent = petState === 'working' ? 'working…' : 'ready!';
}

function syncVisibility() {
  if (petEl) petEl.hidden = !settings.petEnabled;
}

export function initPet() {
  petEl = document.createElement('div');
  petEl.id = 'hermes-pet';
  petEl.dataset.state = 'idle';
  petEl.setAttribute('role', 'status');
  petEl.setAttribute('aria-live', 'polite');
  petEl.setAttribute('aria-label', 'Hermes pet: idle');
  petEl.innerHTML = `
    <span class="pet-bubble" aria-hidden="true">ready!</span>
    <svg class="pet-sprite" viewBox="0 0 32 32" aria-hidden="true" shape-rendering="crispEdges">
      <rect class="pet-shadow" x="5" y="28" width="23" height="2"/>
      <g class="pet-tail"><path d="M23 20h5v-3h3v7h-3v3h-6z"/></g>
      <path class="pet-body" d="M8 15h16v12H8z"/>
      <path class="pet-ear" d="M8 7h5v5H8zM19 7h5v5h-5z"/>
      <path class="pet-ear-tip" d="M8 7h2v2H8zM22 7h2v2h-2z"/>
      <path class="pet-head" d="M6 11h20v13H6z"/>
      <path class="pet-face" d="M10 15h3v3h-3zM19 15h3v3h-3zM14 19h4v2h-4z"/>
      <path class="pet-paw" d="M9 25h5v3H9zM19 25h5v3h-5z"/>
    </svg>`;
  document.getElementById('main').appendChild(petEl);
  syncVisibility();
  if (state.streamingSessions.has(state.activeSessionId)) setPetState('working');

  state.subscribe((oldState, newState, action) => {
    if (newState.streamingSessions.has(newState.activeSessionId)) {
      setPetState('working');
    } else if (action.type === 'STREAMING_END' && action.payload?.sessionId === newState.activeSessionId) {
      setPetState('ready');
    } else if (action.type === 'SET_ACTIVE_SESSION') {
      setPetState('idle');
    }
  });
  document.addEventListener('pet-setting-changed', syncVisibility);
}
