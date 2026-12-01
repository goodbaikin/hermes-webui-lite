#!/usr/bin/env python3
"""Regression checks for context-compression continuation sessions.

Compression creates a child session (title suffix #2/#3) with parent_session_id.
WebUI must render the parent chain and follow the continuation id after the
stream finishes, otherwise the chat appears reset and the next turn starts with
no visible context.
"""
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
MESSAGES_JS = ROOT / "static" / "js" / "messages.js"
STREAM_JS = ROOT / "static" / "js" / "stream.js"
APP_JS = ROOT / "static" / "js" / "app.js"
RESUME_JS = ROOT / "static" / "js" / "resume.js"
INPUT_JS = ROOT / "static" / "js" / "input.js"


def test_messages_follow_parent_session_lineage():
    source = MESSAGES_JS.read_text(encoding="utf-8")
    assert "export async function getSessionLineage" in source
    assert "session.parent_session_id" in source
    assert "return chain.reverse();" in source
    assert "export async function loadLineageMessages" in source
    assert "&include_lineage=true" in source
    assert "await _fetchMessagesForSession(sid" in source
    assert "const visible = merged.slice(-limit);" in source


def test_load_messages_guards_against_stale_session_response():
    source = MESSAGES_JS.read_text(encoding="utf-8")
    assert "const sessionId = opts.sessionId || state.activeSessionId;" in source
    assert "if (!opts.renderEvenIfInactive && sessionId !== state.activeSessionId) return;" in source


def test_stream_surfaces_continuation_session_created_event():
    source = STREAM_JS.read_text(encoding="utf-8")
    assert "case 'session.created'" in source
    assert "session-continuation-created" in source
    assert "newSessionId !== this.sessionId" in source


def test_app_switches_to_pending_continuation_after_stream_finish():
    source = APP_JS.read_text(encoding="utf-8")
    assert "session-continuation-created" in source
    assert "window._pendingContinuationSessionId = newSessionId" in source
    assert "const pendingContinuation = window._pendingContinuationSessionId" in source
    assert "history.replaceState(null, '', '#' + pendingContinuation)" in source
    assert "if (state.activeSessionId) await loadMessages({ sessionId: state.activeSessionId, preserveScroll: true, skipIfStreaming: true });" in source


def test_resumed_stream_refreshes_messages_when_finished():
    source = RESUME_JS.read_text(encoding="utf-8")
    on_done = source[source.index("    onDone: function() {"):source.index("    onError: function(err)")]
    assert "document.dispatchEvent(new CustomEvent('stream-finished'));" in on_done


def test_stream_restore_uses_lineage_loader():
    source = RESUME_JS.read_text(encoding="utf-8")
    assert "loadMessages" in source
    assert "await loadMessages({ sessionId })" in source
    assert "'/sessions/' + sessionId + '/messages?limit=50'" not in source


def test_no_stale_render_message_global_export():
    app_source = APP_JS.read_text(encoding="utf-8")
    input_source = INPUT_JS.read_text(encoding="utf-8")
    assert "window.renderMessage = renderMessage" not in app_source
    assert "import { renderMessage } from 'messages';" in input_source


if __name__ == "__main__":
    tests = [
        test_messages_follow_parent_session_lineage,
        test_load_messages_guards_against_stale_session_response,
        test_stream_surfaces_continuation_session_created_event,
        test_app_switches_to_pending_continuation_after_stream_finish,
        test_resumed_stream_refreshes_messages_when_finished,
        test_stream_restore_uses_lineage_loader,
        test_no_stale_render_message_global_export,
    ]
    for test in tests:
        test()
        print(f"PASS {test.__name__}")
