// ============================================================================
// STORE — Redux風状態管理一元化（唯一の信頼源）
// ============================================================================
const _internalState = {
  sessions: [],
  organizer: { projects: {}, chat_projects: {}, pins: {}, pinned_chats: [] },
  activeSessionId: null,
  streamingSessions: new Set(), // session IDs that are currently streaming — single source of truth
  sidebarOpen: false,
  attachments: [],
  currentMsgId: null,
  currentModel: null,
  currentProfile: null,
  connection: { online: true, reconnecting: false }
};

export const state = {
  _state: _internalState,
  _listeners: [],

  // Proxy getters for backward compatibility with direct property access
  get sessions() { return this._state.sessions; },
  set sessions(v) { this._state.sessions = v; },
  get organizer() { return this._state.organizer; },
  get activeSessionId() { return this._state.activeSessionId; },
  set activeSessionId(v) { this._state.activeSessionId = v; },
  // isStreaming is now a computed property — never set directly
  get isStreaming() { return this._state.streamingSessions.size > 0; },
  set isStreaming(v) { /* ignored — use dispatch(STREAMING_START/END) */ },
  get streamingSessions() { return this._state.streamingSessions; },
  set streamingSessions(v) { this._state.streamingSessions = v; },
  get sidebarOpen() { return this._state.sidebarOpen; },
  set sidebarOpen(v) { this._state.sidebarOpen = v; },
  get attachments() { return this._state.attachments; },
  set attachments(v) { this._state.attachments = v; },
  get currentMsgId() { return this._state.currentMsgId; },
  set currentMsgId(v) { this._state.currentMsgId = v; },
  get currentModel() { return this._state.currentModel; },
  set currentModel(v) { this._state.currentModel = v; },
  get currentProfile() { return this._state.currentProfile; },
  set currentProfile(v) { this._state.currentProfile = v; },
  get connection() { return this._state.connection; },
  set connection(v) { this._state.connection = v; },

  dispatch(action) {
    // Deep copy for proper comparison in listeners (Set needs special handling)
    const oldState = {
      ...this._state,
      streamingSessions: new Set(this._state.streamingSessions)
    };
    this._state = this._reducer(this._state, action);
    this._notify(oldState, this._state, action);
  },

  _reducer(state, action) {
    switch (action.type) {
      case 'STREAMING_START': {
        const newSet = new Set(state.streamingSessions);
        newSet.add(action.payload.sessionId);
        return {
          ...state,
          streamingSessions: newSet,
          currentMsgId: action.payload.msgId,
          currentModel: action.payload.model || state.currentModel
        };
      }
      case 'STREAMING_END': {
        const newSet = new Set(state.streamingSessions);
        if (action.payload?.sessionId) {
          newSet.delete(action.payload.sessionId);
        }
        return {
          ...state,
          streamingSessions: newSet,
          currentMsgId: newSet.size === 0 ? null : state.currentMsgId
        };
      }
      case 'CONNECTION_OFFLINE':
        return { ...state, connection: { ...state.connection, online: false } };
      case 'CONNECTION_ONLINE':
        return { ...state, connection: { ...state.connection, online: true, reconnecting: false } };
      case 'CONNECTION_RECONNECTING':
        return { ...state, connection: { ...state.connection, reconnecting: true } };
      case 'SET_ACTIVE_SESSION': {
        const activeSession = state.sessions.find(session =>
          (session.id || session.session_id) === action.payload
        );
        return {
          ...state,
          activeSessionId: action.payload,
          currentProfile: activeSession ? (activeSession.profile || 'default') : state.currentProfile
        };
      }
      case 'SET_SESSIONS':
        return { ...state, sessions: action.payload };
      case 'SET_ORGANIZER':
        return { ...state, organizer: action.payload };
      case 'SET_SIDEBAR':
        return { ...state, sidebarOpen: action.payload };
      case 'SET_ATTACHMENTS':
        return { ...state, attachments: action.payload };
      case 'SET_MODEL':
        return { ...state, currentModel: action.payload };
      case 'SET_PROFILE':
        return { ...state, currentProfile: action.payload };
      default:
        return state;
    }
  },

  subscribe(fn) {
    this._listeners.push(fn);
    return () => {
      this._listeners = this._listeners.filter(l => l !== fn);
    };
  },

  _notify(oldState, newState, action) {
    this._listeners.forEach(fn => fn(oldState, newState, action));
  },

  getState() {
    return {
      ...this._state,
      streamingSessions: new Set(this._state.streamingSessions)
    };
  }
};
