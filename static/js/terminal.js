/**
 * Terminal panel — single-tab xterm.js integration
 * (Non-module version — globals for compatibility)
 */

let _term = null;
let _ws = null;
let _fitAddon = null;
let _container = null;
let _isOpen = false;
let _sessionId = '';
let _keepaliveTimer = null;

function _getWsUrl(sessionId) {
  const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const profile = (typeof state !== 'undefined' && state.currentProfile) ? state.currentProfile : '';
  let url = protocol + '//' + location.host + '/ws/terminal/' + encodeURIComponent(sessionId || 'default');
  if (profile) url += '?profile=' + encodeURIComponent(profile);
  return url;
}

function initTerminal(sessionId) {
  _sessionId = sessionId || '';
  if (_isOpen && _ws) {
    // Force close old terminal before reconnecting for new session
    _destroyTerminal();
    if (_isOpen) {
      toggleTerminal();
    }
  }
}

function _destroyTerminal() {
  if (_keepaliveTimer) {
    clearInterval(_keepaliveTimer);
    _keepaliveTimer = null;
  }
  // Close WebSocket
  if (_ws) {
    try { _ws.close(); } catch (e) {}
    _ws = null;
  }
  // Dispose xterm
  if (_term) {
    try { _term.dispose(); } catch (e) {}
    _term = null;
  }
  // Remove container
  if (_container && _container.parentNode) {
    _container.parentNode.removeChild(_container);
    _container = null;
  }
  _fitAddon = null;
  _isOpen = false;
  const panel = document.getElementById('terminal-panel');
  if (panel) panel.style.display = 'none';
  const btn = document.getElementById('terminal-toggle-btn');
  if (btn) btn.classList.remove('active');
}

function isTerminalOpen() {
  return _isOpen;
}

async function toggleTerminal() {
  const panel = document.getElementById('terminal-panel');
  if (!panel) return;

  if (_isOpen) {
    closeTerminal();
    return;
  }

  const landingView = document.getElementById('landing-view');
  if (landingView && landingView.style.display !== 'none') {
    return;
  }

  // Always destroy old terminal before opening a new one
  _destroyTerminal();

  panel.style.display = 'flex';
  _isOpen = true;

  if (!window.Terminal) {
    await _loadXterm();
  }

  // Show waiting message before creating terminal
  _container = document.createElement('div');
  _container.style.cssText = 'position:absolute;top:0;left:0;right:0;bottom:0;';
  const containerParent = document.getElementById('terminal-container');
  if (containerParent) containerParent.appendChild(_container);

  _term = new window.Terminal({
    fontFamily: '"SF Mono", Monaco, "Cascadia Code", "JetBrains Mono", monospace',
    fontSize: 13,
    theme: {
      background: '#1a1a1a',
      foreground: '#d4d4d4',
      cursor: '#d4d4d4',
      selectionBackground: '#264f78',
      black: '#000000',
      red: '#cd3131',
      green: '#0dbc79',
      yellow: '#e5e510',
      blue: '#2472c8',
      magenta: '#bc3fbc',
      cyan: '#11a8cd',
      white: '#e5e5e5',
      brightBlack: '#666666',
      brightRed: '#f14c4c',
      brightGreen: '#23d18b',
      brightYellow: '#f5f543',
      brightBlue: '#3b8eea',
      brightMagenta: '#d670d6',
      brightCyan: '#29b8db',
      brightWhite: '#e5e5e5',
    },
    cursorBlink: true,
    scrollback: 10000,
  });

  _fitAddon = new window.FitAddon.FitAddon();
  _term.loadAddon(_fitAddon);

  await document.fonts.ready;
  _term.open(_container);
  _fitAddon.fit();

  _term.writeln('\x1b[90m[Closing old terminal...]\x1b[0m');

  // Wait for server-side PTY cleanup to complete (avoid API Server race)
  await new Promise(r => setTimeout(r, 500));

  _term.clear();

  _term.onData((data) => {
    if (_ws && _ws.readyState === WebSocket.OPEN) {
      _ws.send(data);
    }
  });

  _connect();

  if (panel && !panel._resizeObserver) {
    panel._resizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        if (entry.target.style.display !== 'none' && _fitAddon) {
          _fitAddon.fit();
        }
      }
    });
    panel._resizeObserver.observe(panel);
  }
}

function closeTerminal() {
  const panel = document.getElementById('terminal-panel');
  if (panel) panel.style.display = 'none';
  _isOpen = false;
  const btn = document.getElementById('terminal-toggle-btn');
  if (btn) btn.classList.remove('active');
  if (_keepaliveTimer) {
    clearInterval(_keepaliveTimer);
    _keepaliveTimer = null;
  }
  // Close WebSocket to trigger server-side PTY cleanup
  if (_ws) {
    try { _ws.close(); } catch (e) {}
    _ws = null;
  }
  // Also dispose xterm and clear container so next open is fresh
  if (_term) {
    try { _term.dispose(); } catch (e) {}
    _term = null;
  }
  if (_container && _container.parentNode) {
    _container.parentNode.removeChild(_container);
    _container = null;
  }
  _fitAddon = null;
}

function clearTerminal() {
  if (_term) _term.clear();
}

