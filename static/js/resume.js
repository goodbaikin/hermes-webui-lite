// ============================================================================
// RESUME — ストリーミング中断復帰（関数群）
// app.js の DOMContentLoaded からのみ呼ばれる。
// pageshow は bfcache 復帰専用。
// ============================================================================
import { createStreamTextRenderer, appendReasoningDelta, appendToolArgumentsDelta, getActiveTextBlock, appendToolBlock, findRunningToolCard, updateToolCard, completeToolCard, finalizeAllThinkingBubbles, completeAllToolCards, hideTypingIndicator, deactivateTextBlock, finalizeThinkingBubble, resetToolHud } from 'stream-ui';
import { restoreStreamingDOM, createTextBlock } from 'stream-restore';
import { loadMessages } from 'messages';
import { api } from 'api';
import { state } from 'store';
import { escapeHtml, formatMarkdown, applyHighlight } from 'utils';
import { streamClient } from 'stream';
import { storage } from 'storage';

// ============================================================================
// Public: app.js の DOMContentLoaded から呼ばれる
// ============================================================================
export async function resumeInit() {
  if (document.body.classList.contains('split-pane-mode') &&
      new URLSearchParams(location.search).get('landing') === '1') return;
  const activeSessionId = location.hash.substring(1) || localStorage.getItem('activeSessionId');
  if (!activeSessionId) return;

  // 既にこのセッションのストリーミングが復元済みなら何もしない
  if (state.streamingSessions.has(activeSessionId)) return;

  // サーバー側のストリーミング状態を確認
  try {
    const streamState = await api('GET', '/sessions/' + activeSessionId + '/stream-state');
    if (state.activeSessionId !== activeSessionId || state.streamingSessions.has(activeSessionId)) return;
    if (streamState && streamState.is_streaming) {
      await _restoreFromServerState(activeSessionId, streamState);
      return;
    }
  } catch (e) {
    // Ignore
  }

  // フォールバック: localStorageの状態で復元
  const saved = storage.loadStreamingState();
  if (!saved) {
    // DOMが空ならloadMessagesを呼ぶ（app.jsのsubscribeで処理）
    return;
  }

  const { sessionId, msgId, partialText, timestamp } = saved;
  const ageMs = Date.now() - (timestamp || 0);

  // 30分以上前の状態は復元しない
  if (ageMs > 30 * 60 * 1000) {
    storage.clearStreamingState();
    return;
  }

  // セッションが有効か確認
  try {
    const session = await api('GET', '/sessions/' + sessionId);
    if (!session || !session.id) {
      storage.clearStreamingState();
      return;
    }
  } catch (e) {
    storage.clearStreamingState();
    return;
  }

  // セッションを復元
  state.dispatch({ type: 'SET_ACTIVE_SESSION', payload: sessionId });
  if (!document.body.classList.contains('split-pane-mode')) {
    localStorage.setItem('activeSessionId', sessionId);
  }
  history.replaceState(null, '', '#' + sessionId);

  // 不完全なメッセージがあれば復元表示
  const msgEl = document.getElementById(msgId);
  if (msgEl) {
    state.dispatch({ type: 'STREAMING_START', payload: { sessionId, msgId } });
  } else {
    _restoreMessageDOM(sessionId, msgId, partialText);
  }
}

// ============================================================================
// bfcache 復帰用（pageshow）
// ============================================================================
export function resumeFromBFCache() {
  // bfcache から復帰した場合、ストリーミング状態を確認して再開
  const activeSessionId = state.activeSessionId;
  if (!activeSessionId) return;

  // 既に store に streaming 状態があれば何もしない
  if (state.streamingSessions.has(activeSessionId)) return;

  // サーバーに問い合わせて復元が必要か確認
  api('GET', '/sessions/' + activeSessionId + '/stream-state')
    .then(streamState => {
      if (state.activeSessionId !== activeSessionId || state.streamingSessions.has(activeSessionId)) return;
      if (streamState && streamState.is_streaming) {
        _restoreFromServerState(activeSessionId, streamState);
      }
    })
    .catch(() => {});
}

