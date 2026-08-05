import { $, escapeHtml, formatMarkdown, debounce, applyHighlight, hideConnectionError } from 'utils';
import { api } from 'api';
import { state } from 'store';
import { streamClient } from 'stream';
import { toggleSidebar, closeSidebar, closeSessionSplit, initSplitPaneSelection, openLandingInSplit, persistSplitSession, restoreSessionSplit, renderSessions, selectSession, deleteSession, createSession, filterSessions, getSidebarState, loadSessions, toggleProfileFilterDropdown, closeProfileFilterDropdown, initProfileFilter } from 'sidebar';
import { hideLandingView, showLandingView } from 'views';
import { loadMessages, clearMessages } from 'messages';
import { handleKeydown, handleFiles, renderAttachments, removeAttachment, updateSendButton, abortStreaming, onSendButtonClick, resetInputHeight, setLandingLoading, onLandingSend, sendMessage, handlePaste, pollSessionUsage } from 'input';
import { getActiveTextBlock, appendToolBlock, findRunningToolCard, completeToolCard, finalizeAllThinkingBubbles, completeAllToolCards, hideTypingIndicator, deactivateTextBlock, finalizeThinkingBubble } from 'stream-ui';
import { startStreaming as startStatusBar, stopStreaming as stopStatusBar, updateContext as updateStatusContext, initStatusBar } from 'statusbar';
import { initModelPicker } from 'model-picker';
import { initProfilePicker } from 'profile-picker';
import { initSessionModelPicker } from 'session-model-picker';
import { initInspector } from 'inspector';
import { settings, openSettingsModal, closeSettingsModal, registerServiceWorker, initNotification, notifyStreamComplete, notifyStreamError } from 'settings';
import { restoreStreamingDOM } from 'stream-restore';
import { connection } from 'connection';
import { storage } from 'storage';
import { resumeInit, resumeFromBFCache, restartStream } from 'resume';
import { notify } from 'notify';
import { initPet } from 'pet';

// ============================================================================
// SERVER-CLIENT SYNC — Periodic polling to keep streaming state in sync
// Client state wins when there's a mismatch (user experience first).
// ============================================================================
let _syncTimer = null;
let _syncIntervalMs = 30000; // 30 seconds

function startServerSync() {
  if (_syncTimer) return;
  _syncTimer = setInterval(_pollServerState, _syncIntervalMs);
}

function stopServerSync() {
  if (_syncTimer) {
    clearInterval(_syncTimer);
    _syncTimer = null;
  }
}

async function _pollServerState() {
  const activeSessionId = state.activeSessionId;
  if (!activeSessionId) return;

  try {
    const serverState = await api('GET', '/sessions/' + activeSessionId + '/stream-state');
    if (!serverState) return;

    const clientStreaming = state.streamingSessions.has(activeSessionId);
    const serverStreaming = serverState.is_streaming;

    // Mismatch: server says streaming but client doesn't → resume
    if (serverStreaming && !clientStreaming) {
      window._clientOnlyStreamingStart = null;
      const chatEl = $('chat-messages');
      let msgId = serverState.msg_id;
      if (chatEl) {
        const restored = restoreStreamingDOM(chatEl, serverState);
        msgId = restored.msgId || msgId || 'msg-sync-' + Date.now();
      }
      state.dispatch({ type: 'STREAMING_START', payload: { sessionId: activeSessionId, msgId } });
      const lastOffset = serverState.last_offset || 0;
      if (typeof restartStream === 'function') {
        restartStream(activeSessionId, msgId, serverState.partial_response || '', lastOffset);
      }
      return;
    }

    // Mismatch: client says streaming but server doesn't → client wins temporarily,
    // but if server hasn't reported streaming for 60s, force client to stop
    if (!serverStreaming && clientStreaming) {
      const clientOnlyDuration = window._clientOnlyStreamingStart
        ? Date.now() - window._clientOnlyStreamingStart
        : 0;
      if (!window._clientOnlyStreamingStart) {
        window._clientOnlyStreamingStart = Date.now();
      }
      if (clientOnlyDuration > 60000) {
        // Server has been reporting not-streaming for 60s — force stop client
        console.warn('[ServerSync] Server not streaming for 60s, forcing client stop');
        state.dispatch({ type: 'STREAMING_END', payload: { sessionId: activeSessionId } });
        document.dispatchEvent(new CustomEvent('stream-finished'));
        window._clientOnlyStreamingStart = null;
      } else {
        console.log('[ServerSync] Server reports not streaming, but client is. Keeping client state (' + Math.round(clientOnlyDuration/1000) + 's)');
      }
      return;
    }
    // Reset client-only timer when server agrees
    if (serverStreaming && clientStreaming) {
      window._clientOnlyStreamingStart = null;
    }

    // Both agree: update response duration if available
    if (serverState.response_duration_ms > 0 && typeof stopStatusBar === 'function') {
      stopStatusBar(serverState.response_duration_ms);
    }
    // Reset client-only timer when both agree on non-streaming
    if (!serverStreaming && !clientStreaming) {
      window._clientOnlyStreamingStart = null;
    }
  } catch (e) {
    // Silent fail — don't disrupt UX on sync failure
    console.log('[ServerSync] Poll failed:', e.message || e);
  }
}

