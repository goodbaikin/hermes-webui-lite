// ============================================================================
// MESSAGES — Unified rendering
// ============================================================================
import { $, escapeHtml, formatMarkdown, applyHighlight } from 'utils';
import { state } from 'store';
import { api } from 'api';
import { renderReasoningDetails, renderEditDetails, renderActivityGroup } from 'stream-ui';
import { chatKey, pinsOf } from 'organizer';

function extractContentText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map(part => {
      if (typeof part === "string") return part;
      if (part && part.type === "text" && part.text) return part.text;
      return "";
    }).join("");
  }
  return String(content || "");
}

// Stored user rows keep images as "[Image attached at: <path>]" + "[screenshot]" text.
const KEPT_IMAGE_RE = /^\[Image attached at: .*\/webui-images\/([0-9a-f]{32}\.(?:png|jpg|gif|webp))\]$/;

// A message sent while the answer was running is stored in the frame the model read it in.
const STEER_RE = /^\s*\[OUT-OF-BAND USER MESSAGE[^\n]*\n([\s\S]*?)\n\[\/OUT-OF-BAND USER MESSAGE\]\s*$/;

// Instructions Hermes adds for a subagent that works in its own checkout.
const WORKTREE_NOTE_RE = /\n\n\[WORKTREE ISOLATION\][\s\S]*$/;

// Results of a background process, or a restart that cut an answer off, start a turn by themselves. The row says so in one line; the text the model
// read opens on demand.
function noticeTitle(text) {
  if (text === 'Interrupted Turn Resumed') return '再起動で途切れた回答を続けています';
  const [, outcome, exit, command] = /^Background Process (Finished|Failed|Terminated|Lost)(?: \(exit (.+?)\))?(?:: ([\s\S]*))?$/.exec(text) || [];
  const label = { Finished: '裏の処理が終わりました', Failed: '裏の処理が失敗しました' + (exit ? '（終了コード ' + exit + '）' : ''),
    Terminated: '裏の処理が止められました', Lost: '裏の処理を見失いました' }[outcome] || '裏の処理から知らせがありました';
  return label + (command ? '：' + command : '');
}

export function renderNotice(m) {
  const idAttr = m.id != null ? ' data-msg-id="' + escapeHtml(String(m.id)) + '"' : '';
  const title = '<span class="run-notice-title">' + escapeHtml(noticeTitle(m.display_metadata?.display_text || '')) + '</span>';
  const text = extractContentText(m.content).trim();
  return '<div class="message-wrap run-notice"' + idAttr + '><div class="message">' + (text
    ? '<details><summary>' + title + '</summary><pre>' + escapeHtml(text) + '</pre></details>' : title) + '</div></div>';
}

// What the agent asked and what the user picked. `event` is the question.closed event of a running answer.
export const answersOf = event => event.questions.map(q => ({ question: q.question, answer: event.answers?.[q.qid],
  skipped: event.outcome === 'submitted' }));

export function renderAnswers(items) {
  return '<dl class="qa-note">' + items.map(({ question, answer, skipped }) =>
    '<dt>' + escapeHtml(question) + '</dt><dd' + (answer?.length ? '' : ' class="empty"') + '>' +
    escapeHtml(answer?.length ? [].concat(answer).join('、') : skipped ? 'おまかせ' : '回答なし') + '</dd>').join('') + '</dl>';
}

// The stored result of the clarify tool, or null when the call failed.
function storedAnswers(m) {
  if (m.role !== 'tool' || m.tool_name !== 'clarify') return null;
  try {
    return JSON.parse(m.content).responses.map(r => ({ question: r.question, answer: r.user_response, skipped: r.status === 'skipped' }));
  } catch (e) { return null; }
}

function splitStoredImages(text) {
  const images = [];
  let placeholders = 0;
  const lines = text.split("\n").filter(line => {
    const match = KEPT_IMAGE_RE.exec(line);
    if (match) { images.push(match[1]); return false; }
    if (line === "[screenshot]") { placeholders++; return false; }
    return true;
  });
  return { text: lines.join("\n").trimEnd(), images, missing: Math.max(0, placeholders - images.length) };
}

export function clearMessages() {
  $("chat-messages").innerHTML = "";
}

// Pagination state per session
let _loadRequest = 0;
state.subscribe((oldState, newState, action) => {
  // History requested before this send must not replace its DOM or socket.
  if (oldState.activeSessionId !== newState.activeSessionId ||
      (action.type === 'STREAMING_START' && action.payload.sessionId === newState.activeSessionId)) ++_loadRequest;
});
const _paginationState = new Map(); // sessionId -> { offset, total, hasMore, isLoading }

function _getPaginationState(sessionId) {
  if (!sessionId) return { offset: 0, total: 0, hasMore: false, isLoading: false };
  if (!_paginationState.has(sessionId)) {
    _paginationState.set(sessionId, { offset: 0, total: 0, hasMore: false, isLoading: false });
  }
  return _paginationState.get(sessionId);
}

function _unwrapSession(data) {
  return data && data.session ? data.session : data;
}

async function _fetchSession(sessionId) {
  if (!sessionId) return null;
  try {
    return _unwrapSession(await api("GET", "/sessions/" + sessionId));
  } catch (e) {
    return null;
  }
}

export async function getSessionLineage(sessionId) {
  const chain = [];
  const seen = new Set();
  let cursor = sessionId;

  // Follow compression continuation parents. API list responses can omit
  // parent_session_id, so always use the per-session detail endpoint here.
  for (let i = 0; cursor && i < 20 && !seen.has(cursor); i++) {
    seen.add(cursor);
    const session = await _fetchSession(cursor);
    if (!session) {
      chain.push({ id: cursor, session_id: cursor, parent_session_id: null });
      break;
    }
    chain.push(session);
    cursor = session.parent_session_id || null;
  }

  return chain.reverse();
}

async function _fetchMessagesForSession(sessionId, limit = 50, offset = 0, includeLineage = false) {
  const lineageParam = includeLineage ? "&include_lineage=true" : "";
  const url = "/sessions/" + sessionId + "/messages?limit=" + limit + "&offset=" + offset + "&order=desc" + lineageParam;
  const data = await api("GET", url);
  const msgs = data.items || [];
  msgs.reverse();
  return { items: msgs, total: data.total || msgs.length, lineage: data.lineage || null };
}

export async function loadLineageMessages(sessionId, opts = {}) {
  const limit = opts.limit || 50;

  // Prefer API-side lineage merging so a #2/#3 continuation with zero physical
  // child rows still renders as one logical chat. Older API servers ignore the
  // flag, so fall back to the client-side parent walk below.
  try {
    const data = await _fetchMessagesForSession(sessionId, limit, 0, true);
    if (data.lineage) {
      return { items: data.items || [], total: data.total || 0, lineage: data.lineage };
    }
  } catch (e) {
    // Fall back to client-side lineage traversal.
  }

  const lineage = await getSessionLineage(sessionId);
  const seenMessages = new Set();
  const merged = [];
  let total = 0;

  for (const session of lineage) {
    const sid = session.id || session.session_id;
    if (!sid) continue;
    try {
      const data = await _fetchMessagesForSession(sid, limit, 0);
      total += data.total || 0;
      for (const msg of data.items) {
        const key = msg.id != null ? String(msg.id) : sid + ":" + msg.role + ":" + msg.timestamp + ":" + String(msg.content).slice(0, 80);
        if (seenMessages.has(key)) continue;
        seenMessages.add(key);
        merged.push(msg);
      }
    } catch (e) {
      // If one parent fetch fails, keep rendering the rest of the chain.
    }
  }

  // Preserve the previous UI contract: initial load renders the latest N
  // messages, now across the whole compression lineage instead of only the
  // physical child session. Rendering every parent segment would be brutal on
  // iPad-sized screens once a chat reaches #10+.
  const visible = merged.slice(-limit);
  return { items: visible, total, lineage };
}

// ============================================================================
// renderMessages — Single unified DOM builder
// Replaces loadMessages/resume.js/stream-restore.js scattered DOM building.
// Signature: renderMessages(msgs, { clear, append, streamingState })
// ============================================================================
// One turn reads as its final answer; tool runs and interim narration before it
// fold into a single "作業の記録" row (the official Desktop's collapsed tool runs).
function renderTranscript(msgs) {
  const output = [];
  let activity = [];
  function flushActivity() {
    if (!activity.length) return;
    const calls = activity.reduce((n, m) => n + (m.tool_calls?.length || 0), 0);
    output.push('<div class="message-wrap assistant"><div class="message assistant">' +
      '<div class="prompt-glyph" aria-hidden="true">┊</div><div class="content">' +
      renderActivityGroup(activity.map(renderMessage).join(''), '作業の記録', (calls || activity.length) + '件', true) +
      '</div></div></div>');
    activity = [];
  }
  const hasText = m => m.role === 'assistant' && extractContentText(m.content).trim();
  let final = -1;
  msgs.forEach((message, i) => {
    if (message.role === 'user' || i === 0) {
      final = -1;
      for (let j = message.role === 'user' ? i + 1 : i; j < msgs.length && msgs[j].role !== 'user'; j++) {
        if (hasText(msgs[j])) final = j;
      }
    }
    const answers = storedAnswers(message);
    if (answers) {
      flushActivity();
      output.push('<div class="message-wrap assistant"><div class="message assistant"><div class="prompt-glyph" aria-hidden="true">┊</div>' +
        '<div class="content">' + renderAnswers(answers) + '</div></div></div>');
    } else if (message.role === 'user' || i === final) { flushActivity(); output.push(renderMessage(message)); }
    else activity.push(message);
  });
  flushActivity();
  return output.join('');
}

// Work rows by the user message they follow, so a refresh keeps the ones the reader opened.
function openGroups(chatEl) {
  let after = '';
  return [...chatEl.children].flatMap(wrap => {
    if (wrap.matches('.user, .run-notice')) after = wrap.dataset.msgId || '';
    const group = wrap.querySelector('.history-activity');
    return group ? [[after, group]] : [];
  });
}

export function renderMessages(msgs, opts = {}) {
  const { clear = true, append = false, streamingState = null, preserveScroll = false } = opts;
  const chatEl = $("chat-messages");
  if (!chatEl) return;
  const scrollTop = chatEl.scrollTop;
  const follow = !preserveScroll || chatEl.scrollHeight - scrollTop - chatEl.clientHeight < 100;
  const opened = preserveScroll ? openGroups(chatEl).filter(([, group]) => group.open).map(([key]) => key) : [];

  if (clear && !append) {
    chatEl.innerHTML = "";
  }

  if (!msgs || !msgs.length) {
    if (clear && !append) {
      chatEl.innerHTML = '<div class="empty-state">Start a conversation</div>';
    }
    return;
  }

  const html = renderTranscript(msgs);

  if (append) {
    chatEl.insertAdjacentHTML('beforeend', html);
  } else {
    chatEl.innerHTML = html;
  }

  for (const [key, group] of openGroups(chatEl)) if (opened.includes(key)) group.open = true;
  applyHighlight(chatEl);
  if (follow) scrollToBottom();
  else chatEl.scrollTop = scrollTop;
}

export async function loadMessages(opts = {}) {
  const sessionId = opts.sessionId || state.activeSessionId;
  if (!sessionId) return;
  const ps = _getPaginationState(sessionId);
  const request = ++_loadRequest;
  try {
    const data = await loadLineageMessages(sessionId, { limit: 50 });
    if (request !== _loadRequest || (opts.skipIfStreaming && state.streamingSessions.has(sessionId))) return;
    const msgs = data.items || [];

    // Do not let a slow response from a previous session wipe the current DOM.
    // Most explicit sessionId callers are still rendering the active session;
    // allow inactive rendering only when a caller opts in deliberately.
    if (!opts.renderEvenIfInactive && sessionId !== state.activeSessionId) return;

    ps.offset = 0;
    ps.total = data.total || 0;
    ps.hasMore = (data.total || 0) > msgs.length;
    ps.isLoading = false;

    const session = state.sessions.find(s => s.id === sessionId);
    const titleEl = $("chat-title");
    if (titleEl) titleEl.textContent = session?.title || "New chat";

    renderMessages(msgs, { clear: true, preserveScroll: opts.preserveScroll });
    document.dispatchEvent(new CustomEvent('transcript-rendered', { detail: { sessionId } }));
  } catch (e) {
    console.error("Failed to load messages:", e);
  }
}

// Resolves true only when older rows were added, so callers can page until a target appears.
export async function loadOlderMessages() {
  if (!state.activeSessionId) return false;
  const ps = _getPaginationState(state.activeSessionId);
  const sessionId = state.activeSessionId;
  const request = _loadRequest;
  if (ps.isLoading || !ps.hasMore) return false;
  ps.isLoading = true;

  const el = $('chat-messages');
  const oldScrollHeight = el.scrollHeight;

  try {
    const nextOffset = ps.offset + 50;
    // Page the merged compression lineage, matching the first page from loadLineageMessages.
    const url = "/sessions/" + sessionId + "/messages?limit=50&offset=" + nextOffset + "&order=desc&include_lineage=true";
    const data = await api("GET", url);
    if (request !== _loadRequest || sessionId !== state.activeSessionId) return false;
    const msgs = data.items || [];
    if (!msgs.length) {
      ps.hasMore = false;
      ps.isLoading = false;
      return false;
    }

    // Reverse to chronological order
    msgs.reverse();

    // Prepend older messages to the top
    const html = renderTranscript(msgs);
    el.insertAdjacentHTML('afterbegin', html);
    applyHighlight(el);

    // Maintain scroll position so user stays at same visual spot
    const newScrollHeight = el.scrollHeight;
    el.scrollTop = newScrollHeight - oldScrollHeight;

    ps.offset = nextOffset;
    ps.hasMore = msgs.length === 50;
    document.dispatchEvent(new CustomEvent('transcript-rendered', { detail: { sessionId, older: true } }));
    return true;
  } catch (e) {
    console.error("Failed to load older messages:", e);
    return false;
  } finally {
    ps.isLoading = false;
  }
}

// Scroll to a stored message, paging older history in until it is rendered.
export async function jumpToMessage(messageId) {
  const sessionId = state.activeSessionId;
  const chat = $("chat-messages");
  const find = () => chat.querySelector('[data-msg-id="' + CSS.escape(String(messageId)) + '"]');
  const ps = _getPaginationState(sessionId);
  let el = find();
  let reloaded = false;
  while (!el && sessionId === state.activeSessionId) {
    if (ps.isLoading) await new Promise(resolve => setTimeout(resolve, 100));
    else if (!(ps.hasMore && await loadOlderMessages())) {
      // Rows rendered live carry no id until the history is reloaded; never reload over a live stream.
      if (reloaded || state.streamingSessions.has(sessionId)) break;
      reloaded = true;
      await loadMessages({ sessionId });
    }
    el = find();
  }
  if (!el) return false;
  for (let d = el.closest("details"); d; d = d.parentElement?.closest("details")) d.open = true;
  // Start, not center: a long reply would otherwise open mid-text.
  el.scrollIntoView({ block: "start" });
  el.classList.remove("message-flash");
  void el.offsetWidth;
  el.classList.add("message-flash");
  return true;
}

export function scrollToBottom() {
  const el = $('chat-messages');
  if (!el) return;
  const request = _loadRequest;
  const top = el.scrollTop;
  requestAnimationFrame(() => {
    if (request === _loadRequest && Math.abs(el.scrollTop - top) < 2) el.scrollTop = el.scrollHeight;
  });
  // Late image loads may follow the tail, but never pull a reader away from history.
  const followImage = () => {
    if (request === _loadRequest && el.scrollHeight - el.scrollTop - el.clientHeight < 100) {
      el.scrollTop = el.scrollHeight;
    }
  };
  el.querySelectorAll('img').forEach(img => {
    if (!img.complete) {
      img.addEventListener('load', followImage, { once: true });
      img.addEventListener('error', followImage, { once: true });
    }
  });
}

export function renderMessage(m) {
  const role = m.role || "assistant";
  if (role === "user" && m.display_kind === "process_complete") return renderNotice(m);
  let content = extractContentText(m.content);
  if (role === "user") content = content.replace(STEER_RE, "$1").replace(WORKTREE_NOTE_RE, "");
  const stored = role === "user" ? splitStoredImages(content) : null;
  if (stored) content = stored.text;
  const glyph = role === "user" ? "❯" : role === "tool" ? "┊" : "┊";
  const cls = role === "tool" ? "assistant" : role;

  // Build stream-area for unified rendering (tool calls + content in chronological order)
  let streamAreaChildren = role === "assistant" ? renderReasoningDetails(m.reasoning || m.reasoning_content || "") : "";

  // For assistant messages: render tool_calls and content in stream-area
  if (role === "assistant" && m.tool_calls && m.tool_calls.length) {
    for (const tc of m.tool_calls) {
      const fn = tc.function || {};
      const name = fn.name || tc.name || "";
      if (!name) continue;  // skip empty tool cards
      const args = fn.arguments || tc.arguments || tc.args || {};
      const argsPreview = typeof args === "string" ? args : (args && Object.keys(args).length > 0 ? JSON.stringify(args, null, 2).substring(0, 200) : '');
      streamAreaChildren +=
        '<div class="tool-card completed">' +
        '<div class="tool-header">' +
        '<span class="tool-icon">&#10003;</span>' +
        '<span class="tool-name">' + escapeHtml(name) + "</span>" +
        '<span class="tool-status">完了</span>' +
        "</div>" +
        '<div class="tool-preview">' + escapeHtml(argsPreview.substring(0, 200)) + "</div>" +
        renderEditDetails(name, args) +
        "</div>";
    }
  }

  if (role === "tool") {
    let resultPreview = "";
    try {
      const parsed = JSON.parse(content);
      resultPreview = JSON.stringify(parsed, null, 2).substring(0, 500);
    } catch (e) {
      resultPreview = content;
    }
    streamAreaChildren +=
      '<div class="tool-card completed">' +
      '<div class="tool-header">' +
      '<span class="tool-icon">&#10003;</span>' +
      '<span class="tool-name">' + escapeHtml(m.name || "tool result") + "</span>" +
      '<span class="tool-status">完了</span>' +
      "</div>" +
      '<details class="tool-result"><summary>結果を表示</summary>' +
      '<pre><code>' + escapeHtml(resultPreview) + (resultPreview.length >= 500 ? "..." : "") +
      "</code></pre></details>" +
      "</div>";
  }

  // Content text block (for assistant/user, not tool)
  if (content && content.trim() && role !== "tool") {
    streamAreaChildren += '<div class="text-block text-area" data-active="false">' +
      '<span class="text-accumulator" style="display:none">' + escapeHtml(content) + '</span>' +
      '<div class="text-visible">' + formatMarkdown(content) + "</div></div>";
  }

  // Wrap in stream-area if we have children
  let htmlContent = streamAreaChildren ? '<div class="stream-area">' + streamAreaChildren + '</div>' : '';

  let attachmentHtml = "";
  if (role === "user" && m.attachments && m.attachments.length) {
    attachmentHtml =
      '<div class="attachments-preview">' +
      m.attachments
        .map(a => {
          if (a.contentType && a.contentType.startsWith("image/") && a.base64) {
            return (
              '<img src="data:' +
              a.contentType +
              ";base64," +
              a.base64 +
              '" style="max-width:200px;max-height:200px;border-radius:4px;margin-top:4px;">'
            );
          }
          return '<div class="attachment-file">[file] ' + escapeHtml(a.name || "file") + "</div>";
        })
        .join("") +
      "</div>";
  } else if (stored && (stored.images.length || stored.missing)) {
    attachmentHtml =
      '<div class="attachments-preview">' +
      stored.images
        .map(name => '<img src="/api/images/' + name + '" loading="lazy" style="max-width:200px;max-height:200px;border-radius:4px;margin-top:4px;">')
        .join("") +
      (stored.missing ? '<div class="attachment-file">画像（保存されていません）</div>' : "") +
      "</div>";
  }

  // Assistant message actions
  let actionButtonsHtml = "";
  if (role === "assistant" && content && content.trim()) {
    const idAttr = m.id != null ? ' data-message-id="' + escapeHtml(String(m.id)) + '"' : '';
    const rewindButtonHtml = m.id != null && !(m.tool_calls && m.tool_calls.length)
      ? '<button class="rewind-btn" title="ここまで巻き戻す" aria-label="ここまで巻き戻す"' + idAttr + '>' +
        '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">' +
        '<path d="M3 12a9 9 0 1 0 3-6.7"></path><path d="M3 4v8h8"></path>' +
        '</svg></button>' +
        '<button class="rewind-btn fork-btn" title="ここから分岐" aria-label="ここから分岐"' + idAttr + '>' +
        '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">' +
        '<circle cx="6" cy="5" r="2"></circle><circle cx="6" cy="19" r="2"></circle><circle cx="18" cy="8" r="2"></circle>' +
        '<path d="M6 7v10"></path><path d="M18 10c0 4-6 3-12 7"></path>' +
        '</svg></button>'
      : '';
    const pinned = m.id != null && !!pinsOf(chatKey(state.activeSessionId))[m.id];
    const pinButtonHtml = m.id != null
      ? '<button class="pin-btn' + (pinned ? ' pinned' : '') + '" title="ピン留め" aria-label="ピン留め" aria-pressed="' + pinned + '"' + idAttr + '>' +
        '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
        '<path d="M12 17v5"></path><path d="M9 10.8V4h6v6.8l3 3.2v2H6v-2z"></path>' +
        '</svg></button>'
      : '';
    actionButtonsHtml = '<div class="message-actions">' +
      '<button class="copy-btn" title="Copy markdown" data-copy-content="">' +
      '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">' +
      '<rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect>' +
      '<path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path>' +
      '</svg></button>' + pinButtonHtml + rewindButtonHtml + '</div>';
  }

  return (
    '<div class="message-wrap ' +
    cls +
    '"' + (m.id != null ? ' data-msg-id="' + escapeHtml(String(m.id)) + '"' : '') + '><div class="message ' +
    cls +
    '">' +
    '<div class="prompt-glyph">' +
    glyph +
    "</div>" +
    '<div class="content">' +
    htmlContent +
    attachmentHtml +
    actionButtonsHtml +
    "</div>" +
    "</div></div>"
  );
}
