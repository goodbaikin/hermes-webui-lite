/**
 * Terminal panel — xterm.js integration with multi-tab support
 * (Non-module version — globals for compatibility)
 */

let _tabs = [];
let _activeTabId = 0;
let _nextTabId = 1;
let _isOpen = false;
let _sessionId = '';

function _getWsUrl(sessionId, tabId) {
  const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const profile = (typeof state !== 'undefined' && state.currentProfile) ? state.currentProfile : '';
  let url = protocol + '//' + location.host + '/ws/terminal/' + encodeURIComponent(sessionId || 'default') + '?tab=' + tabId;
  if (profile) url += '&profile=' + encodeURIComponent(profile);
  return url;
}

function initTerminal(sessionId) {
  _sessionId = sessionId || '';
  // Update sessionId for all tabs, reconnect active tab if open
  _tabs.forEach(t => {
    t.sessionId = _sessionId;
  });
  const activeTab = _tabs.find(t => t.id === _activeTabId);
  if (activeTab && _isOpen) {
    _reconnectTab(activeTab);
  }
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

  panel.style.display = 'flex';
  _isOpen = true;

  if (!window.Terminal) {
    await _loadXterm();
  }

  if (_tabs.length === 0) {
    await _createTab(0);
  } else {
    _tabs.forEach(t => {
      if (t.id === _activeTabId) {
        t.container.style.visibility = 'visible';
        t.container.style.pointerEvents = 'auto';
      } else {
        t.container.style.visibility = 'hidden';
        t.container.style.pointerEvents = 'none';
      }
    });
    const activeTab = _tabs.find(t => t.id === _activeTabId);
    if (activeTab && activeTab.fitAddon) {
      requestAnimationFrame(() => {
        activeTab.fitAddon.fit();
        _sendResize(activeTab);
      });
    }
  }

  requestAnimationFrame(() => {
    _tabs.forEach(t => {
      if (t.fitAddon) {
        t.fitAddon.fit();
      }
    });
  });

  _renderTabs();

  if (panel && !panel._resizeObserver) {
    panel._resizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        if (entry.target.style.display !== 'none') {
          // ResizeObserver triggered, fit will be called on active tab only
          const activeTab = _tabs.find(t => t.id === _activeTabId);
          if (activeTab && activeTab.fitAddon) {
            activeTab.fitAddon.fit();
          }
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
}

function clearTerminal() {
  const activeTab = _tabs.find(t => t.id === _activeTabId);
  if (activeTab && activeTab.term) activeTab.term.clear();
}

async function newTerminalTab() {
  if (!window.Terminal) {
    await _loadXterm();
  }
  const tabId = _nextTabId++;
  await _createTab(tabId);
  _switchTab(tabId);
}

function closeTerminalTab(tabId) {
  const idx = _tabs.findIndex(t => t.id === tabId);
  if (idx === -1) return;
  const tab = _tabs[idx];
  if (tab.ws) {
    try { tab.ws.close(); } catch (e) {}
  }
  if (tab.term) {
    try { tab.term.dispose(); } catch (e) {}
  }
  if (tab.container && tab.container.parentNode) {
    tab.container.parentNode.removeChild(tab.container);
  }
  _tabs.splice(idx, 1);
  if (_tabs.length === 0) {
    closeTerminal();
    return;
  }
  if (_activeTabId === tabId) {
    _switchTab(_tabs[Math.min(idx, _tabs.length - 1)].id);
  } else {
    _renderTabs();
  }
}

async function _createTab(tabId) {
  const container = document.createElement('div');
  container.style.cssText = 'position:absolute;top:0;left:0;right:0;bottom:0;visibility:hidden;pointer-events:none;';
  document.getElementById('terminal-container').appendChild(container);

  const term = new window.Terminal({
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

  const fitAddon = new window.FitAddon.FitAddon();
  term.loadAddon(fitAddon);

  container.style.visibility = 'visible';
  container.style.pointerEvents = 'auto';
  term.open(container);
  fitAddon.fit();

  const tab = {
    id: tabId,
    term,
    ws: null,
    fitAddon,
    container,
    sessionId: _sessionId,
  };

  _tabs.push(tab);

  if (_tabs.length === 1) {
    _activeTabId = tabId;
  } else {
    container.style.visibility = 'hidden';
    container.style.pointerEvents = 'none';
  }

  term.onData((data) => {
    if (tab.ws && tab.ws.readyState === WebSocket.OPEN) {
      tab.ws.send(data);
    }
  });

  _connectTab(tab);
  return tab;
}

function _connectTab(tab) {
  if (tab.ws) {
    try { tab.ws.close(); } catch (e) {}
  }
  const url = _getWsUrl(tab.sessionId, tab.id);
  const ws = new WebSocket(url);
  tab.ws = ws;

  ws.onopen = () => {
    tab.term.writeln('\x1b[90m[Connected]\x1b[0m');
    _sendResize(tab);
  };

  ws.onmessage = (ev) => {
    let data = ev.data;
    if (data instanceof Blob) {
      data.text().then(text => { processMessage(text); });
      return;
    }
    processMessage(data);
  };

  function processMessage(data) {
    console.log("[terminal] processMessage:", typeof data, data.substring(0, 50));
    if (typeof data === 'string' && data.includes('[Connected to') && data.includes(']')) {
      const match = data.match(/\[Connected to ([^\]]+)\]/);
      if (match && !tab.nodeLabel) {
        tab.nodeLabel = match[1];
        _renderTabs();
      }
    }
    tab.term.write(data, () => {
      tab.term.scrollToBottom();
    });
  }

  ws.onclose = () => {
    tab.term.writeln('\x1b[90m[Disconnected]\x1b[0m');
  };
  ws.onerror = () => {
    tab.term.writeln('\x1b[91m[Error]\x1b[0m');
  };
}

function _reconnectTab(tab) {
  _connectTab(tab);
}

function _switchTab(tabId) {
  _activeTabId = tabId;
  _tabs.forEach(t => {
    if (t.id === tabId) {
      t.container.style.visibility = 'visible';
      t.container.style.pointerEvents = 'auto';
    } else {
      t.container.style.visibility = 'hidden';
      t.container.style.pointerEvents = 'none';
    }
  });
  const tab = _tabs.find(t => t.id === tabId);
  if (tab && tab.fitAddon) {
    requestAnimationFrame(() => {
      tab.fitAddon.fit();
      _sendResize(tab);
    });
  }
  _renderTabs();
}

function _renderTabs() {
  const tabsEl = document.getElementById('terminal-tabs');
  if (!tabsEl) return;
  tabsEl.innerHTML = _tabs.map(t => {
    const active = t.id === _activeTabId ? ' active' : '';
    const label = t.nodeLabel || 'bash';
    return '<div class="terminal-tab' + active + '" data-tab="' + t.id + '" title="' + label + '">' +
      '<span class="tab-name">' + label + '</span>' +
      '<button class="tab-close" data-tab="' + t.id + '">×</button>' +
      '</div>';
  }).join('');

  tabsEl.querySelectorAll('.terminal-tab').forEach(el => {
    el.addEventListener('click', (e) => {
      if (e.target.classList.contains('tab-close')) return;
      _switchTab(parseInt(el.dataset.tab));
    });
  });

  tabsEl.querySelectorAll('.tab-close').forEach(el => {
    el.addEventListener('click', (e) => {
      e.stopPropagation();
      closeTerminalTab(parseInt(el.dataset.tab));
    });
  });
}

function _sendResize(tab) {
  if (!tab.term || !tab.ws || tab.ws.readyState !== WebSocket.OPEN) return;
  const cols = tab.term.cols || 80;
  const rows = tab.term.rows || 24;
  tab.ws.send('\x01RESIZE:' + cols + ',' + rows);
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
      _tabs.forEach(t => {
        if (t.fitAddon && t.id === _activeTabId) t.fitAddon.fit();
      });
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
window._tabs = _tabs;