// ============================================================================
// Internal helpers
// ============================================================================

async function _restoreFromServerState(sessionId, streamState) {
  state.dispatch({ type: 'SET_ACTIVE_SESSION', payload: sessionId });
  if (!document.body.classList.contains('split-pane-mode')) {
    localStorage.setItem('activeSessionId', sessionId);
  }
  history.replaceState(null, '', '#' + sessionId);

  const chatEl = document.getElementById('chat-messages');
  if (!chatEl) return;

  // 過去のメッセージを先に読み込む（圧縮 continuation の親も含める）
  try {
    const hasStreamingDom = chatEl.querySelector('[data-streaming="true"]') !== null;
    if (!hasStreamingDom) {
      await loadMessages({ sessionId });
    }
  } catch (e) {
    // 過去メッセージ取得失敗 → 無視して続行
  }

  // A local send may have started while history was loading.
  if (state.activeSessionId !== sessionId || state.streamingSessions.has(sessionId)) return;
  const { msgId } = restoreStreamingDOM(chatEl, streamState);

  // ストリーミング状態を設定
  state.dispatch({ type: 'STREAMING_START', payload: { sessionId, msgId } });

  // WebSocket で差分同期を開始
  const lastOffset = streamState.last_offset || 0;
  restartStream(sessionId, msgId, streamState.partial_response || '', lastOffset);
}

function _restoreMessageDOM(sessionId, msgId, partialText) {
  const chatEl = document.getElementById('chat-messages');
  if (!chatEl) return;

  const contentElId = msgId + '-content';

  const msgWrap = document.createElement('div');
  msgWrap.className = 'message-wrap assistant';
  msgWrap.id = msgId;
  msgWrap.dataset.streaming = 'true';
  msgWrap.innerHTML =
    '<div class="message assistant"><div class="prompt-glyph">┊</div>' +
    '<div class="content" id="' + contentElId + '" data-streaming="true">' +
      '<div class="stream-area"></div>' +
    '</div></div>';
  chatEl.appendChild(msgWrap);

  const contentEl = document.getElementById(contentElId);
  if (contentEl) {
    const area = contentEl.querySelector('.stream-area');
    if (area) {
      area.appendChild(createTextBlock(partialText || ''));
    }
  }

  state.dispatch({ type: 'SET_ACTIVE_SESSION', payload: sessionId });
  state.dispatch({ type: 'STREAMING_START', payload: { sessionId, msgId } });
}

export function saveCurrentState() {
  if (state.isStreaming && state.activeSessionId && state.currentMsgId) {
    const contentEl = document.getElementById(state.currentMsgId + '-content');
    const accumulator = contentEl?.querySelector('.text-accumulator');
    const partialText = accumulator?.textContent || '';
    storage.saveStreamingState(state.activeSessionId, state.currentMsgId, partialText);
  }
}