// Re-export for global access during transition
window.$ = $;
window.escapeHtml = escapeHtml;
window.formatMarkdown = formatMarkdown;
window.debounce = debounce;
window.applyHighlight = applyHighlight;
window.hideConnectionError = hideConnectionError;
window.api = api;
window.state = state;
window.streamClient = streamClient;
window.toggleSidebar = toggleSidebar;
window.closeSidebar = closeSidebar;
window.renderSessions = renderSessions;
window.selectSession = selectSession;
window.deleteSession = deleteSession;
window.createSession = createSession;
window.loadSessions = loadSessions;
window.hideLandingView = hideLandingView;
window.showLandingView = showLandingView;
window.filterSessions = filterSessions;
window.handleKeydown = handleKeydown;
window.handleFiles = handleFiles;
window.renderAttachments = renderAttachments;
window.removeAttachment = removeAttachment;
window.updateSendButton = updateSendButton;
window.abortStreaming = abortStreaming;
window.onSendButtonClick = onSendButtonClick;
window.resetInputHeight = resetInputHeight;
window.setLandingLoading = setLandingLoading;
window.onLandingSend = onLandingSend;
window.sendMessage = sendMessage;
window.handlePaste = handlePaste;
window.connection = connection;
window.storage = storage;
window.resumeInit = resumeInit;
window.notify = notify;

// ============================================================================
// APP -- Bootstrap (state imported from store.js, $ from utils.js)
// ============================================================================

// ============================================================================
// STATE SUBSCRIPTION — UI updates driven by state changes
// ============================================================================
state.subscribe((oldState, newState, action) => {
  // Update send button when streaming state or attachments change
  const streamingChanged = oldState.isStreaming !== newState.isStreaming;
  const attachmentsChanged = oldState.attachments?.length !== newState.attachments?.length;
  const activeStreamingChanged = oldState.streamingSessions?.size !== newState.streamingSessions?.size ||
    (oldState.activeSessionId !== newState.activeSessionId &&
     oldState.streamingSessions?.has(oldState.activeSessionId) !== newState.streamingSessions?.has(newState.activeSessionId));

  if (streamingChanged || attachmentsChanged || activeStreamingChanged) {
    updateSendButton('chat');
    updateSendButton('landing');
  }

  // Update session list when sessions change
  if (oldState.sessions !== newState.sessions) {
    renderSessions($('sidebar-search').value);
  }

  // Update sidebar visibility
  if (oldState.sidebarOpen !== newState.sidebarOpen) {
    const sb = $('sidebar');
    const ov = $('sidebar-overlay');
    if (newState.sidebarOpen) {
      sb.classList.add('open');
      sb.classList.remove('closed');
      ov.classList.add('show');
    } else {
      sb.classList.remove('open');
      sb.classList.add('closed');
      ov.classList.remove('show');
    }
    // Only save to localStorage on user-initiated toggle (not init)
    if (action && action.type === 'SET_SIDEBAR') {
      try { localStorage.setItem('sidebarOpen', String(newState.sidebarOpen)); } catch (e) {}
    }
  }

  // Update page title when active session or session title changes
  if (oldState.activeSessionId !== newState.activeSessionId || oldState.sessions !== newState.sessions) {
    const session = newState.sessions.find(s => s.id === newState.activeSessionId);
    if (session) {
      $('chat-title').textContent = session.title || 'New chat';
    }
  }

  // Session switch handling — unified in store.subscribe()
  if (action && action.type === 'SET_ACTIVE_SESSION' && oldState.activeSessionId !== newState.activeSessionId) {
    const id = newState.activeSessionId;
    if (id) {
      persistSplitSession(id);
      _handleSessionSwitch(id);
    }
  }
});

