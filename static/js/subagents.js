import { state } from 'store';
import { openChild } from 'child-chat';

const labels = { pending: '待機', starting: '起動中', running: '動作中', completed: '完了',
  succeeded: '完了', ended: '終了', failed: '失敗', error: '失敗', timeout: '時間切れ', cancelled: '中止', interrupted: '中断', unknown: '不明' };
const active = row => ['pending', 'starting', 'running'].includes(row.status);
const HINT = '選ぶと会話を開きます。動作中でも、終わった後でも話しかけられます';
const text = (value, max = 500) => typeof value === 'string' ? value.slice(0, max) : '';
const number = value => Number.isFinite(value) ? Math.max(0, value) : 0;

// Only retain metadata; previews, tool args and results are read in the child's own chat.
function metadata(data, previous = {}, fallback = 'running') {
  const status = text(data.status || previous.status || fallback, 30).toLowerCase();
  return {
    subagent_id: text(data.subagent_id, 200),
    parent_id: text(data.parent_id ?? previous.parent_id, 200),
    session_id: text(data.child_session_id ?? previous.session_id, 200),
    goal: text(data.goal ?? previous.goal),
    status: Object.hasOwn(labels, status) ? status : 'unknown',
    last_tool: text(data.last_tool ?? previous.last_tool, 100),
    tool_count: number(data.tool_count ?? previous.tool_count),
    elapsed_seconds: number(data.elapsed_seconds ?? previous.elapsed_seconds),
    started_at: number(data.started_at ?? previous.started_at),
  };
}

export function initSubagents() {
  const trigger = document.getElementById('subagents-trigger');
  const modal = document.getElementById('subagents-modal');
  const list = document.getElementById('subagents-list');
  const note = document.getElementById('subagents-note');
  const close = document.getElementById('subagents-close');
  let sessionId = null, rows = new Map(), opened = false;
  let timer = null, request = null, generation = 0, revision = 0;

  function summary(row) {
    const tool = active(row) && row.last_tool ? ' · ' + row.last_tool : '';
    return `${labels[row.status]} · ${Math.floor(row.tool_count)}ツール · ${Math.floor(row.elapsed_seconds)}秒${tool}`;
  }

  function render() {
    trigger.disabled = !sessionId;
    trigger.dataset.empty = String(rows.size === 0);
    const working = [...rows.values()].filter(active), running = working.length;
    document.dispatchEvent(new CustomEvent('subagents-changed', { detail: { running: working } }));
    trigger.textContent = running ? `子エージェント ${running}・動作中` : `子エージェント ${rows.size}`;
    if (!opened) return;
    const focused = document.activeElement?.dataset.subagentId;
    list.replaceChildren();
    const ordered = [...rows.values()].sort((a, b) => active(b) - active(a) || b.started_at - a.started_at);
    for (const row of ordered) {
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'subagent-card';
      card.dataset.subagentId = row.subagent_id;
      card.disabled = !row.session_id;
      card.title = '会話を開く';
      const goal = document.createElement('strong');
      goal.textContent = row.goal || row.subagent_id;
      const status = document.createElement('small');
      status.textContent = summary(row);
      card.append(goal, status);
      list.append(card);
      if (focused === row.subagent_id) card.focus();
    }
  }

  function cancelRefresh() {
    clearTimeout(timer);
    timer = null;
    generation++;
    request?.abort();
    request = null;
  }

  async function refresh() {
    if (!sessionId || document.hidden) return;
    cancelRefresh();
    const token = generation, id = sessionId, version = revision;
    const controller = new AbortController();
    request = controller;
    try {
      const response = await fetch(`/api/sessions/${encodeURIComponent(id)}/subagents`, {
        signal: controller.signal, cache: 'no-store',
      });
      if (!response.ok) throw new Error('snapshot unavailable');
      const data = await response.json();
      if (token !== generation || id !== state.activeSessionId) return;
      if (!Array.isArray(data.subagents)) throw new Error('invalid snapshot');
      // An SSE event newer than the request must not be overwritten by its snapshot.
      if (version === revision) {
        rows = new Map(data.subagents.filter(row => row && typeof row.subagent_id === 'string')
          .map(row => { const item = metadata(row); return [item.subagent_id, item]; }));
        render();
      }
      note.textContent = rows.size ? HINT : '子エージェントはありません';
    } catch (error) {
      if (token === generation && error.name !== 'AbortError') note.textContent = '更新できません。再接続後に再取得します';
    } finally {
      if (token === generation) {
        request = null;
        if (opened && !document.hidden) timer = setTimeout(refresh, 2000);
      }
    }
  }

  function setOpen(value) {
    opened = value && !!sessionId;
    modal.hidden = !opened;
    trigger.setAttribute('aria-expanded', String(opened));
    if (opened) {
      render();
      close.focus();
      refresh();
    } else {
      cancelRefresh();
      if (modal.contains(document.activeElement)) trigger.focus();
    }
  }

  function switchSession(id) {
    cancelRefresh();
    sessionId = id;
    rows.clear();
    revision++;
    note.textContent = '取得中…';
    if (!id) setOpen(false);
    render();
    refresh();
  }

  trigger.addEventListener('click', () => setOpen(!opened));
  close.addEventListener('click', () => setOpen(false));
  document.getElementById('subagents-backdrop').addEventListener('click', () => setOpen(false));
  list.addEventListener('click', event => {
    const card = event.target.closest('[data-subagent-id]');
    const id = card && rows.get(card.dataset.subagentId)?.session_id;
    if (id) { setOpen(false); openChild(id); }
  });
  document.addEventListener('keydown', event => {
    if (!opened) return;
    if (event.key === 'Escape') { event.preventDefault(); setOpen(false); }
    if (event.key === 'Tab') {
      const buttons = [close, ...list.querySelectorAll('button')];
      const edge = event.shiftKey ? buttons[0] : buttons[buttons.length - 1];
      if (document.activeElement === edge || !modal.contains(document.activeElement)) {
        event.preventDefault();
        (event.shiftKey ? buttons[buttons.length - 1] : buttons[0]).focus();
      }
    }
  });
  document.addEventListener('visibilitychange', () => {
    cancelRefresh();
    if (!document.hidden) refresh();
  });
  document.addEventListener('subagent-stream-open', event => {
    if (event.detail.sessionId === sessionId) refresh();
  });
  document.addEventListener('subagent-event', event => {
    const { sessionId: source, event: kind, data } = event.detail;
    if (source !== sessionId || source !== state.activeSessionId || !data || !text(data.subagent_id, 200)) return;
    const id = text(data.subagent_id, 200);
    const fallback = kind === 'subagent.completed' ? 'completed' : 'running';
    const previous = rows.get(id) || {};
    // Completion without an explicit status must not retain the prior running state.
    rows.set(id, metadata(data, kind === 'subagent.completed' ? { ...previous, status: fallback } : previous, fallback));
    revision++;
    render();
    note.textContent = HINT;
  });
  state.subscribe((oldState, newState) => {
    if (oldState.activeSessionId !== newState.activeSessionId) switchSession(newState.activeSessionId);
  });
  switchSession(state.activeSessionId);
}
