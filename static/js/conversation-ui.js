import { state } from 'store';

// A reader can leave the tail without losing the way back to the live response.
export function initConversationUI() {
  const chat = document.getElementById('chat-messages');
  const latest = document.getElementById('scroll-latest');
  const input = document.getElementById('input-area');
  const status = document.getElementById('status-bar');
  if (!chat || !latest) return;
  let frame = 0;
  const update = () => {
    frame = 0;
    latest.hidden = !state.activeSessionId || chat.scrollHeight - chat.scrollTop - chat.clientHeight < 120;
  };
  const schedule = () => {
    if (!frame) frame = requestAnimationFrame(update);
  };
  chat.addEventListener('scroll', schedule, { passive: true });
  chat.addEventListener('load', schedule, true);
  new MutationObserver(schedule).observe(chat, { childList: true, subtree: true, characterData: true });
  const resize = new ResizeObserver(() => {
    const height = (input?.getBoundingClientRect().height || 0) + (status?.getBoundingClientRect().height || 0);
    document.body.style.setProperty('--composer-height', height + 'px');
    schedule();
  });
  for (const element of [chat, input, status]) if (element) resize.observe(element);
  state.subscribe((previous, next) => {
    if (previous.activeSessionId !== next.activeSessionId) schedule();
  });
  latest.addEventListener('click', () => {
    chat.scrollTo({ top: chat.scrollHeight,
      behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  });
  schedule();
}