async function _handleSessionSwitch(id) {
  hideLandingView();

  // Clear chat messages before loading new session to prevent stale content
  const chatEl = $('chat-messages');
  if (chatEl) chatEl.innerHTML = '';

  // Check if this session is actively streaming on the server
  let streamState = null;
  try {
    const data = await api('GET', '/sessions/' + id + '/stream-state');
    if (data.is_streaming) streamState = data;
  } catch (e) {
    // Ignore
  }

  if (streamState) {
    // Load parent + continuation messages first, then restore streaming state on top.
    const hasStreamingDom = chatEl.querySelector('[data-streaming="true"]') !== null;
    if (!hasStreamingDom) {
      await loadMessages({ sessionId: id });
    }
    const { msgId } = restoreStreamingDOM(chatEl, streamState);
    state.dispatch({ type: 'STREAMING_START', payload: { sessionId: id, msgId } });
    const lastOffset = streamState.last_offset || 0;
      if (typeof restartStream === 'function') {
        restartStream(id, msgId, streamState.partial_response || '', lastOffset);
      }
  } else {
    await loadMessages();
  }

  // Start polling context usage for this session
  if (typeof pollSessionUsage === 'function') {
    pollSessionUsage(id);
  }

  // Re-initialize status bar for this session (await for async init)
  if (typeof initStatusBar === 'function') {
    await initStatusBar(id);
  }
  // Update terminal session ID
  if (typeof initTerminal === 'function') {
    initTerminal(id);
  }
  // Restore response duration from stream-state if available
  if (streamState && streamState.response_duration_ms > 0 && typeof stopStatusBar === 'function') {
    stopStatusBar(streamState.response_duration_ms);
  }

  // Restore draft for newly selected session
  const input = $('chat-input');
  if (input && typeof storage !== 'undefined') {
    const draft = storage.loadDraft(id);
    input.value = draft || '';
    input.style.height = 'auto';
    input.style.height = Math.min(input.scrollHeight, 200) + 'px';
    updateSendButton('chat');
  }
}

// Event-driven cross-module communication
// session-selected event listener removed — session switching is now handled by store.subscribe() via _handleSessionSwitch()
// Kept as no-op for backward compatibility with any external code still dispatching the event
document.addEventListener('session-selected', (e) => {
  console.log('[DEPRECATED] session-selected event received; use store.dispatch({ type: "SET_ACTIVE_SESSION", payload: id }) instead');
});

document.addEventListener('session-created', (e) => {
  const { session } = e.detail;
  hideLandingView();
  loadSessions();
  // Initialize status bar for the new session
  if (session && session.id && typeof initStatusBar === 'function') {
    initStatusBar(session.id);
  }
  // Start polling context usage for the new session
  if (session && session.id && typeof pollSessionUsage === 'function') {
    pollSessionUsage(session.id);
  }
});

document.addEventListener('session-deleted', (e) => {
  const { id } = e.detail;
  clearMessages();
  $('chat-title').textContent = 'Hermes';
  showLandingView();
});

document.addEventListener('show-landing', () => {
  showLandingView();
  // Reset landing loading overlay
  setLandingLoading(false);
  // Restore landing draft
  const landingInput = document.getElementById('landing-input');
  if (landingInput && typeof storage !== 'undefined') {
    const draft = storage.loadDraft('landing');
    landingInput.value = draft || '';
    landingInput.style.height = 'auto';
    landingInput.style.height = Math.min(landingInput.scrollHeight, 200) + 'px';
    const btn = document.getElementById('landing-send-btn');
    if (btn) btn.disabled = !landingInput.value.trim() && state.attachments.length === 0;
  }
});

