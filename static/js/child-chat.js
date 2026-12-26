// ============================================================================
// CHILD CHAT — 子エージェントの会話を普通のチャットとして開く
// 親が動かしている間は配信がないので、履歴を定期的に読み直す。
// ============================================================================
import { $, showConnectionError } from 'utils';
import { state } from 'store';
import { loadMessages } from 'messages';
import { adoptSession, openSessionInSplit, selectSession } from 'sidebar';
import { waitingFor } from 'steer';

const POLL_MS = 2000;
let _timer = null;
let _generation = 0;
let _shown = null; // message count of the history on screen

const childOf = id => state.sessions.find(s => s.id === id)?.subagent;
export const childRunning = id => !!childOf(id)?.running;

// Beside the parent when there is room for a second pane.
export function openChild(id) {
  if (window.self === window.top && window.innerWidth > 768) openSessionInSplit(id);
  else selectSession(id);
}

export async function stopChild(id) {
  try {
    const response = await fetch('/api/sessions/' + encodeURIComponent(id) + '/run/stop', { method: 'POST' });
    if (!response.ok && response.status !== 404) throw new Error('HTTP ' + response.status);
  } catch (e) {
    showConnectionError('子エージェントを停止できませんでした。');
  }
  refresh();
}

function renderCrumb() {
  const child = childOf(state.activeSessionId);
  const crumb = $('parent-crumb');
  crumb.hidden = !child;
  if (!child) return;
  crumb.querySelector('span').textContent = child.parent_title || '親のチャット';
  crumb.dataset.running = String(child.running);
}

// The child runs elsewhere, so its history is the only sign that it read a message.
function settleWaiting(id, running) {
  const texts = [...document.querySelectorAll('#chat-messages .message-wrap.user .text-accumulator')].map(el => el.textContent);
  let missed = false;
  for (const [steerId, text] of [...waitingFor(id)]) {
    const read = texts.some(shown => shown.includes(text));
    if (!read && running) continue;
    missed ||= !read;
    document.dispatchEvent(new CustomEvent('steer-event', {
      detail: { sessionId: id, event: 'steer.delivered', data: { steer_id: steerId, text } } }));
  }
  if (missed) showConnectionError('子エージェントが先に終わったため、指示は親に渡しました。');
}

async function refresh() {
  clearTimeout(_timer);
  const id = state.activeSessionId;
  if (!childRunning(id) || document.hidden) return;
  const generation = ++_generation;
  const session = await adoptSession(id);
  if (generation !== _generation || id !== state.activeSessionId) return;
  const running = childRunning(id);
  const chat = $('chat-messages');
  // Leave the page alone while the user reads further up.
  const atEnd = chat.scrollHeight - chat.scrollTop - chat.clientHeight < 120;
  const changed = session && session.message_count !== _shown;
  if (!running || (atEnd && changed)) {
    _shown = session?.message_count;
    await loadMessages({ sessionId: id, preserveScroll: true, skipIfStreaming: true });
    if (generation !== _generation || id !== state.activeSessionId) return;
    settleWaiting(id, running);
  }
  if (running) _timer = setTimeout(refresh, POLL_MS);
}

export function initChildChat() {
  $('parent-crumb').addEventListener('click', () => selectSession(childOf(state.activeSessionId).parent_session_id));
  document.addEventListener('visibilitychange', refresh);
  state.subscribe((prev, next) => {
    const switched = prev.activeSessionId !== next.activeSessionId;
    if (!switched && prev.sessions === next.sessions) return;
    renderCrumb();
    if (switched) {
      ++_generation;
      _shown = null;
      clearTimeout(_timer);
      _timer = setTimeout(refresh, POLL_MS);
    }
  });
  renderCrumb();
}
