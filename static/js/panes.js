// ============================================================================
// PANES — tabs in up to four resizable panes
// #main shows one tab; every other tab is this same app in an iframe (?pane=1).
// An iframe reloads when it moves in the DOM, so views stay put and only their
// position changes. The layout is a binary tree: a leaf holds tabs, a split holds
// two nodes and the share of the first one.
// ============================================================================
import { $, escapeHtml } from 'utils';
import { state } from 'store';
import { storage } from 'storage';
import { renderAttachments } from 'input';
import { openHome } from 'dashboard';
import { chatStatus, closeSidebar, loadSessions, renderSessions, selectHere, setChatRouter, showNewChat, toggleSidebar } from 'sidebar';

const LS_KEY_TABS = 'hermes_tabs';
const MAX_GROUPS = 4;
const MAX_FRAMES = 5; // plus #main; the least recently shown hidden ones are unloaded
const MIN_PX = { row: 280, col: 220 };
const EDGE = 0.25; // share of a pane that counts as its edge when dropping a tab

const ICONS = {
  sidebar: '<line x1="3" y1="6" x2="21" y2="6"></line><line x1="3" y1="12" x2="21" y2="12"></line><line x1="3" y1="18" x2="21" y2="18"></line>',
  new: '<line x1="12" y1="5" x2="12" y2="19"></line><line x1="5" y1="12" x2="19" y2="12"></line>',
  split: '<rect x="3" y="4" width="18" height="16" rx="2"></rect><line x1="12" y1="4" x2="12" y2="20"></line>',
};

let _embedded = false;
let _ready = false;
let _root = null;
let _activeId = null;
let _narrow = null;
let _drag = null;
let _shows = 0;
let _lastFocus = '';
const _frames = new Map(); // tab id → { el, start, ready, keep, shown, view }
const _bars = new Map();   // group id → element
const _dividers = [];

const post = (win, message) => win.postMessage(message, window.location.origin);

// What this document shows: a session id, 'landing' or 'home'.
const currentTarget = () => state.activeSessionId || (document.body.classList.contains('home-open') ? 'home' : 'landing');

function showHere(target) {
  if (target === 'home') openHome();
  else if (target === 'landing') showNewChat();
  else selectHere(target);
}

// Several events of one action (landing, then home) end up as one report.
function onViewChange(report) {
  let queued = false;
  const queue = () => {
    if (queued) return;
    queued = true;
    queueMicrotask(() => { queued = false; if (_ready) report(); });
  };
  state.subscribe((prev, next) => {
    if (prev.activeSessionId !== next.activeSessionId || prev.sessions !== next.sessions || prev.attachments !== next.attachments) queue();
  });
  document.addEventListener('show-landing', queue);
  document.addEventListener('home-shown', queue);
}

function setHidden(hidden) {
  const changed = document.body.classList.contains('view-hidden') !== hidden;
  document.body.classList.toggle('view-hidden', hidden);
  return changed;
}

// ---------------------------------------------------------------------------
// Inside an iframe: the parent decides where a chat opens
// ---------------------------------------------------------------------------
let _reported = '';

function describe() {
  const session = state.sessions.find(s => s.id === state.activeSessionId);
  return { target: currentTarget(), title: session?.title || '', agent: !!session?.subagent };
}

function reportState() {
  const message = { type: 'hermes-tab-state', ...describe(), keep: state.attachments.length > 0 };
  const text = JSON.stringify(message);
  if (text === _reported) return;
  _reported = text;
  post(window.parent, message);
}

function initEmbedded() {
  const params = new URLSearchParams(location.search);
  storage.landingKey = 'landing:' + params.get('tab');
  setChatRouter({ open: (target, how) => { post(window.parent, { type: 'hermes-tab-open', target, how }); return true; } });
  window.addEventListener('message', event => {
    if (event.origin !== window.location.origin || event.source !== window.parent) return;
    const { type, target, visible, split } = event.data || {};
    if (type === 'hermes-tab-show' && typeof target === 'string' && target) {
      showHere(target);
    } else if (type === 'hermes-tab-view') {
      document.body.classList.toggle('panes-split', split);
      if (setHidden(!visible) && visible) renderSessions(); // marks the chat as read
    } else if (type === 'hermes-tab-focus') {
      $(state.activeSessionId ? 'chat-input' : 'landing-input').focus();
    }
  });
  onViewChange(reportState);
  return params.get('landing') === '1' ? 'landing' : location.hash.substring(1) || 'landing';
}

