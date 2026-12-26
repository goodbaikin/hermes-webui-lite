// ============================================================================
// LIVE PANEL — 入力欄の上に、いま会話で動いているものを出す。
// エージェントからの質問、作業の進み具合、裏の処理、動作中の子エージェント。
// ============================================================================
import { $, escapeHtml, showConnectionError } from 'utils';
import { state } from 'store';
import { openChild } from 'child-chat';
import { answersOf, renderAnswers } from 'messages';
import { appendNote } from 'stream-ui';
import { notify } from 'settings';

const POLL_MS = 3000;
const REFRESHING_TOOLS = /^(todo_list|terminal|node_exec|process_manage|tool_call)$/;
const MARKS = { completed: '✓', in_progress: '●', pending: '○', cancelled: '–' };

let live = null;       // last answer of /live for the open chat
let children = [];     // running subagents, from subagents.js
let shownQuestion = null;
let stoppedAt = null;  // the question that was open when this browser's stream ended
let timer = null, generation = 0;
const opened = new Set(); // rows the user unfolded: 'todos' or a job id

const clock = seconds => new Date(seconds * 1000).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' });
const url = path => '/api/sessions/' + encodeURIComponent(state.activeSessionId) + path;
const isLive = () => live?.running || state.streamingSessions.has(state.activeSessionId);

// Leave unchanged markup alone so polling keeps focus, scroll and typed text.
function put(el, html) {
  if (el.liveHtml === html) return;
  el.liveHtml = html;
  el.innerHTML = html;
}

// --- 質問 ---
function questionHtml({ questions }) {
  const direct = questions.length === 1 && questions[0].choices.length && !questions[0].multi_select;
  const actions = '<button type="button" class="ask-skip">おまかせ</button>' +
    '<button type="submit" class="ask-send"' + (direct ? ' hidden' : '') + ' disabled>送る</button>';
  return questions.map((q, n) => '<fieldset data-qid="' + escapeHtml(q.qid) + '"' + (q.multi_select ? ' data-multi' : '') + '>' +
    '<legend>' + escapeHtml(q.question) + (q.multi_select ? '<small>複数選べます</small>' : '') + '</legend>' +
    (q.choices.length ? '<div class="ask-choices' + (q.choices.some(choice => choice.length > 16) ? ' long' : '') + '">' + q.choices.map((choice, i) =>
      '<button type="button" class="ask-choice" aria-pressed="false" data-choice="' + i + '">' + escapeHtml(choice) +
      (i === 0 && q.choices.length > 1 ? '<small>おすすめ</small>' : '') + '</button>').join('') + '</div>' : '') +
    '<div class="ask-row"><input type="text" class="ask-other" autocomplete="off" aria-label="自由に答える" placeholder="' +
      (q.choices.length ? 'ほかの答え' : '答えを入力') + '">' + (n === questions.length - 1 ? actions : '') + '</div></fieldset>').join('');
}

// null for a question without an answer: the agent then decides for itself.
function readAnswers(form, { questions }) {
  return Object.fromEntries(questions.map(q => {
    const field = form.querySelector('[data-qid="' + q.qid + '"]');
    const typed = field.querySelector('.ask-other').value.trim();
    const picked = [...field.querySelectorAll('.ask-choice[aria-pressed="true"]')].map(b => q.choices[b.dataset.choice]);
    if (q.multi_select) return [q.qid, picked.length || typed ? [...picked, ...(typed ? [typed] : [])] : null];
    return [q.qid, typed || picked[0] || null];
  }));
}

async function sendAnswers(answers) {
  const form = $('live-question'), question = live.question;
  form.querySelectorAll('button, input').forEach(el => { el.disabled = true; });
  try {
    const response = await fetch(url('/question'), { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question_id: question.question_id, answers }) });
    // 409: answered on another device, or timed out. The refresh takes the card away.
    if (!response.ok && response.status !== 409) throw new Error('HTTP ' + response.status);
  } catch (e) {
    showConnectionError('答えを送れませんでした。もう一度送ってください。');
    form.querySelectorAll('button, input').forEach(el => { el.disabled = false; });
    return;
  }
  refresh();
}