async function _createTerminal() {
  const containerParent = document.getElementById('terminal-container');
  if (!containerParent) return;

  // Clean up existing
  if (_container && _container.parentNode) {
    _container.parentNode.removeChild(_container);
  }
  if (_term) {
    try { _term.dispose(); } catch (e) {}
  }

  _container = document.createElement('div');
  _container.style.cssText = 'position:absolute;top:0;left:0;right:0;bottom:0;';
  containerParent.appendChild(_container);

  _term = new window.Terminal({
    fontFamily: '"SF Mono", Monaco, "Cascadia Code", "JetBrains Mono", monospace',
    fontSize: 13,
    theme: {
      background: '#1a1a1a',
      foreground: '#d4d4d4',
      cursor: '#d4d4d4',
      selectionBackground: '#264f78',
      black: '#000000',
      red: '#cd3131',
      green: '#0dbc79',
      yellow: '#e5e510',
      blue: '#2472c8',
      magenta: '#bc3fbc',
      cyan: '#11a8cd',
      white: '#e5e5e5',
      brightBlack: '#666666',
      brightRed: '#f14c4c',
      brightGreen: '#23d18b',
      brightYellow: '#f5f543',
      brightBlue: '#3b8eea',
      brightMagenta: '#d670d6',
      brightCyan: '#29b8db',
      brightWhite: '#e5e5e5',
    },
    cursorBlink: true,
    scrollback: 10000,
  });

  _fitAddon = new window.FitAddon.FitAddon();
  _term.loadAddon(_fitAddon);

  await document.fonts.ready;
  _term.open(_container);
  _fitAddon.fit();

  _term.onData((data) => {
    if (_ws && _ws.readyState === WebSocket.OPEN) {
      _ws.send(data);
    }
  });

  _connect();
}

function _connect() {
  if (_keepaliveTimer) {
    clearInterval(_keepaliveTimer);
    _keepaliveTimer = null;
  }
  if (_ws) {
    try { _ws.close(); } catch (e) {}
  }
  const url = _getWsUrl(_sessionId);
  const ws = new WebSocket(url);
  _ws = ws;

  ws.onopen = () => {
    if (_ws !== ws) return; // stale connection
    if (_term) _term.writeln('\x1b[90m[Connected]\x1b[0m');
    _keepaliveTimer = setInterval(() => {
      if (_ws === ws && ws.readyState === WebSocket.OPEN) ws.send('');
    }, 120000);
    // Delay resize to ensure server-side PTY is ready
    setTimeout(() => {
      if (_ws === ws && _ws.readyState === WebSocket.OPEN) {
        _sendResize();
      }
    }, 100);
  };

  ws.onmessage = (ev) => {
    if (_ws !== ws) return; // stale connection
    let data = ev.data;
    if (data instanceof Blob) {
      data.text().then(text => { _processMessage(text); });
      return;
    }
    if (data instanceof ArrayBuffer) {
      data = new TextDecoder().decode(data);
    }
    _processMessage(data);
  };

  ws.onclose = () => {
    if (_ws !== ws) return; // stale connection
    if (_keepaliveTimer) {
      clearInterval(_keepaliveTimer);
      _keepaliveTimer = null;
    }
    if (_term) _term.writeln('\x1b[90m[Disconnected]\x1b[0m');
  };
  ws.onerror = () => {
    if (_ws !== ws) return; // stale connection
    if (_term) _term.writeln('\x1b[91m[Error]\x1b[0m');
  };
}

function _processMessage(data) {
  if (typeof data !== 'string') {
    console.warn('[terminal] data is not string, type=', typeof data);
    return;
  }
  console.log('[terminal] recv:', data.substring(0, 50));
  try {
    _term.write(data, () => {
      _term.scrollToBottom();
    });
  } catch (exc) {
    console.error('[terminal] term.write error:', exc);
  }
}

function _reconnect() {
  _connect();
}

function _sendResize() {
  if (!_term || !_ws || _ws.readyState !== WebSocket.OPEN) return;
  const cols = _term.cols || 80;
  const rows = _term.rows || 24;
  _ws.send('\x01RESIZE:' + cols + ',' + rows);
}

function _loadXterm() {
  return new Promise((resolve, reject) => {
    if (window.Terminal) { resolve(); return; }
    const script = document.createElement('script');
    script.src = '/static/node_modules/xterm/lib/xterm.js';
    script.onload = () => {
      const fitScript = document.createElement('script');
      fitScript.src = '/static/node_modules/xterm-addon-fit/lib/xterm-addon-fit.js';
      fitScript.onload = resolve;
      fitScript.onerror = reject;
      document.head.appendChild(fitScript);
    };
    script.onerror = reject;
    document.head.appendChild(script);
  });
}

function initTerminalResize() {
  const handle = document.getElementById('terminal-resize-handle');
  const panel = document.getElementById('terminal-panel');
  if (!handle || !panel) return;

  let startX = 0;
  let startW = 0;

  handle.addEventListener('mousedown', (e) => {
    startX = e.clientX;
    startW = panel.offsetWidth;
    document.body.style.cursor = 'ew-resize';
    document.body.style.userSelect = 'none';

    const onMove = (ev) => {
      const delta = startX - ev.clientX;
      const newW = Math.max(200, Math.min(window.innerWidth * 0.6, startW + delta));
      panel.style.width = newW + 'px';
      if (_fitAddon) _fitAddon.fit();
    };

    const onUp = () => {
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
    };

    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
  });
}

// Expose globals
window.toggleTerminal = toggleTerminal;
window.closeTerminal = closeTerminal;
window.initTerminal = initTerminal;
window.isTerminalOpen = isTerminalOpen;