// ---------------------------------------------------------------------------
// Layout tree
// ---------------------------------------------------------------------------
const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const makeTab = target => ({ id: newId(), target, title: '' });
const makeGroup = tab => ({ id: newId(), tabs: [tab], active: tab.id });
const groups = (node = _root) => node.tabs ? [node] : [...groups(node.a), ...groups(node.b)];
const allTabs = () => groups().flatMap(group => group.tabs);
const groupOf = tab => groups().find(group => group.tabs.includes(tab));
const activeGroup = () => groups().find(group => group.id === _activeId) || groups()[0];
const shownTab = group => group.tabs.find(tab => tab.id === group.active) || group.tabs[0];
const focusedTab = () => shownTab(activeGroup());
const mainTab = () => allTabs().find(tab => tab.main);
const visibleTabs = () => _narrow.matches ? [focusedTab()] : groups().map(shownTab);

function parentOf(node, at = _root) {
  if (at.tabs) return null;
  return at.a === node || at.b === node ? at : parentOf(node, at.a) || parentOf(node, at.b);
}

function replaceNode(node, next) {
  const parent = parentOf(node);
  if (!parent) _root = next;
  else if (parent.a === node) parent.a = next;
  else parent.b = next;
}

// Panes side by side in one direction, for minimum sizes and an even split.
function span(node, dir) {
  if (node.tabs) return 1;
  const a = span(node.a, dir), b = span(node.b, dir);
  return node.dir === dir ? a + b : Math.max(a, b);
}

// Every pane and divider as shares of the workspace.
function areas(node = _root, box = { x: 0, y: 0, w: 1, h: 1 }, out = { groups: [], dividers: [] }) {
  if (node.tabs) { out.groups.push({ group: node, box }); return out; }
  const [at, size] = node.dir === 'row' ? ['x', 'w'] : ['y', 'h'];
  const first = box[size] * node.ratio;
  out.dividers.push({ node, box, at, size });
  areas(node.a, { ...box, [size]: first }, out);
  areas(node.b, { ...box, [at]: box[at] + first, [size]: box[size] - first }, out);
  return out;
}

// On a narrow screen one bar lists every tab and only the focused one is shown.
const shownAreas = () => _narrow.matches
  ? { groups: [{ group: activeGroup(), box: { x: 0, y: 0, w: 1, h: 1 } }], dividers: [] } : areas();

function detach(tab) {
  const group = groupOf(tab);
  const index = group.tabs.indexOf(tab);
  group.tabs.splice(index, 1);
  if (group.tabs.length) {
    if (group.active === tab.id) group.active = (group.tabs[index] || group.tabs[index - 1]).id;
    return;
  }
  const parent = parentOf(group);
  const rest = parent.a === group ? parent.b : parent.a;
  replaceNode(parent, rest);
  if (_activeId === group.id) _activeId = groups(rest)[0].id;
}

function splitGroup(group, side, tab) {
  const added = makeGroup(tab);
  const before = side === 'left' || side === 'top';
  const split = { dir: side === 'left' || side === 'right' ? 'row' : 'col', ratio: 0.5 };
  replaceNode(group, { ...split, a: before ? added : group, b: before ? group : added });
  _activeId = added.id;
}

// ---------------------------------------------------------------------------
// Tab actions
// ---------------------------------------------------------------------------
function focusTab(tab) {
  const group = groupOf(tab);
  if (_activeId === group.id && group.active === tab.id) return;
  group.active = tab.id;
  _activeId = group.id;
  render();
}

function show(tab, target) {
  tab.target = target;
  const frame = _frames.get(tab.id);
  if (tab.main) showHere(target);
  else if (frame?.ready) post(frame.el.contentWindow, { type: 'hermes-tab-show', target });
  focusTab(tab);
  render();
}

// #main needs no extra document, so a new tab takes it whenever it is free.
function createTab(target) {
  const tab = makeTab(target);
  if (!mainTab()) {
    tab.main = true;
    storage.landingKey = 'landing:' + tab.id;
    showHere(target);
  }
  return tab;
}

