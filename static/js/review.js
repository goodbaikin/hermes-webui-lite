// ============================================================================
// REVIEW — 返答ごとの変更を差分で見て、行にコメントを付け、まとめて送る
// ============================================================================
import { $, escapeHtml } from 'utils';
import { state } from 'store';
import { sendText } from 'input';

const NOTES_KEY = 'webui_review_notes';
const TEMP_PATH = /[\\/](cache[\\/]+scratch|tmp|AppData[\\/]+Local[\\/]+Temp)[\\/]/i;
const OPEN_LINES = 400;

let _edits = { sessionId: null, answers: new Map() }; // answer id -> [{path, node, added, removed}]
let _request = 0;
let _open = null; // { sessionId, messageId, files, notes: [{file, line, text}] }

async function fetchEdits(sessionId, messageId) {
  const query = messageId == null ? '' : '?message_id=' + encodeURIComponent(messageId);
  const response = await fetch('/api/sessions/' + encodeURIComponent(sessionId) + '/edits' + query, { cache: 'no-store' });
  if (!response.ok) throw new Error('HTTP ' + response.status);
  return (await response.json()).answers || [];
}

// Scratch files are noise next to real changes, but an answer may have changed nothing else.
function markTemp(files) {
  const mixed = files.some(f => !TEMP_PATH.test(f.path));
  return files.map(f => ({ ...f, temp: mixed && TEMP_PATH.test(f.path) }));
}
const counts = files => files.reduce((sum, f) => [sum[0] + f.added, sum[1] + f.removed], [0, 0]);
const countHtml = ([added, removed]) => '<span class="diff-added">+' + added + '</span> <span class="diff-removed">−' + removed + '</span>';

// ----------------------------------------------------------------------------
// The chip under an answer
// ----------------------------------------------------------------------------
function decorate() {
  for (const [id, files] of _edits.answers) {
    const kept = files.filter(f => !f.temp);
    const content = document.querySelector('#chat-messages [data-msg-id="' + id + '"] .content');
    if (!kept.length || !content || content.querySelector('.edit-chip')) continue;
    const html = '<button type="button" class="edit-chip" data-message-id="' + id + '">変更 ' + kept.length + 'ファイル ' +
      countHtml(counts(kept)) + '</button>';
    const actions = content.querySelector('.message-actions');
    if (actions) actions.insertAdjacentHTML('beforebegin', html);
    else content.insertAdjacentHTML('beforeend', html);
  }
}

async function refresh(sessionId, older) {
  if (older && _edits.sessionId === sessionId) return decorate();
  const request = ++_request;
  try {
    const answers = await fetchEdits(sessionId);
    if (request !== _request || sessionId !== state.activeSessionId) return;
    _edits = { sessionId, answers: new Map(answers.map(a => [a.message_id, markTemp(a.files)])) };
    decorate();
  } catch (e) {
    console.warn('[review] edits unavailable:', e.message);
  }
}

// ----------------------------------------------------------------------------
// Diff
// ----------------------------------------------------------------------------
export function parseDiff(diff) {
  const lines = [];
  let before = null, after = null; // null: the edit has no line numbers
  for (const raw of diff.replace(/\n$/, '').split('\n')) {
    if (raw.startsWith('@@')) {
      const head = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(raw);
      before = head ? Number(head[1]) : null;
      after = head ? Number(head[2]) : null;
      lines.push({ kind: 'hunk', text: raw });
    } else if (raw.startsWith('+')) lines.push({ kind: 'add', number: after == null ? null : after++, text: raw.slice(1) });
    else if (raw.startsWith('-')) lines.push({ kind: 'del', number: before == null ? null : before++, text: raw.slice(1) });
    else if (!raw.startsWith('\\')) {
      if (before != null) before++;
      lines.push({ kind: 'same', number: after == null ? null : after++, text: raw.slice(1) });
    }
  }
  return lines;
}