function renderQuestion() {
  const form = $('live-question'), question = live?.question;
  form.hidden = !question;
  if (shownQuestion === (question?.question_id || null)) return;
  shownQuestion = question?.question_id || null;
  form.innerHTML = question ? questionHtml(question) : '';
}

function updateSend() {
  const form = $('live-question');
  const answered = Object.values(readAnswers(form, live.question)).some(Boolean);
  const send = form.querySelector('.ask-send');
  send.disabled = !answered;
  if (answered) send.hidden = false;
}

// --- 進み具合と裏の処理 ---
function todosHtml(todos) {
  const counted = todos.filter(item => item.status !== 'cancelled');
  const done = counted.filter(item => item.status === 'completed').length;
  const current = todos.find(item => item.status === 'in_progress') || (done < counted.length && todos.find(item => item.status === 'pending'));
  const nested = new Set(todos.map(item => item.id));
  return '<details data-row="todos"' + (opened.has('todos') ? ' open' : '') + '><summary>' +
    '<span class="live-bar" role="progressbar" aria-label="進み具合" aria-valuemin="0" aria-valuemax="' + counted.length + '" aria-valuenow="' + done + '">' +
      '<i style="width:' + (counted.length ? done / counted.length * 100 : 0) + '%"></i></span>' +
    '<span class="live-count">' + done + '/' + counted.length + '</span>' +
    '<span class="live-text">' + escapeHtml(current ? current.content : 'すべて終わりました') + '</span></summary><ol>' +
    todos.map(item => '<li data-status="' + escapeHtml(item.status) + '"' + (nested.has(item.parent) ? ' class="nested"' : '') + '>' +
      '<span aria-hidden="true">' + (MARKS[item.status] || '○') + '</span>' + escapeHtml(item.content) + '</li>').join('') + '</ol></details>';
}

function jobHtml(job) {
  const lines = job.output.split(/[\r\n]+/).filter(line => line.trim());
  return '<div class="live-job"><details data-row="' + escapeHtml(job.id) + '"' + (opened.has(job.id) ? ' open' : '') + '><summary>' +
    '<span class="session-status" data-status="running" role="img" aria-label="実行中"></span>' +
    '<span class="live-text"><code>' + escapeHtml(job.command) + '</code>' +
      (lines.length ? '<small>' + escapeHtml(lines[lines.length - 1]) + '</small>' : '') + '</span>' +
    '<span class="live-count">' + clock(job.started_at) + ' 開始</span></summary>' +
    '<pre>' + escapeHtml(lines.join('\n') || 'まだ出力はありません') + '</pre></details>' +
    '<button type="button" class="live-stop" data-job="' + escapeHtml(job.id) + '" aria-label="この処理を止める" title="この処理を止める">■</button></div>';
}

const childHtml = child => '<button type="button" class="live-child" data-child="' + escapeHtml(child.session_id) + '"' + (child.session_id ? '' : ' disabled') + '>' +
  '<span class="session-status" data-status="running" role="img" aria-label="動作中"></span>' +
  '<span class="live-text">' + escapeHtml(child.goal || child.subagent_id) + '</span>' +
  '<span class="live-count">' + escapeHtml(child.last_tool || '子エージェント') + '</span></button>';

function render() {
  const todos = live?.todos || [], jobs = live?.jobs || [];
  // A finished list stays until the answer ends; an unfinished one shows where the work stopped.
  const showTodos = todos.length && (isLive() || todos.some(item => item.status === 'pending' || item.status === 'in_progress'));
  put($('live-todos'), showTodos ? todosHtml(todos) : '');
  put($('live-jobs'), jobs.map(jobHtml).join('') + children.map(childHtml).join(''));
  renderQuestion();
  $('live-panel').hidden = !showTodos && !jobs.length && !children.length && !live?.question;
  document.querySelectorAll('#live-jobs details[open] pre').forEach(pre => { pre.scrollTop = pre.scrollHeight; });
}