function addTab(target, group) {
  const tab = createTab(target);
  group.tabs.splice(group.tabs.indexOf(shownTab(group)) + 1, 0, tab);
  focusTab(tab);
}

function splitWithNew(target, group) {
  const box = areas().groups.find(area => area.group === group).box;
  const { width, height } = $('workspace').getBoundingClientRect();
  splitGroup(group, box.w * width >= box.h * height ? 'right' : 'bottom', createTab(target));
  render();
}

function openBeside(target, from) {
  if (_narrow.matches) return show(from, target);
  const list = groups();
  if (list.length === 1) return splitWithNew(target, list[0]);
  const group = list[(list.indexOf(groupOf(from)) + 1) % list.length];
  // One subagent after another reuses the same tab.
  if (shownTab(group).agent) show(shownTab(group), target);
  else addTab(target, group);
}

function open(target, how, from = focusedTab()) {
  closeSidebar();
  const found = target !== 'landing' && allTabs().find(tab => tab.target === target);
  if (found) focusTab(found);
  else if (how === 'tab') addTab(target, groupOf(from));
  else if (how === 'beside') openBeside(target, from);
  else show(from, target);
  return true;
}

function dropFrame(tab) {
  _frames.get(tab.id)?.el.remove(); // closes its sockets; the run goes on at the server
  _frames.delete(tab.id);
}

function closeTab(tab) {
  if (allTabs().length === 1) return show(tab, 'landing');
  detach(tab);
  if (tab.main) {
    showNewChat();
    state.dispatch({ type: 'SET_ATTACHMENTS', payload: [] });
    renderAttachments();
  }
  dropFrame(tab);
  storage.clearDraft('landing:' + tab.id);
  render();
}

