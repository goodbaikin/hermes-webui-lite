// ============================================================================
// VIEWS — Landing / Chat view switching
// ============================================================================
export function showLandingView() {
  const chatTitle = document.getElementById('chat-title');
  const chatMessages = document.getElementById('chat-messages');
  const inputArea = document.getElementById('input-area');
  const landingView = document.getElementById('landing-view');
  const statusBar = document.getElementById('status-bar');
  if (typeof closeTerminal === 'function') {
    closeTerminal();
  }
  if (chatTitle) chatTitle.textContent = 'Hermes';
  if (chatMessages) {
    chatMessages.innerHTML = '';
    chatMessages.classList.add('landing-active');
  }
  if (inputArea) inputArea.classList.add('landing-active');
  if (landingView) landingView.style.display = 'flex';
  if (statusBar) statusBar.style.display = 'none';
}

export function hideLandingView() {
  const chatMessages = document.getElementById('chat-messages');
  const inputArea = document.getElementById('input-area');
  const landingView = document.getElementById('landing-view');
  const statusBar = document.getElementById('status-bar');
  if (landingView) landingView.style.display = 'none';
  if (chatMessages) chatMessages.classList.remove('landing-active');
  if (inputArea) inputArea.classList.remove('landing-active');
  if (statusBar) statusBar.style.display = '';
}
