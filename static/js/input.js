// ============================================================================
// INPUT, ATTACHMENTS & SEND
// ============================================================================
import { createStreamTextRenderer, appendReasoningDelta, appendToolArgumentsDelta, getActiveTextBlock, appendToolBlock, findRunningToolCard, updateToolCard, completeToolCard, finalizeAllThinkingBubbles, completeAllToolCards, hideTypingIndicator, deactivateTextBlock, finalizeThinkingBubble, resetToolHud, showTypingIndicator } from 'stream-ui';
import { updateContext as updateStatusContext } from 'statusbar';
import { getCurrentProfile } from 'profile-picker';
import { getCurrentSessionModelSelection } from 'session-model-picker';
import { renderMessage } from 'messages';
import { showConnectionError } from 'utils';
import { giveBack, sendSteer } from 'steer';
import { childRunning, stopChild } from 'child-chat';

export function handleKeydown(e) {
  // Enter that confirms an IME conversion is not a send (Safari reports it only as key code 229).
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
    e.preventDefault();
    sendMessage();
  }
}

export function handleFiles(files) {
  const newAttachments = state.attachments.slice();
  let pending = files.length;
  for (const file of files) {
    const reader = new FileReader();
    reader.onload = function(e) {
      newAttachments.push({
        name: file.name,
        contentType: file.type,
        base64: e.target.result.split(',')[1]
      });
      pending--;
      if (pending === 0) {
        state.dispatch({ type: 'SET_ATTACHMENTS', payload: newAttachments });
        renderAttachments();
        updateSendButton('chat');
      }
    };
    reader.readAsDataURL(file);
  }
  $('upload-input').value = '';
}

export function renderAttachments() {
  // Chat input attachments
  const el = $('attachments');
  if (el) {
    if (!state.attachments.length) { el.innerHTML = ''; }
    else {
      el.innerHTML = state.attachments.map((a, i) =>
        '<div class="attachment" data-idx="' + i + '">' +
          '<span>[file] ' + escapeHtml(a.name) + '</span>' +
          '<span class="remove">[x]</span>' +
        '</div>'
      ).join('');
      el.querySelectorAll('.attachment').forEach(item => {
        const removeBtn = item.querySelector('.remove');
        if (removeBtn) {
          removeBtn.addEventListener('click', function() {
            const idx = parseInt(item.dataset.idx, 10);
            removeAttachment(idx);
          });
        }
      });
    }
  }

  // Landing attachments
  const landingEl = document.getElementById('landing-attachments');
  if (landingEl) {
    if (!state.attachments.length) { landingEl.innerHTML = ''; }
    else {
      landingEl.innerHTML = state.attachments.map((a, i) =>
        '<div class="attachment" data-idx="' + i + '">' +
          '<span>[file] ' + escapeHtml(a.name) + '</span>' +
          '<span class="remove">[x]</span>' +
        '</div>'
      ).join('');
      landingEl.querySelectorAll('.attachment').forEach(item => {
        const removeBtn = item.querySelector('.remove');
        if (removeBtn) {
          removeBtn.addEventListener('click', function() {
            const idx = parseInt(item.dataset.idx, 10);
            removeAttachment(idx);
          });
        }
      });
    }
  }
}

export function removeAttachment(idx) {
  const newAttachments = state.attachments.slice();
  newAttachments.splice(idx, 1);
  state.dispatch({ type: 'SET_ATTACHMENTS', payload: newAttachments });
  renderAttachments();
  updateSendButton();
}

// A turn is running in this chat: its own, or a subagent run its parent started.
const isRunning = id => state.streamingSessions.has(id) || childRunning(id);