document.addEventListener('sessions-need-refresh', () => {
  loadSessions();
});

document.addEventListener('streaming-resumed', (e) => {
  renderSessions();
});

document.addEventListener('stream-finished', async () => {
  // updateSendButton is handled by state subscription
  // Refresh sidebar to remove streaming indicators
  await loadSessions();

  const pendingContinuation = window._pendingContinuationSessionId;
  if (pendingContinuation) {
    window._pendingContinuationSessionId = null;
  }
  if (pendingContinuation && pendingContinuation !== state.activeSessionId) {
    state.dispatch({ type: 'SET_ACTIVE_SESSION', payload: pendingContinuation });
    if (!document.body.classList.contains('split-pane-mode')) {
      localStorage.setItem('activeSessionId', pendingContinuation);
    }
    history.replaceState(null, '', '#' + pendingContinuation);
    await loadMessages({ sessionId: pendingContinuation });
  }

  renderSessions();
  stopStatusBar();
  // Stop server sync when streaming ends
  stopServerSync();
  // Reset client-only streaming timer
  window._clientOnlyStreamingStart = null;
  // Notification on stream completion
  const session = state.sessions.find(s => s.id === state.activeSessionId);
  const title = session ? (session.title || 'Hermes') : 'Hermes';
  notifyStreamComplete(state.activeSessionId, title, 'Response complete');
});

document.addEventListener('session-continuation-created', (e) => {
  const { newSessionId } = e.detail || {};
  if (!newSessionId) return;
  window._pendingContinuationSessionId = newSessionId;
});

document.addEventListener('STREAMING_START', (e) => {
  const { model } = e.detail || {};
  startStatusBar(model);
  // Start server sync when streaming begins
  startServerSync();
  // Reset client-only streaming timer on new stream start
  window._clientOnlyStreamingStart = null;
});

document.addEventListener('resume-session', async (e) => {
  const { sessionId } = e.detail;
  hideLandingView();
  // activeSessionId が未設定なら設定する（resume.init() が先に走った場合）
  if (!state.activeSessionId && sessionId) {
    state.dispatch({ type: 'SET_ACTIVE_SESSION', payload: sessionId });
  }
  const chatEl = $('chat-messages');
  if (!chatEl || chatEl.children.length === 0) {
    await loadMessages();
  }
});

document.addEventListener('session-title-updated', (e) => {
  const { title } = e.detail;
  if (!title) return;
  // Update chat title if this is the active session
  const chatTitle = $('chat-title');
  if (chatTitle) chatTitle.textContent = title;
  // Update session in state
  const sessions = state.sessions.map(s =>
    s.id === state.activeSessionId ? { ...s, title } : s
  );
  state.dispatch({ type: 'SET_SESSIONS', payload: sessions });
});


