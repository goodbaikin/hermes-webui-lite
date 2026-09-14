#!/usr/bin/env python3
"""Regression checks for WebUI stream disconnect semantics.

Browser disconnect/reconnect must not send an interrupt upstream. Only an
explicit user stop or a fresh replacement chat is allowed to call abortStream.
"""
from pathlib import Path
import re

ROOT = Path(__file__).resolve().parents[1]
STREAM_JS = ROOT / "static" / "js" / "stream.js"
SIDEBAR_JS = ROOT / "static" / "js" / "sidebar.js"
STREAM_MANAGER_PY = ROOT / "stream_manager.py"


def _extract_method(source: str, signature: str) -> str:
    start = source.index(signature)
    brace = source.index("{", start)
    depth = 0
    for i in range(brace, len(source)):
        if source[i] == "{":
            depth += 1
        elif source[i] == "}":
            depth -= 1
            if depth == 0:
                return source[start : i + 1]
    raise AssertionError(f"method not closed: {signature}")


def test_start_stream_only_interrupts_same_session_replacement():
    source = STREAM_JS.read_text(encoding="utf-8")
    manager_source = source[source.index("class StreamManager") :]
    method = _extract_method(manager_source, "  startStream(sessionId, message, attachments, callbacks, sinceOffset)")
    assert "const isDifferentialSync" in method
    assert "const isFreshChat = !!message && !isDifferentialSync" in method
    assert "const shouldInterruptExisting = isFreshChat && existing.sessionId === sessionId" in method
    assert re.search(r"if \(shouldInterruptExisting\) \{\s*existing\.abortStream\(existing\.sessionId\);\s*\} else \{\s*existing\.disconnect\(\);", method)


def test_disconnect_api_does_not_send_interrupt():
    source = STREAM_JS.read_text(encoding="utf-8")
    method = _extract_method(source, "  disconnect()")
    assert "type: 'interrupt'" not in method
    assert 'type: "interrupt"' not in method
    assert ".send(JSON.stringify" not in method
    assert "this._cleanup();" in method


def test_new_chat_disconnects_without_interrupting_current_stream():
    source = SIDEBAR_JS.read_text(encoding="utf-8")
    method = _extract_method(source, "export function createSession()")
    assert "state.streamingSessions.has(currentId)" in method
    assert "streamClient.disconnect(currentId);" in method
    assert "streamClient.abortStream" not in method
    assert method.index("streamClient.disconnect(currentId);") < method.index(
        "state.dispatch({ type: 'SET_ACTIVE_SESSION', payload: null });"
    )


def test_browser_ws_finally_does_not_stop_sse():
    source = STREAM_MANAGER_PY.read_text(encoding="utf-8")
    start = source.index("        finally:\n            if _push_task")
    end = source.index("        return ws", start)
    finally_block = source[start:end]
    assert "stop_sse" not in finally_block
    assert "remove_browser" in finally_block


def test_interrupt_is_scoped_and_serialized_with_chat():
    source = STREAM_MANAGER_PY.read_text(encoding="utf-8")
    chat_start = source.index('                if msg_type == "chat":')
    interrupt_start = source.index('                elif msg_type == "interrupt":', chat_start)
    next_handler = source.index('                elif msg_type == "get_models":', interrupt_start)
    chat_block = source[chat_start:interrupt_start]
    interrupt_block = source[interrupt_start:next_handler]

    assert "async with stream._lifecycle_lock:" in chat_block
    assert "async with stream._lifecycle_lock:" in interrupt_block
    assert "interrupted = stream.is_current_browser(ws)" in interrupt_block
    assert "if interrupted:" in interrupt_block
    assert '"interrupted": interrupted' in interrupt_block


if __name__ == "__main__":
    tests = [
        test_start_stream_only_interrupts_same_session_replacement,
        test_disconnect_api_does_not_send_interrupt,
        test_new_chat_disconnects_without_interrupting_current_stream,
        test_browser_ws_finally_does_not_stop_sse,
        test_interrupt_is_scoped_and_serialized_with_chat,
    ]
    for test in tests:
        test()
        print(f"PASS {test.__name__}")