export function updateSendButton(context) {
  const input = context === 'landing' ? document.getElementById('landing-input') : $('chat-input');
  const btn = context === 'landing' ? document.getElementById('landing-send-btn') : $('send-btn');
  if (!btn || !input) return;
  const hasText = !!input.value.trim();
  const isActiveSessionStreaming = isRunning(state.activeSessionId);
  btn.setAttribute('aria-label', isActiveSessionStreaming ? '生成を停止' : '送信');
  btn.title = isActiveSessionStreaming ? '生成を停止' : '送信';
  btn.disabled = !hasText && state.attachments.length === 0 && !isActiveSessionStreaming;

  if (isActiveSessionStreaming) {
    btn.textContent = '■';
    btn.classList.add('stop-btn');
  } else {
    btn.textContent = '→';
    btn.classList.remove('stop-btn');
  }
  const steerBtn = $('steer-btn');
  if (context !== 'landing' && steerBtn) steerBtn.hidden = !(isActiveSessionStreaming && hasText);
}

// While an answer runs, the text goes to it instead of starting a new turn. The draft stays until it is taken.
async function steerFromInput() {
  const input = $('chat-input');
  const text = input.value.trim();
  if (!text) return;
  if (state.attachments.length || /^\/goal(?:\s|$)/i.test(text)) {
    showConnectionError((state.attachments.length ? 'ファイル' : '/goal ') + 'は返答が終わってから送ってください。');
    return;
  }
  const sessionId = state.activeSessionId;
  const draft = input.value;
  if (!await sendRunning(sessionId, text) || state.activeSessionId !== sessionId || input.value !== draft) return;
  input.value = '';
  resetInputHeight();
  storage.clearDraft(sessionId);
  updateSendButton('chat');
}

async function sendRunning(sessionId, text) {
  try {
    if (await sendSteer(sessionId, text)) return true;
    showConnectionError('返答がちょうど終わったため、届きませんでした。もう一度送ってください。');
  } catch (e) {
    showConnectionError('追加の指示を送れませんでした。');
  }
  return false;
}

// Send text that is not the composer's draft; resolves true once it was handed over.
export async function sendText(text) {
  const sessionId = state.activeSessionId;
  if (isRunning(sessionId)) return sendRunning(sessionId, text);
  await sendMessage({ sessionId, prompt: text });
  return state.streamingSessions.has(sessionId);
}

export function abortStreaming() {
  if (state.activeSessionId) {
    streamClient.abortStream(state.activeSessionId);
  }
  // Clear the send lock for this session so a new message can be sent immediately
  _sendLocks.delete(state.activeSessionId);
  state.dispatch({ type: 'STREAMING_END', payload: { sessionId: state.activeSessionId } });
  const lastAssistant = document.querySelector('#chat-messages > .message-wrap.assistant:last-child .content');
  if (lastAssistant) {
    completeAllToolCards(lastAssistant, true);
    const ft = lastAssistant.querySelector('.face-ticker');
    if (ft) { ft.style.display = 'none'; }
    const typing = lastAssistant.querySelector('.typing-indicator');
    if (typing) typing.style.display = 'none';
  }
  resetToolHud();
  // Notify app to refresh sessions
  document.dispatchEvent(new CustomEvent('sessions-need-refresh'));
}

export function onSendButtonClick() {
  if (childRunning(state.activeSessionId)) {
    stopChild(state.activeSessionId);
  } else if (state.streamingSessions.has(state.activeSessionId)) {
    abortStreaming();
  } else {
    sendMessage();
  }
}

export function resetInputHeight() {
  const input = $('chat-input');
  input.style.height = 'auto';
  input.style.height = '24px';
}

export function setLandingLoading(active) {
  let overlay = document.querySelector('.landing-loading-overlay');
  if (!overlay) {
    overlay = document.createElement('div');
    overlay.className = 'landing-loading-overlay';
    overlay.innerHTML = '<div class="spinner"></div><div class="loading-text">Starting chat...</div>';
    document.getElementById('landing-view').appendChild(overlay);
  }
  const btn = document.getElementById('landing-send-btn');
  const input = document.getElementById('landing-input');
  if (active) {
    overlay.classList.add('active');
    if (btn) btn.disabled = true;
    if (input) input.disabled = true;
  } else {
    overlay.classList.remove('active');
    if (btn) btn.disabled = false;
    if (input) input.disabled = false;
  }
}

