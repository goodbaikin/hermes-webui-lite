// ============================================================================
// STREAM-RESTORE — ストリーミング状態からDOMを復元する共通ヘルパー
// ============================================================================
import { appendReasoningDelta, appendToolArgumentsDelta, appendToolBlock, appendNote, appendSteerNote, findRunningToolCard, completeToolCard, resetToolHud } from 'stream-ui';
import { answersOf, renderAnswers, renderMessage, renderNotice } from 'messages';
import { escapeHtml, formatMarkdown } from 'utils';

/**
 * Build a fresh text-block with accumulator + visible structure.
 * This matches what onChunk expects in input.js / resume.js.
 */
export function createTextBlock(text) {
  const block = document.createElement('div');
  block.className = 'text-block text-area';
  block.dataset.active = 'true';
  const acc = document.createElement('span');
  acc.className = 'text-accumulator';
  acc.style.display = 'none';
  acc.textContent = text;  // textContent avoids HTML escaping issues
  const vis = document.createElement('div');
  vis.className = 'text-visible';
  vis.innerHTML = formatMarkdown(text);
  block.appendChild(acc);
  block.appendChild(vis);
  return block;
}

/**
 * Restore streaming DOM from server-side stream_state.
 * Returns { msgId, contentElId } for restartStream.
 */
