#!/usr/bin/env python3
"""Regression checks for the desktop two-session split view."""
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
INDEX = (ROOT / "static/index.html").read_text(encoding="utf-8")
APP = (ROOT / "static/js/app.js").read_text(encoding="utf-8")
INPUT = (ROOT / "static/js/input.js").read_text(encoding="utf-8")
RESUME = (ROOT / "static/js/resume.js").read_text(encoding="utf-8")
SIDEBAR = (ROOT / "static/js/sidebar.js").read_text(encoding="utf-8")
LAYOUT = (ROOT / "static/css/layout.css").read_text(encoding="utf-8")
LANDING = (ROOT / "static/css/landing.css").read_text(encoding="utf-8")


def test_split_pane_structure():
    assert 'id="session-split-pane" aria-hidden="true"' in INDEX
    assert 'id="session-split-close"' in INDEX
    assert 'aria-label="Close split view"' in INDEX
    assert 'id="session-split-frame" title="Secondary chat session"' in INDEX


def test_session_rows_have_no_split_button():
    assert 'class="session-split"' not in SIDEBAR
    assert "querySelectorAll('.session-split')" not in SIDEBAR


def test_sidebar_selection_targets_active_pane():
    expected = """export async function selectSession(id) {
  if (document.body.classList.contains('session-split-open') &&
      document.body.dataset.activePane === 'right') {
    openSessionInSplit(id);
    return;
  }"""
    assert expected in SIDEBAR


def test_clicking_a_pane_makes_it_active():
    assert "initSplitPaneSelection();" in APP
    assert "event.target.closest('#sidebar-toggle, #landing-sidebar-toggle')" in SIDEBAR
    assert "main.addEventListener('pointerdown', activateLeft)" in SIDEBAR
    assert "main.addEventListener('focusin', activateLeft)" in SIDEBAR
    assert "window.parent.postMessage({ type: 'hermes-split-pane-active' }, window.location.origin)" in INDEX
    assert "event.origin !== window.location.origin" in SIDEBAR
    assert "event.source !== frame.contentWindow" in SIDEBAR
    assert "event.data?.type !== 'hermes-split-pane-active'" in SIDEBAR
    assert "document.body.dataset.activePane = 'right'" in SIDEBAR
    assert 'body.session-split-open[data-active-pane="left"] #main' in LAYOUT
    assert 'body.session-split-open[data-active-pane="right"] #session-split-pane' in LAYOUT
    assert 'body.session-split-open[data-active-pane="left"] #main::after' in LAYOUT
    assert "height: 4px;\n  background: var(--accent);" in LAYOUT


def test_loaded_right_pane_switches_session_without_navigation():
    assert "pane.dataset.ready === 'true' && command" in SIDEBAR
    assert "frame.contentWindow.postMessage(command, window.location.origin)" in SIDEBAR
    assert "frame.addEventListener('load', () => { pane.dataset.ready = 'true'; })" in SIDEBAR
    assert "event.data?.type === 'hermes-split-open-session'" in APP
    assert "selectSession(event.data.sessionId)" in APP


def test_split_close_is_wired():
    assert "closeSessionSplit" in APP
    assert "splitCloseBtn.addEventListener('click', closeSessionSplit)" in APP
    assert "frame.src = 'about:blank'" in SIDEBAR
    assert "document.body.classList.remove('session-split-open')" in SIDEBAR


def test_embedded_pane_hides_parent_navigation():
    assert "document.body.classList.add('split-pane-mode')" in INDEX
    assert "body.split-pane-mode #sidebar" in LAYOUT
    assert "body.split-pane-mode #sidebar-toggle" in LAYOUT
    assert "body.split-pane-mode #main" in LAYOUT
    assert "@media (max-width: 768px)" in LAYOUT


def test_landing_view_stays_inside_left_split_pane():
    expected_rule = """body.session-split-open #landing-view,
body.session-split-open #sidebar.open ~ #main #landing-view {
  position: absolute;
  inset: 0;
  width: auto;
}"""
    assert expected_rule in LANDING


def test_landing_can_open_in_right_split_pane():
    assert 'id="new-chat-split-btn"' not in INDEX
    assert 'id="new-tab-btn"' in INDEX
    assert 'id="landing-new-tab-btn"' in INDEX
    assert "['new-tab-btn', 'landing-new-tab-btn'].forEach" in APP
    assert "btn.addEventListener('click', () => openLandingInSplit())" in APP
    assert "url.searchParams.set('landing', '1')" in SIDEBAR
    assert "_openSplit(url, 'landing', restore, { type: 'hermes-split-open-landing' })" in SIDEBAR
    assert "const forceLanding = document.body.classList.contains('split-pane-mode')" in APP
    assert "new URLSearchParams(location.search).get('landing') === '1'" in RESUME


def test_new_chat_targets_active_pane():
    expected = """export function createSession() {
  if (document.body.classList.contains('session-split-open') &&
      document.body.dataset.activePane === 'right') {
    openLandingInSplit();
    return;
  }"""
    assert expected in SIDEBAR


def test_split_view_is_restored_after_reload():
    assert "const LS_KEY_SPLIT_VIEW = 'hermes_split_view'" in SIDEBAR
    assert "localStorage.setItem(LS_KEY_SPLIT_VIEW, storedValue)" in SIDEBAR
    assert "export async function restoreSessionSplit()" in SIDEBAR
    assert "restoreSessionSplit();" in APP
    assert "localStorage.removeItem(LS_KEY_SPLIT_VIEW)" in SIDEBAR


def test_embedded_pane_does_not_replace_primary_active_session():
    guard = "if (!document.body.classList.contains('split-pane-mode')) {\n"
    assert guard + "          localStorage.setItem('activeSessionId', data.session.id);" in INPUT
    assert guard + "      localStorage.setItem('activeSessionId', pendingContinuation);" in APP
    assert RESUME.count(guard + "    localStorage.setItem('activeSessionId', sessionId);") == 2
    assert guard + "    localStorage.removeItem('activeSessionId');" in SIDEBAR
    assert guard + "    localStorage.setItem('activeSessionId', id);" in SIDEBAR
    assert "persistSplitSession(id);" in APP


if __name__ == "__main__":
    tests = [
        test_split_pane_structure,
        test_session_rows_have_no_split_button,
        test_sidebar_selection_targets_active_pane,
        test_clicking_a_pane_makes_it_active,
        test_loaded_right_pane_switches_session_without_navigation,
        test_split_close_is_wired,
        test_embedded_pane_hides_parent_navigation,
        test_landing_view_stays_inside_left_split_pane,
        test_landing_can_open_in_right_split_pane,
        test_new_chat_targets_active_pane,
        test_split_view_is_restored_after_reload,
        test_embedded_pane_does_not_replace_primary_active_session,
    ]
    for test in tests:
        test()
        print(f"PASS {test.__name__}")