export function onLandingSend() {
  const landingInput = document.getElementById('landing-input');
  if (!landingInput) return;
  if (_sendLocks.get('_new') || _sendLocks.get(state.activeSessionId) || state.streamingSessions.has(state.activeSessionId)) return;
  const text = landingInput.value.trim();
  if (!text && state.attachments.length === 0) return;
  $('chat-input').value = text;
  return sendMessage(); // Keep the landing draft until session/goal setup succeeds.
}

// ============================================================================
// STREAM CALLBACKS
// ============================================================================
function makeStreamCallbacks(chatEl, contentElId, msgId, sessionId) {
  let fullResponse = '';
  const textRenderer = createStreamTextRenderer(chatEl);

  return {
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
        // Keep raw text immediately available for copying/saving, but parse,
        // highlight and lay out at most once per animation frame.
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
      textRenderer.flush(); // Preserve text/tool ordering even within one frame.
      const contentEl = document.getElementById(contentElId);
      if (!contentEl) return;
      appendToolBlock(contentEl, ev.toolName, ev.preview, ev.args, ev.toolCallId);
      const isNearBottom = chatEl.scrollHeight - chatEl.scrollTop - chatEl.clientHeight < 100;
      if (isNearBottom) chatEl.scrollTop = chatEl.scrollHeight;
    },
    onToolProgress: function(ev) {
      const contentEl = document.getElementById(contentElId);
      if (!contentEl) return;
      const card = findRunningToolCard(contentEl, ev.toolName, ev.toolCallId);
      if (card) updateToolCard(card, ev.preview, ev.args);
      const isNearBottom = chatEl.scrollHeight - chatEl.scrollTop - chatEl.clientHeight < 100;
      if (isNearBottom) chatEl.scrollTop = chatEl.scrollHeight;
    },
    onToolCompleted: function(ev) {
      const contentEl = document.getElementById(contentElId);
      if (!contentEl) return;
      const card = findRunningToolCard(contentEl, ev.toolName, ev.toolCallId);
      if (card) {
        completeToolCard(card, ev.resultPreview);
      }
      const isNearBottom = chatEl.scrollHeight - chatEl.scrollTop - chatEl.clientHeight < 100;
      if (isNearBottom) chatEl.scrollTop = chatEl.scrollHeight;
    },
    onDone: function() {
      // Prevent duplicate processing — use captured sessionId instead of state.activeSessionId
      // to handle session switching during streaming
      if (!state.streamingSessions.has(sessionId)) return;
      textRenderer.flush();
      state.dispatch({ type: 'STREAMING_END', payload: { sessionId: sessionId } });
      document.dispatchEvent(new CustomEvent('stream-finished'));
      const contentEl = document.getElementById(contentElId);
      if (contentEl) {
        hideTypingIndicator(contentEl);
        finalizeAllThinkingBubbles(contentEl);
        completeAllToolCards(contentEl);
        resetToolHud();
        deactivateTextBlock(contentEl);
        // Remove empty text blocks to prevent abnormally tall message frames
        const area = contentEl.querySelector('.stream-area');
        if (area) {
          area.querySelectorAll('.text-block').forEach(block => {
            const acc = block.querySelector('.text-accumulator');
            const vis = block.querySelector('.text-visible');
            const hasContent = (acc && acc.textContent.trim()) || (vis && vis.textContent.trim());
            if (!hasContent) block.remove();
          });
        }
        const msgWrap = document.getElementById(msgId);
        if (msgWrap) msgWrap.removeAttribute('data-streaming');
      }
      if (typeof storage !== 'undefined') storage.clearStreamingState();
      // Notify app to refresh sessions
      document.dispatchEvent(new CustomEvent('sessions-need-refresh'));
    },
    onError: function(err) {
      // Prevent duplicate processing — use captured sessionId instead of state.activeSessionId
      if (!state.streamingSessions.has(sessionId)) return;
      textRenderer.flush();
      state.dispatch({ type: 'STREAMING_END', payload: { sessionId: sessionId } });
      document.dispatchEvent(new CustomEvent('stream-finished'));
      if (typeof storage !== 'undefined') storage.clearStreamingState();
      resetToolHud();
      // Notify app to refresh sessions
      document.dispatchEvent(new CustomEvent('sessions-need-refresh'));
      const contentEl = document.getElementById(contentElId);
      if (contentEl) {
        completeAllToolCards(contentEl, true);
        const block = getActiveTextBlock(contentEl);
        block.innerHTML = '<span style="color:#ff6b6b">Error: ' + escapeHtml(err.message || String(err)) + '</span>';
        const hasThinking = contentEl.querySelector('.thinking-bubble');
        if (hasThinking) finalizeThinkingBubble(contentEl);
        deactivateTextBlock(contentEl);
        const msgWrap = document.getElementById(msgId);
        if (msgWrap) msgWrap.removeAttribute('data-streaming');
      }
    },
    onUsage: function(usage) {
      // usageはその回のトークン数（累積ではない）なので、/sessions APIから累積値を取得する
      if (typeof pollSessionUsage === 'function' && state.activeSessionId) {
        pollSessionUsage(state.activeSessionId);
      }
    }
  };
}