export function restoreStreamingDOM(chatEl, streamState) {
  const follow = chatEl.scrollHeight - chatEl.scrollTop - chatEl.clientHeight < 100;
  // 1. Render user message ONLY if not already present in DOM
  if (streamState.user_message) {
    const userText = streamState.user_message;
    const snippet = userText.substring(0, Math.min(userText.length, 50));
    const existingUser = Array.from(chatEl.querySelectorAll('.message-wrap.user')).find(
      el => el.textContent.includes(snippet)
    );
    if (!existingUser) {
      const userHtml = renderMessage({ role: 'user', content: streamState.user_message });
      chatEl.insertAdjacentHTML('beforeend', userHtml);
    }
  }

  // A turn started by background results: its row is missing while the history does not hold it yet.
  if (streamState.notice && !chatEl.querySelector(':scope > .run-notice:last-child, :scope > .run-notice + [data-streaming="true"]')) {
    chatEl.insertAdjacentHTML('beforeend', renderNotice({ display_metadata: { display_text: streamState.notice } }));
  }

  // 2. Create assistant placeholder — reuse existing if present, but rebuild content
  const existingStreaming = chatEl.querySelector('.message-wrap.assistant[data-streaming="true"]');
  let msgId, contentElId;
  if (existingStreaming) {
    msgId = existingStreaming.id;
    contentElId = msgId + '-content';
    const existingContent = document.getElementById(contentElId);
    if (existingContent) {
      // Clear existing stream-area to rebuild from server state (avoid stale content)
      const area = existingContent.querySelector('.stream-area');
      if (area) {
        area.innerHTML = '<div class="face-ticker"><span class="face-glyph">⚕</span><span class="face-verb">thinking…</span></div>';
        resetToolHud();
      }
    }
  } else {
    msgId = 'msg-' + Date.now();
    contentElId = msgId + '-content';
    chatEl.insertAdjacentHTML('beforeend',
      '<div class="message-wrap assistant" id="' + msgId + '" data-streaming="true">' +
        '<div class="message assistant"><div class="prompt-glyph">┊</div>' +
        '<div class="content" id="' + contentElId + '" data-streaming="true">' +
          '<div class="stream-area">' +
            '<div class="face-ticker"><span class="face-glyph">⚕</span><span class="face-verb">thinking…</span></div>' +
          '</div>' +
        '</div></div></div>'
    );
  }

  const contentEl = document.getElementById(contentElId);
  if (!contentEl) return { msgId, contentElId };
  document.dispatchEvent(new CustomEvent('run-restored', { detail: { items: streamState.stream_items } }));

  const area = contentEl.querySelector('.stream-area');
  if (!area) return { msgId, contentElId };

  // 3. Rebuild from stream_items (chronological)
  let currentText = '';

  function flushText() {
    if (currentText) {
      area.appendChild(createTextBlock(currentText));
      currentText = '';
    }
  }

  // Track which tool cards have been consumed to avoid matching the same card twice
  const _usedToolCardIdx = new Set();

  function findToolCard(item) {
    if (!streamState.tool_cards || !streamState.tool_cards.length) return null;
    // Prefer tool_call_id match when available
    if (item.tool_call_id) {
      const idx = streamState.tool_cards.findIndex(t => t.tool_call_id === item.tool_call_id);
      if (idx !== -1) {
        _usedToolCardIdx.add(idx);
        return streamState.tool_cards[idx];
      }
    }
    // Fallback: match by tool_name, skipping already-used cards
    const idx = streamState.tool_cards.findIndex((t, i) =>
      t.tool_name === item.tool_name && !_usedToolCardIdx.has(i)
    );
    if (idx !== -1) {
      _usedToolCardIdx.add(idx);
      return streamState.tool_cards[idx];
    }
    return null;
  }

  if (streamState.stream_items && streamState.stream_items.length) {
    for (const item of streamState.stream_items) {
      if (item.type === 'text') {
        currentText += item.content || '';
      } else if (item.type === 'reasoning') {
        flushText();
        appendReasoningDelta(contentEl, item.content);
      } else if (item.type === 'tool_arguments') {
        flushText();
        appendToolArgumentsDelta(contentEl, { ...item, delta: item.content });
      } else if (item.type === 'steer' && item.event === 'delivered') {
        flushText();
        appendSteerNote(contentEl, item.text);
      } else if (item.type === 'question') {
        flushText();
        appendNote(contentEl, renderAnswers(answersOf(item)));
      } else if (item.type === 'tool') {
        if (item.event === 'started') {
          flushText();
          const tc = findToolCard(item);
          if (tc && tc.tool_name) {
            appendToolBlock(contentEl, tc.tool_name, tc.preview, tc.args, tc.tool_call_id);
          } else if (item.tool_name) {
            appendToolBlock(contentEl, item.tool_name, '', {}, item.tool_call_id);
          }
        } else if (item.event === 'completed') {
          const tc = findToolCard(item);
          const card = findRunningToolCard(contentEl, item.tool_name, item.tool_call_id);
          if (card && tc) completeToolCard(card, tc.result_preview || '');
        }
      }
    }
  } else {
    // Fallback: partial_response
    const text = streamState.partial_response || '';
    if (text) currentText = text;
  }
  flushText();

  // 4. Fallback: tool_cards without stream_items
  if ((!streamState.stream_items || !streamState.stream_items.length) && streamState.tool_cards && streamState.tool_cards.length) {
    for (const tc of streamState.tool_cards) {
      if (!tc.tool_name) continue;
      appendToolBlock(contentEl, tc.tool_name, tc.preview, tc.args, tc.tool_call_id);
      if (tc.completed) {
        const card = findRunningToolCard(contentEl, tc.tool_name, tc.tool_call_id);
        if (card) completeToolCard(card, tc.result_preview || '');
      }
    }
  }

  // 5. Ensure one active text block exists for live delta to land in
  // Also ensure face-ticker is at the bottom
  const existingBlocks = area.querySelectorAll('.text-block');
  if (existingBlocks.length === 0) {
    area.appendChild(createTextBlock(''));
  } else {
    // Mark last block as active so onChunk can find it
    const last = existingBlocks[existingBlocks.length - 1];
    last.dataset.active = area.lastElementChild === last ? 'true' : 'false';
    // Ensure accumulator exists
    if (!last.querySelector('.text-accumulator')) {
      const visible = last.querySelector('.text-visible');
      const text = visible ? visible.textContent : '';
      const html = visible ? visible.innerHTML : '';
      last.innerHTML =
        '<span class="text-accumulator" style="display:none">' + escapeHtml(text) + '</span>' +
        '<div class="text-visible">' + html + '</div>';
    }
  }

  // Move face-ticker to bottom after all restoration
  const ft = area.querySelector('.face-ticker');
  if (ft) area.appendChild(ft);

  if (follow) {
    requestAnimationFrame(() => {
      chatEl.scrollTop = chatEl.scrollHeight;
    });
  }

  return { msgId, contentElId };
}