const SIGN = { add: '+', del: '−', same: '' };

function noteHtml(note, index) {
  return '<div class="diff-note"><p>' + escapeHtml(note.text) + '</p><button type="button" class="note-remove" data-note="' +
    index + '" aria-label="コメントを削除" title="コメントを削除">×</button></div>';
}

function linesHtml(file, fileIndex) {
  const lines = file.lines ||= parseDiff(file.diff);
  return lines.map((line, i) => {
    if (line.kind === 'hunk') return '<div class="diff-hunk">' + escapeHtml(line.text) + '</div>';
    const notes = _open.notes.map((n, k) => n.file === fileIndex && n.line === i ? noteHtml(n, k) : '').join('');
    return '<button type="button" class="diff-line ' + line.kind + '" data-line="' + i + '" title="この行にコメント">' +
      '<span class="diff-number">' + (line.number ?? '') + '</span><span class="diff-sign">' + SIGN[line.kind] + '</span>' +
      '<code>' + (escapeHtml(line.text) || ' ') + '</code></button>' + notes;
  }).join('') + (file.truncated ? '<p class="review-hint">長いため、途中まで表示しています。</p>' : '');
}

function fileHtml(file, index) {
  const cut = Math.max(file.path.lastIndexOf('/'), file.path.lastIndexOf('\\')) + 1;
  const open = !file.temp && file.added + file.removed <= OPEN_LINES;
  return '<details class="review-file" data-file="' + index + '"' + (open ? ' open' : '') + '><summary><span class="review-name">' +
    escapeHtml(file.path.slice(cut)) + '</span><span class="review-dir">' + escapeHtml((file.node ? file.node + ': ' : '') + file.path.slice(0, cut)) +
    '</span><span class="review-count">' + countHtml([file.added, file.removed]) + '</span></summary><div class="diff-body">' +
    (open ? linesHtml(file, index) : '') + '</div></details>';
}

function renderFooter() {
  $('review-count').textContent = _open.notes.length ? 'コメント ' + _open.notes.length + '件' : '行を押すとコメントできます';
  $('review-send').disabled = !_open.notes.length;
}

function renderFile(index) {
  const details = $('review-files').querySelector('[data-file="' + index + '"]');
  details.querySelector('.diff-body').innerHTML = details.hasAttribute('open') ? linesHtml(_open.files[index], index) : '';
  renderFooter();
}

// ----------------------------------------------------------------------------
// Comments: kept in the browser until they are sent
// ----------------------------------------------------------------------------
const loadNotes = messageId => {
  try { return JSON.parse(localStorage.getItem(NOTES_KEY) || '{}')[messageId] || []; } catch { return []; }
};

function saveNotes() {
  try {
    const all = JSON.parse(localStorage.getItem(NOTES_KEY) || '{}');
    if (_open.notes.length) all[_open.messageId] = _open.notes;
    else delete all[_open.messageId];
    localStorage.setItem(NOTES_KEY, JSON.stringify(all));
  } catch (e) {
    console.warn('[review] notes not saved:', e.message);
  }
}

function openEditor(lineEl) {
  $('review-files').querySelector('.note-editor')?.remove();
  lineEl.insertAdjacentHTML('afterend', '<div class="note-editor"><textarea rows="2" aria-label="コメント" placeholder="この行へのコメント"></textarea>' +
    '<div><button type="button" class="note-cancel">やめる</button><button type="button" class="note-add">追加</button></div></div>');
  lineEl.nextElementSibling.querySelector('textarea').focus();
}

function addNote(editor) {
  const text = editor.querySelector('textarea').value.trim();
  const file = Number(editor.closest('.review-file').dataset.file);
  if (!text) return editor.remove();
  _open.notes.push({ file, line: Number(editor.previousElementSibling.closest('.diff-line').dataset.line), text });
  saveNotes();
  renderFile(file);
}