// ============================================================================
// INIT
// ============================================================================
document.addEventListener('DOMContentLoaded', async function() {
  try {
    // Initialize connection manager
    if (typeof connection !== 'undefined' && connection.init) {
      connection.init();
    }

    // Restore sidebar state before any rendering (direct set to avoid triggering subscribe + localStorage save)
    state.sidebarOpen = getSidebarState();
    const sb = $('sidebar');
    const ov = $('sidebar-overlay');
    if (state.sidebarOpen) {
      sb.classList.add('open'); sb.classList.remove('closed');
      if (window.innerWidth <= 1024) ov.classList.add('show');
    } else {
      sb.classList.remove('open'); sb.classList.add('closed');
      ov.classList.remove('show');
    }

    // Initialize in sequence to avoid browser connection pool exhaustion
    // (Browser limits concurrent connections to same origin to 6)
    await loadSessions();
    
    const forceLanding = document.body.classList.contains('split-pane-mode') &&
      new URLSearchParams(location.search).get('landing') === '1';
    const lastSessionId = forceLanding
      ? null
      : location.hash.substring(1) || localStorage.getItem('activeSessionId');
    if (lastSessionId) {
      const found = state.sessions.find(s => s.id === lastSessionId);
      if (found) {
        state.dispatch({ type: 'SET_ACTIVE_SESSION', payload: lastSessionId });
        renderSessions();
        // ストリーミング復元は resume.init() で行われるので、ここでは loadMessages() しない
        // resume.init() が DOM を構築し、空の場合のみ loadMessages() を呼ぶ
      } else if (location.hash.substring(1) === lastSessionId) {
        // URL hash で指定されたセッションが存在しない → hash をクリアして landing を表示
        history.replaceState(null, '', '/');
        showLandingView();
      } else {
        showLandingView();
      }
    } else {
      showLandingView();
    }

    // リロード時: サーバー側のストリーミング状態を確認して store を復元
    let _restoredResponseDuration = 0;
    let _restoredStreamState = null;
    let _wasStreaming = false;
    if (state.activeSessionId) {
      try {
        _restoredStreamState = await api('GET', '/sessions/' + state.activeSessionId + '/stream-state');
        if (_restoredStreamState && _restoredStreamState.is_streaming) {
          _wasStreaming = true;
          const chatEl = $('chat-messages');
          if (chatEl) {
            // 過去のメッセージを先に読み込む（圧縮 continuation の親も含める）
            if (!chatEl.querySelector('[data-streaming="true"]')) {
              await loadMessages({ sessionId: state.activeSessionId });
            }
            const { msgId } = restoreStreamingDOM(chatEl, _restoredStreamState);
            state.dispatch({ type: 'STREAMING_START', payload: { sessionId: state.activeSessionId, msgId } });
            const lastOffset = _restoredStreamState.last_offset || 0;
            if (typeof restartStream === 'function') {
              restartStream(state.activeSessionId, msgId, _restoredStreamState.partial_response || '', lastOffset);
            }
          }
        }
        if (_restoredStreamState && _restoredStreamState.response_duration_ms > 0) {
          _restoredResponseDuration = _restoredStreamState.response_duration_ms;
        }
      } catch (e) {
        // Ignore
      }
    }

    // サーバー復元後、フォールバック復元を試行（localStorageからの復元など）
    if (typeof resumeInit === 'function') {
      await resumeInit();
    }

    // Initialize model picker after session loading (sequential to avoid connection stall)
    

    // Initialize profile picker
    await initModelPicker();
    await initProfilePicker();
    await initSessionModelPicker();
    initInspector();

    // Initialize profile filter button state
    initProfileFilter();

    // Initialize status bar (session duration timer + response duration restore)
    if (typeof initStatusBar === 'function') {
      initStatusBar(state.activeSessionId);
    }
    // ストリーミング中ならリアルタイムタイマー開始、停止中なら返答時間を復元
    if (_wasStreaming && typeof startStatusBar === 'function') {
      startStatusBar();
    } else if (_restoredResponseDuration > 0 && typeof stopStatusBar === 'function') {
      stopStatusBar(_restoredResponseDuration);
    }

    // Poll context usage immediately to show context gauge
    if (state.activeSessionId && typeof pollSessionUsage === 'function') {
      pollSessionUsage(state.activeSessionId);
    }

    // Wire event listeners
    $('send-btn').addEventListener('click', onSendButtonClick);
    initSplitPaneSelection();

    if (document.body.classList.contains('split-pane-mode')) {
      window.addEventListener('message', (event) => {
        if (event.origin !== window.location.origin || event.source !== window.parent) return;
        if (event.data?.type === 'hermes-split-open-session' &&
            typeof event.data.sessionId === 'string' && event.data.sessionId) {
          selectSession(event.data.sessionId);
        } else if (event.data?.type === 'hermes-split-open-landing') {
          createSession();
        }
      });
    }

    // New chat button
    const newChatBtn = $('new-chat-btn');
    if (newChatBtn) {
      newChatBtn.addEventListener('click', createSession);
    }

    ['new-tab-btn', 'landing-new-tab-btn'].forEach(id => {
      const btn = $(id);
      if (btn) btn.addEventListener('click', () => openLandingInSplit());
    });

    const splitCloseBtn = $('session-split-close');
    if (splitCloseBtn) {
      splitCloseBtn.addEventListener('click', closeSessionSplit);
    }

    const input = $('chat-input');
    input.addEventListener('input', function() {
      this.style.height = 'auto';
      this.style.height = Math.min(this.scrollHeight, 200) + 'px';
      updateSendButton('chat');
      // Save draft
      if (state.activeSessionId && typeof storage !== 'undefined') {
        storage.saveDraft(state.activeSessionId, this.value);
      }
    });
    input.addEventListener('keydown', handleKeydown);
    input.addEventListener('paste', handlePaste);

    // Restore draft for active session
    if (state.activeSessionId && typeof storage !== 'undefined') {
      const draft = storage.loadDraft(state.activeSessionId);
      if (draft) {
        input.value = draft;
        input.style.height = 'auto';
        input.style.height = Math.min(input.scrollHeight, 200) + 'px';
        updateSendButton('chat');
      }
    }

    // Upload button
    const uploadBtn = $('upload-btn');
    if (uploadBtn) {
      uploadBtn.addEventListener('click', function() {
        $('upload-input').click();
      });
    }

    $('upload-input').addEventListener('change', function(e) {
      handleFiles(e.target.files);
    });

    $('sidebar-search').addEventListener('input', function(e) {
      renderSessions(e.target.value);
    });

    // Profile filter button
    const profileFilterBtn = $('profile-filter-btn');
    if (profileFilterBtn) {
      profileFilterBtn.addEventListener('click', function(e) {
        e.stopPropagation();
        toggleProfileFilterDropdown();
      });
    }

    // Close profile filter dropdown when clicking outside
    document.addEventListener('click', function(e) {
      const dd = $('profile-filter-dropdown');
      const btn = $('profile-filter-btn');
      if (dd && dd.style.display !== 'none' && !dd.contains(e.target) && e.target !== btn && !btn.contains(e.target)) {
        closeProfileFilterDropdown();
      }
    });

    // Sidebar toggle buttons
    const sidebarToggle = $('sidebar-toggle');
    if (sidebarToggle) {
      sidebarToggle.addEventListener('click', toggleSidebar);
    }
    const landingSidebarToggle = $('landing-sidebar-toggle');
    if (landingSidebarToggle) {
      landingSidebarToggle.addEventListener('click', toggleSidebar);
    }

    // Sidebar overlay click to close
    const sidebarOverlay = $('sidebar-overlay');
    if (sidebarOverlay) {
      sidebarOverlay.addEventListener('click', closeSidebar);
    }

    // Desktop: close sidebar when clicking outside (overlay is hidden on desktop)
    document.addEventListener('click', function(e) {
      if (state.sidebarOpen && window.innerWidth >= 1025) {
        const sidebar = $('sidebar');
        const toggle = $('sidebar-toggle');
        const landingToggle = $('landing-sidebar-toggle');
        if (sidebar && !sidebar.contains(e.target) &&
            toggle && !toggle.contains(e.target) &&
            landingToggle && !landingToggle.contains(e.target)) {
          closeSidebar();
        }
      }
    });

    window.addEventListener('resize', function() {
      if (window.innerWidth > 1024) {
        $('sidebar-overlay').classList.remove('show');
        const shouldOpen = getSidebarState();
        if (shouldOpen !== state.sidebarOpen) {
          state.dispatch({ type: 'SET_SIDEBAR', payload: shouldOpen });
        }
      }
    });

    // Auto-scroll: observe chat-messages height changes and scroll to bottom if near bottom
    const chatMessages = $('chat-messages');
    if (chatMessages) {
      let scrollTimeout;
      const scrollObserver = new MutationObserver(function(mutations) {
        const isNearBottom = chatMessages.scrollHeight - chatMessages.scrollTop - chatMessages.clientHeight < 100;
        if (isNearBottom) {
          // Debounce scroll to handle rapid DOM changes (images, highlights, tool cards)
          clearTimeout(scrollTimeout);
          scrollTimeout = setTimeout(() => {
            requestAnimationFrame(() => {
              chatMessages.scrollTop = chatMessages.scrollHeight;
            });
          }, 100);
        }
      });
      scrollObserver.observe(chatMessages, { childList: true, subtree: true, characterData: true });

      // Infinite scroll: load older messages when scrolling near top
      let _scrollDebounce;
      chatMessages.addEventListener('scroll', function() {
        clearTimeout(_scrollDebounce);
        _scrollDebounce = setTimeout(() => {
          if (chatMessages.scrollTop < 100) {
            import('messages').then(mod => {
              if (mod.loadOlderMessages) mod.loadOlderMessages();
            });
          }
        }, 200);
      });

      // Message action delegation — safe, no inline JS
      chatMessages.addEventListener('click', async function(e) {
        const rewindBtn = e.target.closest('.rewind-btn');
        if (rewindBtn) {
          if (!confirm('この返答まで巻き戻しますか？ 元のチャットは残ります。')) return;
          rewindBtn.disabled = true;
          try {
            const data = await api('POST', '/sessions/' + state.activeSessionId + '/fork', {
              message_id: rewindBtn.dataset.messageId
            });
            if (data?.session?.id) {
              await loadSessions();
              await selectSession(data.session.id);
            }
          } catch (err) {
            console.error('Rewind failed:', err);
            rewindBtn.disabled = false;
          }
          return;
        }

        const btn = e.target.closest('.copy-btn');
        if (!btn) return;
        const wrap = btn.closest('.message-wrap.assistant');
        if (!wrap) return;
        const accumulator = wrap.querySelector('.text-accumulator');
        const text = accumulator ? accumulator.textContent : '';
        if (!text) return;
        navigator.clipboard.writeText(text).then(function() {
          const orig = btn.innerHTML;
          btn.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#7dd3a5" stroke-width="2"><polyline points="20 6 9 17 4 12"></polyline></svg>';
          btn.classList.add('copied');
          setTimeout(function() {
            btn.innerHTML = orig;
            btn.classList.remove('copied');
          }, 1500);
        }).catch(function(err) {
          console.error('Copy failed:', err);
        });
      });
    }

    window.addEventListener('beforeunload', function(e) {
      if (state.isStreaming) {
        e.returnValue = 'Response is being generated. You can reload and reconnect; the server-side stream will continue.';
      }
      // Save draft before leaving
      if (state.activeSessionId && input.value && typeof storage !== 'undefined') {
        storage.saveDraft(state.activeSessionId, input.value);
      }
    });

    // Landing upload button
    const landingUploadBtn = document.getElementById('landing-upload-btn');
    if (landingUploadBtn) {
      landingUploadBtn.addEventListener('click', function() {
        document.getElementById('landing-upload-input').click();
      });
    }
    const landingUploadInput = document.getElementById('landing-upload-input');
    if (landingUploadInput) {
      landingUploadInput.addEventListener('change', function(e) {
        handleFiles(e.target.files);
      });
    }
    const landingInput = document.getElementById('landing-input');
    if (landingInput) {
      landingInput.addEventListener('keydown', function(e) {
        if (e.key === 'Enter' && !e.shiftKey) {
          e.preventDefault();
          onLandingSend();
        }
      });
      landingInput.addEventListener('input', function() {
        this.style.height = '';
        this.style.height = 'auto';
        const newHeight = Math.min(this.scrollHeight, 200);
        this.style.height = (newHeight > 24 ? newHeight : 24) + 'px';
        const btn = document.getElementById('landing-send-btn');
        if (btn) btn.disabled = !this.value.trim() && state.attachments.length === 0;
        // Save landing draft (use 'landing' as session id)
        if (typeof storage !== 'undefined') {
          storage.saveDraft('landing', this.value);
        }
      });
      landingInput.addEventListener('paste', handlePaste);
    }
    
    // Landing send button
    const landingSend = document.getElementById('landing-send-btn');
    if (landingSend) {
      landingSend.addEventListener('click', function(e) {
        if (!this.disabled) {
          onLandingSend();
        }
      });
    }

    // resumeInit は pageshow (BFCache復帰) 専用。通常のリロード時の復元は上記の _wasStreaming 処理で行われる
    window._resumeInitDone = true;

    // BFCache 復帰時のストリーミング復元
    window.addEventListener('pageshow', function(e) {
      if (e.persisted && typeof resumeFromBFCache === 'function') {
        resumeFromBFCache();
      }
    });

    // Start periodic server-client sync (30s polling)
    startServerSync();

    // Poll context usage for existing session on reload
    if (state.activeSessionId && typeof pollSessionUsage === 'function') {
      pollSessionUsage(state.activeSessionId);
    }

    input.focus();
    document.body.style.visibility = 'visible';

    // Initialize theme picker
    initThemePicker();

    restoreSessionSplit();

    // Terminal toggle button — use dynamic import as fallback for module loading issues
    const terminalToggleBtn = document.getElementById('terminal-toggle-btn');
    if (terminalToggleBtn) {
      terminalToggleBtn.addEventListener('click', () => {
        if (typeof toggleTerminal === 'function') {
          toggleTerminal();
        }
      });
    }
    const terminalCloseBtn = document.getElementById('terminal-close-btn');
    if (terminalCloseBtn) {
      terminalCloseBtn.addEventListener('click', closeTerminal);
    }
    const terminalClearBtn = document.getElementById('terminal-clear-btn');
    if (terminalClearBtn) {
      terminalClearBtn.addEventListener('click', () => {
        clearTerminal();
      });
    }
    // Initialize terminal resize
    if (typeof initTerminalResize === 'function') {
      initTerminalResize();
    }

    // Settings button
    const settingsBtn = document.getElementById('settings-btn');
    if (settingsBtn) {
      settingsBtn.addEventListener('click', openSettingsModal);
    }
    const landingSettingsBtn = document.getElementById('landing-settings-btn');
    if (landingSettingsBtn) {
      landingSettingsBtn.addEventListener('click', openSettingsModal);
    }
    const settingsClose = document.getElementById('settings-modal-close');
    if (settingsClose) {
      settingsClose.addEventListener('click', closeSettingsModal);
    }
    const settingsBackdrop = document.getElementById('settings-modal-backdrop');
    if (settingsBackdrop) {
      settingsBackdrop.addEventListener('click', closeSettingsModal);
    }
    document.addEventListener('keydown', function(e) {
      if (e.key === 'Escape') closeSettingsModal();
    });

    // PWA: register service worker
    registerServiceWorker();

    // Initialize notification system
    initNotification();

    initPet();
  } catch (e) {
    console.error(e);
    document.body.style.visibility = 'visible';
  }
});

