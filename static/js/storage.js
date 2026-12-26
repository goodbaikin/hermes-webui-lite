// ============================================================================
// STORAGE — 未送信メッセージ永続化 + ストリーミング状態保存
// ============================================================================
const KEY_DRAFTS = 'webui_drafts';
const KEY_STREAMING = 'webui_streaming';
const DRAFT_TTL = 24 * 60 * 60 * 1000;  // 24時間
const STREAMING_TTL = 30 * 60 * 1000;     // 30分 (resume.jsと統一)

export const storage = {
  // Each tab keeps its own unsent new-chat text; panes.js sets the key.
  landingKey: 'landing',

  // --- Drafts (localStorage) ---
  saveDraft(sessionId, text) {
    try {
      const drafts = JSON.parse(localStorage.getItem(KEY_DRAFTS) || '{}');
      drafts[sessionId] = { text, timestamp: Date.now() };
      localStorage.setItem(KEY_DRAFTS, JSON.stringify(drafts));
    } catch (e) {
      console.error('saveDraft failed:', e);
    }
  },

  loadDraft(sessionId) {
    try {
      const drafts = JSON.parse(localStorage.getItem(KEY_DRAFTS) || '{}');
      const d = drafts[sessionId];
      if (d && Date.now() - d.timestamp < DRAFT_TTL) {
        return d.text;
      }
    } catch (e) {
      console.error('loadDraft failed:', e);
    }
    return '';
  },

  clearDraft(sessionId) {
    try {
      const drafts = JSON.parse(localStorage.getItem(KEY_DRAFTS) || '{}');
      delete drafts[sessionId];
      localStorage.setItem(KEY_DRAFTS, JSON.stringify(drafts));
    } catch (e) {
      console.error('clearDraft failed:', e);
    }
  },

  // --- Streaming state (localStorage for persistence across tabs) ---
  saveStreamingState(sessionId, msgId, partialText) {
    try {
      localStorage.setItem(KEY_STREAMING, JSON.stringify({
        sessionId, msgId, partialText, timestamp: Date.now()
      }));
    } catch (e) {
      console.error('saveStreamingState failed:', e);
    }
  },

  loadStreamingState() {
    try {
      const raw = localStorage.getItem(KEY_STREAMING);
      if (!raw) return null;
      const s = JSON.parse(raw);
      if (Date.now() - s.timestamp < STREAMING_TTL) return s;
      localStorage.removeItem(KEY_STREAMING);
    } catch (e) {
      console.error('loadStreamingState failed:', e);
    }
    return null;
  },

  clearStreamingState() {
    try {
      localStorage.removeItem(KEY_STREAMING);
    } catch (e) {
      console.error('clearStreamingState failed:', e);
    }
  }
};