export function composeNotes(files, notes) {
  const sorted = [...notes].sort((a, b) => a.file - b.file || a.line - b.line);
  return '変更へのコメントです。それぞれ対応してください。\n\n' + sorted.map((note, i) => {
    const file = files[note.file];
    const line = (file.lines ||= parseDiff(file.diff))[note.line];
    const where = line.number == null ? '' : line.kind === 'del' ? ' 変更前の' + line.number + '行目' : ' ' + line.number + '行目';
    const sign = { add: '+', del: '-', same: ' ' }[line.kind];
    return (i + 1) + '. `' + (file.node ? file.node + ': ' : '') + file.path + '`' + where +
      '\n\n```diff\n' + sign + line.text + '\n```\n\n' + note.text;
  }).join('\n\n');
}

// ----------------------------------------------------------------------------
// Panel
// ----------------------------------------------------------------------------
function close() {
  $('review-modal').hidden = true;
  _open = null;
}

async function openReview(messageId) {
  const sessionId = state.activeSessionId;
  const files = $('review-files');
  $('review-modal').hidden = false;
  $('review-close').focus();
  _open = { sessionId, messageId, files: [], notes: [] };
  const mine = _open;
  files.innerHTML = '<p class="review-hint">読み込み中…</p>';
  renderFooter();
  try {
    const [answer] = await fetchEdits(sessionId, messageId);
    if (_open !== mine) return;
    // Temporary files last; the order is fixed, so saved comments keep their file.
    mine.files = markTemp(answer?.files || []).sort((a, b) => a.temp - b.temp);
    mine.notes = loadNotes(messageId).filter(n => mine.files[n.file]);
    files.innerHTML = mine.files.map(fileHtml).join('') +
      '<p class="review-hint">コマンドやスクリプトで書き換えたファイルは、ここには出ません。</p>';
    renderFooter();
  } catch (e) {
    if (_open === mine) files.innerHTML = '<p class="review-hint">変更を読み込めませんでした。</p>';
  }
}

async function send() {
  const mine = _open;
  const button = $('review-send');
  if (button.disabled) return;
  button.disabled = true;
  if (mine.sessionId === state.activeSessionId && await sendText(composeNotes(mine.files, mine.notes))) {
    mine.notes = [];
    if (_open === mine) { saveNotes(); close(); }
  } else if (_open === mine) renderFooter();
}

export function initReview() {
  document.addEventListener('transcript-rendered', e => refresh(e.detail.sessionId, e.detail.older));
  $('chat-messages').addEventListener('click', e => {
    const chip = e.target.closest('.edit-chip');
    if (chip) openReview(Number(chip.dataset.messageId));
  });
  $('review-close').addEventListener('click', close);
  $('review-backdrop').addEventListener('click', close);
  $('review-send').addEventListener('click', send);
  const files = $('review-files');
  // "toggle" does not bubble; capture still sees it.
  files.addEventListener('toggle', e => {
    if (_open && e.target.matches?.('.review-file')) renderFile(Number(e.target.dataset.file));
  }, true);
  files.addEventListener('click', e => {
    const remove = e.target.closest('.note-remove');
    const editor = e.target.closest('.note-editor');
    if (remove) {
      const [note] = _open.notes.splice(Number(remove.dataset.note), 1);
      saveNotes();
      renderFile(note.file);
    } else if (e.target.closest('.note-add')) addNote(editor);
    else if (e.target.closest('.note-cancel')) editor.remove();
    else if (e.target.closest('.diff-line')) openEditor(e.target.closest('.diff-line'));
  });
  files.addEventListener('keydown', e => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.isComposing && e.target.closest('.note-editor')) addNote(e.target.closest('.note-editor'));
  });
  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape' || !_open || e.isComposing) return;
    const editor = files.querySelector('.note-editor');
    if (editor) editor.remove();
    else close();
  });
  state.subscribe((prev, next) => {
    if (prev.activeSessionId !== next.activeSessionId && _open) close();
  });
}