function moveTab(tab, { group, side, index }) {
  const from = groupOf(tab);
  if (side) {
    detach(tab);
    splitGroup(group, side, tab);
    return;
  }
  if (from === group) {
    const old = group.tabs.indexOf(tab);
    group.tabs.splice(old, 1);
    group.tabs.splice(index > old ? index - 1 : index, 0, tab);
  } else {
    detach(tab);
    group.tabs.splice(index, 0, tab);
  }
  group.active = tab.id;
  _activeId = group.id;
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------
function ensureFrame(tab) {
  let frame = _frames.get(tab.id);
  if (!frame) {
    const el = document.createElement('iframe');
    el.className = 'pane-frame';
    el.src = '/?pane=1&tab=' + tab.id + (tab.target === 'landing' ? '&landing=1' : '#' + tab.target);
    frame = { el, start: tab.target, ready: false, keep: false, view: '' };
    _frames.set(tab.id, frame);
    $('workspace').appendChild(el);
  }
  frame.shown = ++_shows;
}

function unloadOldFrames(visible) {
  const idle = allTabs().filter(tab => _frames.has(tab.id) && !visible.has(tab) && !_frames.get(tab.id).keep)
    .sort((a, b) => _frames.get(a.id).shown - _frames.get(b.id).shown);
  while (_frames.size > MAX_FRAMES && idle.length) dropFrame(idle.shift());
}

function tabTitle(tab) {
  if (tab.target === 'home') return 'ホーム';
  if (tab.target === 'landing') return 'New chat';
  return state.sessions.find(s => s.id === tab.target)?.title || tab.title || 'New chat';
}

const barButton = (action, label) => '<button type="button" class="pane-btn" data-pane-action="' + action + '" title="' + label + '" aria-label="' + label + '">' +
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + ICONS[action] + '</svg></button>';

function barHtml(group, first) {
  const visible = visibleTabs();
  const tabs = _narrow.matches ? allTabs() : group.tabs;
  return (first ? barButton('sidebar', 'サイドバー') : '') +
    '<div class="pane-tabs" role="tablist">' + tabs.map(tab => {
      const title = escapeHtml(tabTitle(tab));
      const active = tab === shownTab(group);
      const status = chatStatus(tab.target);
      const mark = status === 'unread' && visible.includes(tab) ? '' : status;
      const label = { asking: '返答待ち', running: '実行中', unread: '未読' }[mark];
      return '<div class="pane-tab' + (active ? ' active' : '') + '" role="presentation" data-tab="' + escapeHtml(tab.id) + '">' +
        '<button type="button" class="pane-tab-label" role="tab" aria-selected="' + active + '" title="' + title + '">' +
          (mark ? '<span class="session-status" data-status="' + mark + '" role="img" aria-label="' + label + '"></span>' : '') +
          '<span class="pane-tab-title">' + title + '</span></button>' +
        '<button type="button" class="pane-close" aria-label="' + title + ' を閉じる" title="閉じる">×</button></div>';
    }).join('') + '</div>' +
    barButton('new', '新しいタブ') +
    (!_narrow.matches && groups().length < MAX_GROUPS ? barButton('split', '画面を分割') : '');
}

function renderBars() {
  if (_drag) return; // the pressed tab must stay in the DOM; the end of the drag renders again
  const shown = document.body.classList.contains('tabs-open') ? shownAreas().groups : [];
  for (const [id, bar] of _bars) {
    if (!shown.some(area => area.group.id === id)) { bar.remove(); _bars.delete(id); }
  }
  shown.forEach(({ group }, index) => {
    let bar = _bars.get(group.id);
    if (!bar) {
      bar = document.createElement('div');
      bar.className = 'pane-bar';
      bar.dataset.group = group.id;
      _bars.set(group.id, bar);
      $('workspace').appendChild(bar);
    }
    bar.classList.toggle('focused', group === activeGroup());
    const html = barHtml(group, index === 0);
    if (bar.paneHtml === html) return;
    bar.paneHtml = html;
    const focused = bar.contains(document.activeElement) && document.activeElement.closest('[data-tab]')?.dataset.tab;
    const scroll = bar.querySelector('.pane-tabs')?.scrollLeft || 0;
    bar.innerHTML = html;
    const tabs = bar.querySelector('.pane-tabs');
    tabs.scrollLeft = scroll;
    const active = tabs.querySelector('.active');
    if (active) {
      tabs.scrollLeft = Math.min(Math.max(tabs.scrollLeft, active.offsetLeft + active.offsetWidth - tabs.clientWidth), active.offsetLeft);
    }
    if (focused) tabs.querySelector('[data-tab="' + focused + '"] .pane-tab-label')?.focus();
  });
}

function placeAt(el, box, inset = '0px') {
  Object.assign(el.style, {
    left: box.x * 100 + '%', width: box.w * 100 + '%',
    top: 'calc(' + box.y * 100 + '% + ' + inset + ')', height: 'calc(' + box.h * 100 + '% - ' + inset + ')',
  });
}

function place() {
  const { groups: shown, dividers } = shownAreas();
  const visible = new Set(visibleTabs());
  const bar = 'var(--pane-bar-height)';
  const main = mainTab();
  if (!document.body.classList.contains('tabs-open')) $('main').removeAttribute('style');
  for (const { group, box } of shown) {
    const barEl = _bars.get(group.id);
    if (barEl) { placeAt(barEl, box); barEl.style.height = bar; }
    for (const tab of _narrow.matches ? allTabs() : group.tabs) {
      const el = tab.main ? barEl && $('main') : _frames.get(tab.id)?.el;
      if (!el) continue;
      placeAt(el, box, bar);
      if (!tab.main) {
        el.classList.toggle('shown', visible.has(tab));
        el.title = tabTitle(tab);
      }
    }
  }
  const ring = $('pane-ring');
  ring.hidden = shown.length < 2;
  if (!ring.hidden) placeAt(ring, shown.find(area => area.group === activeGroup()).box);

  while (_dividers.length > dividers.length) _dividers.pop().remove();
  dividers.forEach((area, index) => {
    let el = _dividers[index];
    if (!el) {
      el = _dividers[index] = document.createElement('div');
      el.className = 'pane-divider';
      el.tabIndex = 0;
      el.setAttribute('role', 'separator');
      el.setAttribute('aria-label', '分割の幅を変更');
      $('workspace').appendChild(el);
    }
    const { node, box, at, size } = area;
    el.area = area;
    el.dataset.dir = node.dir;
    el.setAttribute('aria-orientation', node.dir === 'row' ? 'vertical' : 'horizontal');
    el.setAttribute('aria-valuenow', Math.round(node.ratio * 100));
    placeAt(el, { ...box, [at]: box[at] + box[size] * node.ratio });
    el.style[size === 'w' ? 'width' : 'height'] = '';
  });
  // Too many tabs to fit: a sideways swipe scrolls them, pulling one down still drags it.
  for (const barEl of _bars.values()) {
    const tabs = barEl.querySelector('.pane-tabs');
    tabs.classList.toggle('scrolls', tabs.scrollWidth > tabs.clientWidth);
  }
}

function save() {
  try { localStorage.setItem(LS_KEY_TABS, JSON.stringify({ root: _root, active: _activeId })); } catch (e) {}
}

function render() {
  if (_drag) return;
  const visible = new Set(visibleTabs());
  const main = mainTab();
  document.body.classList.toggle('tabs-open', allTabs().length > 1 || !main);
  document.body.classList.toggle('panes-split', visible.size > 1);
  const revealed = setHidden(!visible.has(main)) && visible.has(main);
  if (_ready) {
    visible.forEach(tab => { if (!tab.main) ensureFrame(tab); });
    unloadOldFrames(visible);
  }
  renderBars();
  place();
  for (const tab of allTabs()) {
    const frame = _frames.get(tab.id);
    const view = JSON.stringify([visible.has(tab), visible.size > 1]);
    if (!frame?.ready || frame.view === view) continue;
    frame.view = view;
    post(frame.el.contentWindow, { type: 'hermes-tab-view', visible: visible.has(tab), split: visible.size > 1 });
  }
  const focus = focusedTab().target;
  $('home-btn').classList.toggle('active', focus === 'home');
  if (!_ready) return;
  save();
  if (revealed || focus !== _lastFocus) {
    _lastFocus = focus;
    renderSessions(); // the sidebar highlights the focused tab's chat
  }
}

// ---------------------------------------------------------------------------
// Pointer: resize dividers, drag tabs
// ---------------------------------------------------------------------------
function setRatio({ node, box, size }, ratio) {
  const rect = $('workspace').getBoundingClientRect();
  const total = box[size] * (size === 'w' ? rect.width : rect.height);
  const a = span(node.a, node.dir), b = span(node.b, node.dir);
  const min = a * MIN_PX[node.dir] / total, max = 1 - b * MIN_PX[node.dir] / total;
  node.ratio = min > max ? a / (a + b) : Math.min(max, Math.max(min, ratio));
  place();
}

// Capture keeps the pointer here while it crosses an iframe.
function track(el, event, onMove, onEnd) {
  el.setPointerCapture(event.pointerId);
  const end = e => {
    el.removeEventListener('pointermove', onMove);
    el.removeEventListener('pointerup', end);
    el.removeEventListener('pointercancel', end);
    onEnd(e.type === 'pointerup');
  };
  el.addEventListener('pointermove', onMove);
  el.addEventListener('pointerup', end);
  el.addEventListener('pointercancel', end);
}

function startResize(event, el) {
  event.preventDefault();
  document.body.classList.add('pane-resizing');
  track(el, event, e => {
    const rect = $('workspace').getBoundingClientRect();
    const { box, at, size } = el.area;
    const share = at === 'x' ? (e.clientX - rect.left) / rect.width : (e.clientY - rect.top) / rect.height;
    setRatio(el.area, (share - box[at]) / box[size]);
  }, () => {
    document.body.classList.remove('pane-resizing');
    save();
  });
}

// Where a dragged tab would land: a place in a bar, a side of a pane (split), or its middle.
function dropAt(x, y, tab) {
  const rect = $('workspace').getBoundingClientRect();
  const fx = (x - rect.left) / rect.width, fy = (y - rect.top) / rect.height;
  const area = areas().groups.find(({ box }) => fx >= box.x && fx < box.x + box.w && fy >= box.y && fy < box.y + box.h);
  if (!area) return null;
  const { group, box } = area;
  const from = groupOf(tab);
  const bar = _bars.get(group.id);
  const barRect = bar.getBoundingClientRect();
  if (y < barRect.bottom) {
    const rects = [...bar.querySelectorAll('.pane-tab')].map(el => el.getBoundingClientRect());
    const index = rects.filter(r => r.left + r.width / 2 < x).length;
    const line = index < rects.length ? rects[index].left : rects.at(-1).right;
    return { group, index, hint: { left: line - rect.left - 1, top: barRect.top - rect.top, width: 3, height: barRect.height } };
  }
  const left = box.x * rect.width, top = barRect.bottom - rect.top;
  const width = box.w * rect.width, height = box.h * rect.height - barRect.height;
  const near = { left: fx - box.x, right: box.x + box.w - fx };
  const distances = {
    left: near.left / box.w, right: near.right / box.w,
    top: (y - barRect.bottom) / height, bottom: 1 - (y - barRect.bottom) / height,
  };
  const side = Object.keys(distances).reduce((best, key) => distances[key] < distances[best] ? key : best);
  const row = side === 'left' || side === 'right';
  const alone = from.tabs.length === 1;
  const fits = row ? width >= 2 * MIN_PX.row : box.h * rect.height >= 2 * MIN_PX.col;
  if (distances[side] < EDGE && fits && !(alone && from === group) && groups().length - (alone ? 1 : 0) < MAX_GROUPS) {
    return { group, side, hint: {
      left: side === 'right' ? left + width / 2 : left, top: side === 'bottom' ? top + height / 2 : top,
      width: row ? width / 2 : width, height: row ? height : height / 2,
    } };
  }
  return from === group ? null : { group, index: group.tabs.length, hint: { left, top, width, height } };
}

let _suppressClick = false;

function startDrag(event, el, tab) {
  const { clientX, clientY } = event;
  const hint = $('pane-drop'), ghost = $('pane-ghost');
  let drop = null, moving = false;
  _drag = tab;
  track(el, event, e => {
    if (!moving && Math.hypot(e.clientX - clientX, e.clientY - clientY) < 6) return;
    if (!moving) {
      moving = true;
      document.body.classList.add('pane-dragging');
      ghost.textContent = tabTitle(tab);
      ghost.hidden = false;
    }
    ghost.style.transform = 'translate(' + (e.clientX + 12) + 'px, ' + (e.clientY + 12) + 'px)';
    drop = dropAt(e.clientX, e.clientY, tab);
    hint.hidden = !drop;
    if (drop) for (const [key, value] of Object.entries(drop.hint)) hint.style[key] = value + 'px';
  }, dropped => {
    document.body.classList.remove('pane-dragging');
    hint.hidden = ghost.hidden = true;
    _drag = null;
    if (!moving) { setTimeout(render); return; } // the click that follows needs the same button
    _suppressClick = true;
    setTimeout(() => { _suppressClick = false; });
    if (dropped && drop) moveTab(tab, drop);
    render();
  });
}

function initPointer(workspace) {
  const tabAt = target => {
    const id = target.closest('[data-tab]')?.dataset.tab;
    return id && allTabs().find(tab => tab.id === id);
  };
  workspace.addEventListener('pointerdown', event => {
    if (event.button !== 0 || _drag) return;
    const divider = event.target.closest('.pane-divider');
    if (divider) return startResize(event, divider);
    const label = event.target.closest('.pane-tab-label');
    if (label && !_narrow.matches) startDrag(event, label, tabAt(label));
  });
  workspace.addEventListener('click', event => {
    if (_suppressClick) return;
    const tab = tabAt(event.target);
    if (tab) return event.target.closest('.pane-close') ? closeTab(tab) : focusTab(tab);
    const action = event.target.closest('[data-pane-action]')?.dataset.paneAction;
    if (!action) return;
    if (action === 'sidebar') return toggleSidebar();
    const id = event.target.closest('.pane-bar')?.dataset.group;
    const group = groups().find(item => item.id === id) || activeGroup();
    if (action === 'new') addTab('landing', group);
    else splitWithNew('landing', group);
  });
  workspace.addEventListener('wheel', event => {
    const tabs = event.target.closest('.pane-tabs');
    if (tabs && !event.deltaX) tabs.scrollLeft += event.deltaY;
  }, { passive: true });
  workspace.addEventListener('dblclick', event => {
    const area = event.target.closest('.pane-divider')?.area;
    if (!area) return;
    const a = span(area.node.a, area.node.dir), b = span(area.node.b, area.node.dir);
    setRatio(area, a / (a + b));
    save();
  });
  workspace.addEventListener('keydown', event => {
    const area = event.target.closest('.pane-divider')?.area;
    const step = area && (area.node.dir === 'row' ? { ArrowLeft: -0.03, ArrowRight: 0.03 } : { ArrowUp: -0.03, ArrowDown: 0.03 })[event.key];
    if (!step) return;
    event.preventDefault();
    setRatio(area, area.node.ratio + step);
    save();
  });
}

// ---------------------------------------------------------------------------
// Startup
// ---------------------------------------------------------------------------
const validNode = node => !!node && (Array.isArray(node.tabs)
  ? node.tabs.length > 0 && node.tabs.every(tab => tab?.id && typeof tab.target === 'string')
  : node.ratio > 0 && node.ratio < 1 && ['row', 'col'].includes(node.dir) && validNode(node.a) && validNode(node.b));

function loadLayout() {
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem(LS_KEY_TABS)); } catch (e) {}
  const hash = location.hash.substring(1);
  if (!validNode(saved?.root)) {
    let last = null;
    try { last = localStorage.getItem('activeSessionId'); } catch (e) {}
    _root = makeGroup(makeTab(hash || last || 'landing'));
  } else {
    _root = saved.root;
    _activeId = saved.active;
  }
  _activeId = activeGroup().id;
  if (!mainTab()) focusedTab().main = true;
  // The address names #main's chat. A link to another one opens its tab, or replaces #main's.
  const main = mainTab();
  if (hash && hash !== main.target) {
    const tab = allTabs().find(item => item.target === hash) || main;
    tab.target = hash;
    const group = groupOf(tab);
    group.active = tab.id;
    _activeId = group.id;
  }
  storage.landingKey = 'landing:' + main.id;
}