export function restartStream(sessionId, msgId, partialText, sinceOffset) {
  if (!sessionId) return;

  state.dispatch({ type: 'SET_ACTIVE_SESSION', payload: sessionId });
  state.dispatch({ type: 'STREAMING_START', payload: { sessionId, msgId } });

  let fullResponse = partialText || '';
  const contentElId = msgId + '-content';
  const textRenderer = createStreamTextRenderer(document.getElementById('chat-messages'));

  const callbacks = {
    onChunk: function(response) {
      const delta = response;
      fullResponse += delta;

      const contentEl = document.getElementById(contentElId);
      if (contentEl && delta) {
        const block = getActiveTextBlock(contentEl);
        let accumulator = block.querySelector('.text-accumulator');
        if (!accumulator) {
          accumulator = document.createElement('span');
          accumulator.className = 'text-accumulator';
          accumulator.style.display = 'none';
          block.appendChild(accumulator);
        }
        accumulator.textContent += delta;
        let visibleDiv = block.querySelector('.text-visible');
        if (!visibleDiv) {
          visibleDiv = document.createElement('div');
          visibleDiv.className = 'text-visible';
          block.appendChild(visibleDiv);
        }
        textRenderer.queue(block);
      }
    },
    onThinking: function(content) {
      textRenderer.flush();
      const contentEl = document.getElementById(contentElId);
      if (contentEl) appendReasoningDelta(contentEl, content);
    },
    onToolArguments: function(ev) {
      textRenderer.flush();
      const contentEl = document.getElementById(contentElId);
      if (contentEl) appendToolArgumentsDelta(contentEl, ev);
    },
    onToolStarted: function(ev) {
      textRenderer.flush();
      const contentEl = document.getElementById(contentElId);
      if (!contentEl) return;
      appendToolBlock(contentEl, ev.toolName, ev.preview, ev.args, ev.toolCallId);
      const chatEl = document.getElementById('chat-messages');
      if (chatEl) {
        const isNearBottom = chatEl.scrollHeight - chatEl.scrollTop - chatEl.clientHeight < 100;
        if (isNearBottom) chatEl.scrollTop = chatEl.scrollHeight;
      }
    },
    onToolProgress: function(ev) {
      const contentEl = document.getElementById(contentElId);
      if (!contentEl) return;
      const card = findRunningToolCard(contentEl, ev.toolName, ev.toolCallId);
      if (card) updateToolCard(card, ev.preview, ev.args);
      const chatEl = document.getElementById('chat-messages');
      if (chatEl) {
        const isNearBottom = chatEl.scrollHeight - chatEl.scrollTop - chatEl.clientHeight < 100;
        if (isNearBottom) chatEl.scrollTop = chatEl.scrollHeight;
      }
    },
    onToolCompleted: function(ev) {
      const contentEl = document.getElementById(contentElId);
      if (!contentEl) return;
      const card = findRunningToolCard(contentEl, ev.toolName, ev.toolCallId);
      if (card) completeToolCard(card, ev.resultPreview);
      const chatEl = document.getElementById('chat-messages');
      if (chatEl) {
        const isNearBottom = chatEl.scrollHeight - chatEl.scrollTop - chatEl.clientHeight < 100;
        if (isNearBottom) chatEl.scrollTop = chatEl.scrollHeight;
      }
    },
    onSyncDone: function() {},
    onDone: function() {
      textRenderer.flush();
      state.dispatch({ type: 'STREAMING_END', payload: { sessionId } });
      document.dispatchEvent(new CustomEvent('stream-finished'));
      const contentEl = document.getElementById(contentElId);
      if (contentEl) {
        hideTypingIndicator(contentEl);
        finalizeAllThinkingBubbles(contentEl);
        completeAllToolCards(contentEl);
        resetToolHud();
        deactivateTextBlock(contentEl);
        const msgWrap = document.getElementById(msgId);
        if (msgWrap) msgWrap.removeAttribute('data-streaming');
      }
      document.querySelectorAll('.session-streaming').forEach(el => el.remove());
      storage.clearStreamingState();
      document.dispatchEvent(new CustomEvent('sessions-need-refresh'));
    },
    onError: function(err) {
      textRenderer.flush();
      state.dispatch({ type: 'STREAMING_END', payload: { sessionId } });
      document.querySelectorAll('.session-streaming').forEach(el => el.remove());
      resetToolHud();
      const contentEl = document.getElementById(contentElId);
      if (contentEl) {
        completeAllToolCards(contentEl, true);
        const block = getActiveTextBlock(contentEl);
        block.innerHTML = '<span style="color:#ff6b6b">Error: ' + escapeHtml(err.message || String(err)) + '</span>';
        finalizeThinkingBubble(contentEl);
        deactivateTextBlock(contentEl);
        const msgWrap = document.getElementById(msgId);
        if (msgWrap) msgWrap.removeAttribute('data-streaming');
      }
      storage.clearStreamingState();
    }
  };

  // WebSocket で差分同期開始
  if (typeof streamClient !== 'undefined' && streamClient.startStream) {
    streamClient.startStream(sessionId, null, null, callbacks, sinceOffset);
  }
}