// ============================================================================
// THEME PICKER
// ============================================================================
function initThemePicker() {
  applyTheme(settings.theme);
  applyPattern(settings.pattern);
}

function setupThemePicker(trigger, dropdown) {
  trigger.addEventListener('click', function(e) {
    e.stopPropagation();
    dropdown.classList.toggle('open');
  });

  dropdown.querySelectorAll('.theme-option').forEach(opt => {
    opt.addEventListener('click', function(e) {
      e.stopPropagation();
      const theme = this.dataset.theme;
      applyTheme(theme);
      localStorage.setItem('hermes_settings_theme', theme);
      localStorage.setItem('hermes-theme', theme);
      dropdown.classList.remove('open');
    });
  });

  document.addEventListener('click', function() {
    dropdown.classList.remove('open');
  });
}

function applyTheme(theme) {
  const body = document.body;
  // Remove all theme classes
  body.classList.remove('theme-matrix', 'theme-neon', 'theme-amber');
  // Add selected theme class
  body.classList.add('theme-' + theme);

  // Update active state in dropdown
  const dropdown = document.getElementById('theme-picker-dropdown');
  if (dropdown) {
    dropdown.querySelectorAll('.theme-option').forEach(opt => {
      opt.classList.toggle('active', opt.dataset.theme === theme);
    });
  }
}

function applyPattern(pattern) {
  const body = document.body;
  body.classList.remove('pattern-none', 'pattern-grid', 'pattern-dots', 'pattern-scanlines');
  body.classList.add('pattern-' + pattern);
}