function onFrameMessage(event) {
  if (event.origin !== window.location.origin) return;
  const tab = allTabs().find(item => _frames.get(item.id)?.el.contentWindow === event.source);
  if (!tab) return;
  const frame = _frames.get(tab.id);
  const { type, target, title, agent, keep, how } = event.data || {};
  if (type === 'hermes-split-pane-active') {
    focusTab(tab);
    if (state.sidebarOpen && window.innerWidth >= 1025) closeSidebar(); // like a click in #main
  } else if (type === 'hermes-tab-open' && typeof target === 'string' && target) {
    open(target, how, tab);
  } else if (type === 'hermes-tab-state' && typeof target === 'string') {
    const first = !frame.ready;
    frame.ready = true;
    frame.keep = !!keep;
    if (first && tab.target !== frame.start) {
      post(frame.el.contentWindow, { type: 'hermes-tab-show', target: tab.target }); // chosen while it loaded
    } else {
      Object.assign(tab, { target, title, agent });
      const known = state.sessions.find(s => s.id === target);
      if (target !== 'landing' && target !== 'home' && (known?.title || '') !== title) loadSessions();
    }
    if (first && tab === focusedTab()) post(frame.el.contentWindow, { type: 'hermes-tab-focus' });
    render();
  }
}

// Returns what this document should show first.
export function initPanes() {
  _embedded = document.body.classList.contains('split-pane-mode');
  if (_embedded) return initEmbedded();
  _narrow = window.matchMedia('(max-width: 768px)');
  loadLayout();
  setChatRouter({
    open,
    focused: () => focusedTab().target,
    changed: renderBars,
    deleted: id => allTabs().filter(tab => tab.target === id).forEach(tab => { if (allTabs().length > 1 || !tab.main) closeTab(tab); }),
  });
  initPointer($('workspace'));
  const activateMain = () => { if (mainTab()) focusTab(mainTab()); };
  $('main').addEventListener('pointerdown', activateMain);
  $('main').addEventListener('focusin', activateMain);
  window.addEventListener('message', onFrameMessage);
  _narrow.addEventListener('change', render);
  onViewChange(() => {
    const tab = mainTab();
    if (tab) Object.assign(tab, describe());
    render();
  });
  render();
  return mainTab().target;
}

// The first view is chosen: load the other visible tabs, or tell the parent.
export function panesReady() {
  _ready = true;
  if (_embedded) return reportState();
  if (mainTab()) Object.assign(mainTab(), describe());
  render();
}

export const isFocusedView = () => !_embedded && !!focusedTab().main;
