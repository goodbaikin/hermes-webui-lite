#!/usr/bin/env python3
"""Regression checks for streaming UI state transitions."""
from pathlib import Path

APP_JS = Path(__file__).resolve().parents[1] / "static" / "js" / "app.js"


def test_stream_state_actions_refresh_send_button():
    source = APP_JS.read_text(encoding="utf-8")
    assert "action.type === 'STREAMING_START' || action.type === 'STREAMING_END'" in source
    assert "oldState.isStreaming !== newState.isStreaming" not in source


def test_auto_scroll_uses_pre_mutation_position():
    source = APP_JS.read_text(encoding="utf-8")
    assert "let shouldAutoScroll = true;" in source
    assert "if (shouldAutoScroll)" in source
    assert "shouldAutoScroll = chatMessages.scrollHeight - chatMessages.scrollTop - chatMessages.clientHeight < 100;" in source


if __name__ == "__main__":
    for test in (test_stream_state_actions_refresh_send_button, test_auto_scroll_uses_pre_mutation_position):
        test()
        print(f"PASS {test.__name__}")