// ============================================================================
// SEND MESSAGE
// ============================================================================
const _sendLocks = new Map(); // sessionId -> boolean

export async function sendMessage(continuation = null) {
  const sessionId = state.activeSessionId || '_new';
  if (continuation && continuation.sessionId !== state.activeSessionId) return;
  if (_sendLocks.get('_new') || _sendLocks.get(sessionId)) return;
  _sendLocks.set(sessionId, true);
  try {
    if (!continuation && isRunning(state.activeSessionId)) await steerFromInput();
    else await _sendMessageImpl(continuation);
  } finally {
    _sendLocks.delete(sessionId);
  }
}

async function _sendMessageImpl(continuation = null) {
  const input = $('chat-input');
  const draft = input.value;
  let text = continuation ? continuation.prompt.trim() : input.value.trim();
  const currentAttachments = continuation ? [] : state.attachments.slice();
  if (!text && currentAttachments.length === 0) return;

  // Also recognize retries after session creation succeeded but goal setup failed.
  const goalCommand = !continuation && /^\/goal(?:\s|$)/i.test(text);
  const objective = goalCommand ? text.slice(5).trim() : '';
  if (goalCommand && !objective) {
    showConnectionError('Add an objective after /goal, for example: /goal Review this project.');
    return;
  }

  // Prevent sending if this session is already streaming (double-click protection)
  if (state.streamingSessions.has(state.activeSessionId)) {
    console.warn('[sendMessage] Already streaming for session', state.activeSessionId);
    return;
  }

  const isFromLanding = !state.activeSessionId;
  let targetSessionId = state.activeSessionId;
  if (isFromLanding) {
    setLandingLoading(true);
    hideLandingView();
    // Ensure body is visible (base.css sets visibility:hidden initially)
    document.body.style.visibility = 'visible';
    // Ensure chat-messages is visible before appending
    const chatMessages = document.getElementById('chat-messages');
    if (chatMessages) chatMessages.classList.remove('landing-active');
  }

  // --- 1. Create session if needed ---
  if (!state.activeSessionId) {
    try {
      const profile = getCurrentProfile();
      const payload = { source: 'webui' };
      if (profile) payload.profile = profile;
      const modelSelection = getCurrentSessionModelSelection();
      if (modelSelection && modelSelection.model) {
        payload.model = modelSelection.model;
        if (modelSelection.provider) payload.provider = modelSelection.provider;
      }
      if (modelSelection && modelSelection.reasoning_config) {
        payload.reasoning_config = modelSelection.reasoning_config;
      }
      if (modelSelection?.service_tier != null) payload.service_tier = modelSelection.service_tier;
      const data = await api('POST', '/sessions', payload);
      if (state.activeSessionId !== targetSessionId) return;
      if (data && data.session) {
        targetSessionId = data.session.id;
        if (!continuation && typeof storage !== 'undefined') storage.saveDraft(data.session.id, draft);
        state.dispatch({ type: 'SET_ACTIVE_SESSION', payload: data.session.id });
        if (!document.body.classList.contains('split-pane-mode')) {
          localStorage.setItem('activeSessionId', data.session.id);
        }
        history.replaceState(null, '', '#' + data.session.id);
        $('chat-title').textContent = data.session.title || 'New chat';
        // Wait for _handleSessionSwitch to complete before rendering messages
        await new Promise(resolve => setTimeout(resolve, 50));
        document.dispatchEvent(new CustomEvent('session-created', { detail: { session: data.session } }));
      } else {
        setLandingLoading(false);
        showConnectionError('Could not create a session. Your draft has been kept.');
        return;
      }
    } catch (e) {
      setLandingLoading(false);
      showConnectionError('Could not create a session. Your draft has been kept.');
      return;
    }
  }

  if (state.activeSessionId !== targetSessionId) return;
  if (goalCommand) {
    const goalSessionId = targetSessionId;
    try {
      const control = await api('PUT', '/sessions/' + encodeURIComponent(goalSessionId) + '/goal', { title: objective });
      if (state.activeSessionId !== goalSessionId) return;
      document.dispatchEvent(new CustomEvent('session-control-updated', { detail: control }));
      text = control?.continuation_prompt?.trim();
      if (!text) throw new Error('Goal saved, but no continuation is available. Open Goal controls to continue.');
    } catch (error) {
      if (state.activeSessionId === goalSessionId) {
        input.value = draft;
        showConnectionError('Could not start goal: ' + (error.message || String(error)));
      }
      return;
    } finally {
      if (isFromLanding) setLandingLoading(false);
    }
  }

  // --- 2. Render user message ---
  const userMsg = { role: 'user', content: text, attachments: currentAttachments };
  const chatEl = $('chat-messages');
  if (!chatEl) {
    console.error('[sendMessage] chat-messages element not found');
    return;
  }

  // Ensure chat-messages is visible (remove landing-active if present)
  chatEl.classList.remove('landing-active');
  
  // Remove empty-state if present
  const emptyState = chatEl.querySelector('.empty-state');
  if (emptyState) emptyState.remove();

  // DocumentFragment でパフォーマンス改善
  const frag = document.createDocumentFragment();
  const userWrap = document.createElement('div');
  userWrap.innerHTML = renderMessage(userMsg);
  const userRow = userWrap.firstElementChild;
  userRow?.classList.add('message-enter');
  while (userWrap.firstChild) frag.appendChild(userWrap.firstChild);
  chatEl.appendChild(frag);

  if (!continuation) {
    input.value = '';
    const landingInput = document.getElementById('landing-input');
    if (landingInput) {
      landingInput.value = '';
      landingInput.style.height = '24px';
    }
    resetInputHeight();
    state.dispatch({ type: 'SET_ATTACHMENTS', payload: [] });
    renderAttachments();
    updateSendButton('chat');
    if (state.activeSessionId && typeof storage !== 'undefined') {
      storage.clearDraft(state.activeSessionId);
    }
    if (typeof storage !== 'undefined') storage.clearDraft(storage.landingKey);
  }

  // --- 3. Render assistant placeholder ---
  const msgId = 'msg-' + Date.now();
  const contentElId = msgId + '-content';

    const assistantFrag = document.createDocumentFragment();
  const asstWrap = document.createElement('div');
  asstWrap.innerHTML = '<div class="message-wrap assistant message-enter" id="' + msgId + '" data-streaming="true">' +
    '<div class="message assistant"><div class="prompt-glyph">┊</div>' +
    '<div class="content" id="' + contentElId + '" data-streaming="true">' +
    '<div class="stream-area"></div>' +
    '</div></div></div>';
  while (asstWrap.firstChild) assistantFrag.appendChild(asstWrap.firstChild);
  chatEl.appendChild(assistantFrag);

  // FaceTickerを開始（stream-area内に追加される）
  const contentEl = document.getElementById(contentElId);
  if (contentEl) showTypingIndicator(contentEl);

  // Scroll
  requestAnimationFrame(() => {
    const freshChatEl = $('chat-messages');
    if (freshChatEl) freshChatEl.scrollTop = freshChatEl.scrollHeight;
  });

  // --- 4. Start stream ---
  state.dispatch({ type: 'STREAMING_START', payload: { sessionId: state.activeSessionId, msgId, model: state.currentModel } });
  document.dispatchEvent(new CustomEvent('STREAMING_START', { detail: { model: state.currentModel } }));
  document.dispatchEvent(new CustomEvent('sessions-need-refresh'));

  const callbacks = makeStreamCallbacks(chatEl, contentElId, msgId, state.activeSessionId);
  if (!continuation && !goalCommand) callbacks.onUnsent = () => {
    userRow?.remove();
    document.getElementById(msgId)?.remove();
    giveBack(targetSessionId, [text]);
    if (state.activeSessionId === targetSessionId) {
      state.dispatch({ type: 'SET_ATTACHMENTS', payload: [...currentAttachments, ...state.attachments] });
      renderAttachments();
    }
    showConnectionError('サーバーに届かなかったため、文章を入力欄に戻しました。');
  };
  
  // Ensure server-side streaming state is set before starting WebSocket
  // This prevents ServerSync from thinking the stream is client-only
  try {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/sessions/' + state.activeSessionId + '/stream-state');
    xhr.setRequestHeader('Content-Type', 'application/json');
    xhr.send(JSON.stringify({ is_streaming: true, user_message: text }));
  } catch (e) {
    // Silent fail — WebSocket will still work
  }
  
  try {
    streamClient.startStream(state.activeSessionId, text, currentAttachments, callbacks);
  } catch (e) {
    console.error('[sendMessage] startStream failed:', e);
    state.dispatch({ type: 'STREAMING_END', payload: { sessionId: state.activeSessionId } });
    document.dispatchEvent(new CustomEvent('stream-finished'));
  }

  // --- 5. Poll session for context usage ---
  pollSessionUsage(state.activeSessionId);
}