async function refresh() {
  clearTimeout(timer);
  const id = state.activeSessionId, token = ++generation;
  if (!id || document.hidden) return;
  try {
    const response = await fetch(url('/live'), { cache: 'no-store' });
    const next = response.ok ? await response.json() : null;
    if (token !== generation || id !== state.activeSessionId) return;
    live = next;
    // Stop needs a moment to reach the agent; until then the server still lists the question.
    if (stoppedAt && live?.question?.question_id === stoppedAt) live.question = null;
    render();
  } catch (e) {
    if (token !== generation) return; // offline: keep what is shown and ask again
  }
  if (isLive() || live?.jobs.length) timer = setTimeout(refresh, POLL_MS);
}

function switchSession() {
  live = null;
  opened.clear();
  render();
  refresh();
}

export function initLivePanel() {
  const panel = $('live-panel'), form = $('live-question');
  form.addEventListener('submit', event => {
    event.preventDefault();
    const answers = readAnswers(form, live.question);
    if (Object.values(answers).some(Boolean)) sendAnswers(answers);
  });
  form.addEventListener('input', updateSend);
  form.addEventListener('click', event => {
    if (event.target.closest('.ask-skip')) { sendAnswers(Object.fromEntries(live.question.questions.map(q => [q.qid, null]))); return; }
    const choice = event.target.closest('.ask-choice');
    if (!choice) return;
    const field = choice.closest('fieldset');
    const pressed = choice.getAttribute('aria-pressed') !== 'true';
    if (!('multi' in field.dataset)) {
      field.querySelectorAll('.ask-choice').forEach(b => b.setAttribute('aria-pressed', 'false'));
      field.querySelector('.ask-other').value = '';
    }
    choice.setAttribute('aria-pressed', String(pressed));
    // One plain question: a tap is the answer.
    if (live.question.questions.length === 1 && !('multi' in field.dataset)) sendAnswers(readAnswers(form, live.question));
    else updateSend();
  });
  panel.addEventListener('click', async event => {
    const child = event.target.closest('[data-child]');
    if (child) { openChild(child.dataset.child); return; }
    const stop = event.target.closest('[data-job]');
    if (!stop) return;
    stop.disabled = true;
    try {
      const response = await fetch(url('/jobs/' + encodeURIComponent(stop.dataset.job) + '/stop'), { method: 'POST' });
      if (!response.ok && response.status !== 404) throw new Error('HTTP ' + response.status);
    } catch (e) {
      stop.disabled = false;
      showConnectionError('処理を止められませんでした。');
    }
    refresh();
  });
  panel.addEventListener('toggle', event => {
    const row = event.target.dataset?.row;
    if (row) event.target.open ? opened.add(row) : opened.delete(row);
  }, true);
  document.addEventListener('live-event', ({ detail: { sessionId, event, data } }) => {
    if (sessionId !== state.activeSessionId) return;
    if (event === 'tool.completed') { if (REFRESHING_TOOLS.test(data.tool_name)) refresh(); return; }
    if (event === 'question.asked') {
      live = { todos: [], jobs: [], ...live, running: true, question: data };
      render();
      if (document.hidden) notify('返答を待っています', data.questions[0].question, 'question-' + sessionId);
    }
    if (event === 'question.closed') {
      if (live) live.question = null;
      render();
      const content = document.querySelector('#chat-messages [data-streaming="true"] .content');
      if (content) appendNote(content, renderAnswers(answersOf(data)));
    }
    refresh();
  });
  document.addEventListener('subagents-changed', event => { children = event.detail.running; render(); });
  document.addEventListener('visibilitychange', refresh);
  state.subscribe((previous, next, action) => {
    if (previous.activeSessionId !== next.activeSessionId) switchSession();
    else if (action.type === 'STREAMING_START' || action.type === 'STREAMING_END') {
      stoppedAt = action.type === 'STREAMING_END' ? live?.question?.question_id : null;
      if (stoppedAt) { live.question = null; render(); }
      refresh();
    }
  });
  switchSession();
}
