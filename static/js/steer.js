// ============================================================================
// STEER — 返答中に送った追加の指示。次の区切りでエージェントに届く。
// 届くまでは入力欄の上に出し、届いたら会話に移す。届かずに終わったら入力欄へ戻す。
// ============================================================================
import { $, escapeHtml } from 'utils';
import { state } from 'store';
import { storage } from 'storage';
import { appendSteerNote } from 'stream-ui';

const waiting = new Map(); // sessionId -> Map(steer id -> text)

const listOf = sessionId => waiting.get(sessionId) || new Map();
export const waitingFor = listOf;

function render() {
  const el = $('steer-queue');
  if (!el) return;
  const texts = [...listOf(state.activeSessionId).values()];
  el.hidden = !texts.length;
  el.innerHTML = texts.map(text => '<div class="steer-waiting"><span class="steer-label">次の区切りで届きます</span>' +
    '<span class="steer-text">' + escapeHtml(text) + '</span></div>').join('');
}

function add(sessionId, id, text) {
  if (!waiting.has(sessionId)) waiting.set(sessionId, new Map());
  waiting.get(sessionId).set(id, text);
}

// Unread text goes in front of whatever the user is typing now.
export function giveBack(sessionId, texts) {
  if (!texts.length) return;
  const input = $('chat-input');
  const open = sessionId === state.activeSessionId && input;
  const current = open ? input.value : storage.loadDraft(sessionId);
  const draft = [...texts, current].filter(Boolean).join('\n');
  storage.saveDraft(sessionId, draft);
  if (!open) return;
  input.value = draft;
  input.dispatchEvent(new Event('input'));
}

function onEvent({ sessionId, event, data }) {
  const list = listOf(sessionId);
  if (event === 'steer.accepted') add(sessionId, data.steer_id, data.text);
  else if (event === 'steer.delivered') {
    list.delete(data.steer_id);
    const content = document.querySelector('#chat-messages [data-streaming="true"] .content');
    if (sessionId === state.activeSessionId && content) appendSteerNote(content, data.text);
  } else if (event === 'steer.returned') {
    list.delete(data.steer_id);
    giveBack(sessionId, [data.text]);
  }
  render();
}

// A reload rebuilds the waiting list from the server's snapshot of the run.
function restoreWaiting(sessionId, items) {
  waiting.delete(sessionId);
  for (const item of items || []) {
    if (item.type !== 'steer') continue;
    if (item.event === 'accepted') add(sessionId, item.steer_id, item.text);
    else listOf(sessionId).delete(item.steer_id);
  }
  render();
}

// True when the running turn took the text. A plain fetch: "the run just ended" is not a server error.
export async function sendSteer(sessionId, text) {
  const response = await fetch('/api/sessions/' + encodeURIComponent(sessionId) + '/run/steer', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text }),
  });
  if (response.status === 404 || response.status === 409) return false;
  if (!response.ok) throw new Error('HTTP ' + response.status);
  // A child run by its parent has no stream here to report the message.
  if ((await response.json()).child) onEvent({ sessionId, event: 'steer.accepted', data: { steer_id: 'child-' + Date.now(), text } });
  return true;
}

export function initSteer() {
  document.addEventListener('steer-event', e => onEvent(e.detail));
  document.addEventListener('run-restored', e => restoreWaiting(state.activeSessionId, e.detail.items));
  state.subscribe((prev, next, action) => {
    if (action.type === 'STREAMING_END') {
      // Stop closes the stream before the server can hand unread text back.
      const { sessionId } = action.payload;
      const texts = [...listOf(sessionId).values()];
      waiting.delete(sessionId);
      if (sessionId === next.activeSessionId) giveBack(sessionId, texts);
      render();
    } else if (prev.activeSessionId !== next.activeSessionId) render();
  });
}