export function handlePaste(e) {
  const items = e.clipboardData.items;
  const files = [];
  for (let i = 0; i < items.length; i++) {
    if (items[i].type.indexOf('image') !== -1) {
      const blob = items[i].getAsFile();
      if (blob) files.push(blob);
    }
  }
  if (files.length > 0) {
    e.preventDefault();
    handleFiles(files);
  }
}

// ============================================================================
// SESSION USAGE POLLING — use the effective values reported by the inspector
// ============================================================================
let _usagePollTimer = null;

export function pollSessionUsage(sessionId) {
  if (_usagePollTimer) clearInterval(_usagePollTimer);

  async function fetchUsage() {
    try {
      const data = await api('GET', '/sessions/' + encodeURIComponent(sessionId) + '/inspector');
      const usage = data && data.usage ? data.usage : {};
      const max = Number(usage.context_max || 0);
      if (max > 0) updateStatusContext(
        Number(usage.context_used || 0),
        max,
        Number(usage.context_percent || 0),
      );
    } catch (e) {
    }
  }

  // Refresh immediately when session data is pushed, with periodic polling as fallback.
  const wsHandler = () => { fetchUsage(); };
  document.addEventListener('ws-session', wsHandler);

  fetchUsage();
  _usagePollTimer = setInterval(fetchUsage, 3000);

  // Stop after 60s (streaming usually finishes by then)
  setTimeout(() => {
    if (_usagePollTimer) {
      clearInterval(_usagePollTimer);
      _usagePollTimer = null;
    }
    document.removeEventListener('ws-session', wsHandler);
  }, 60000);
}
