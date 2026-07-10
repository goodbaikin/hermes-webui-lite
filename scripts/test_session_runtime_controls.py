#!/usr/bin/env python3
"""Regression checks for per-session model/reasoning controls."""
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SESSION_PICKER = (ROOT / "static/js/session-model-picker.js").read_text()
MODEL_PICKER = (ROOT / "static/js/model-picker.js").read_text()
STATUSBAR = (ROOT / "static/js/statusbar.js").read_text()


def _function(source: str, name: str) -> str:
    start = source.index(f"function {name}")
    next_function = source.find("\nfunction ", start + 1)
    next_export = source.find("\nexport ", start + 1)
    ends = [end for end in (next_function, next_export) if end >= 0]
    return source[start:min(ends) if ends else len(source)]


def test_reasoning_patch_does_not_pin_the_current_model():
    method = _function(SESSION_PICKER, "applySessionReasoning")
    assert "reasoning_config:" in method
    assert "model:" not in method
    assert "provider:" not in method


def test_stale_session_response_cannot_replace_active_controls():
    method = _function(SESSION_PICKER, "loadActiveSessionRuntime")
    assert "const sessionId = state.activeSessionId" in method
    assert "state.activeSessionId !== sessionId" in method


def test_model_labels_have_one_shared_implementation():
    combined = MODEL_PICKER + SESSION_PICKER + STATUSBAR
    assert combined.count("function shortModelLabel(") == 1
    assert "export function shortModelLabel(" in MODEL_PICKER


if __name__ == "__main__":
    for test in (
        test_reasoning_patch_does_not_pin_the_current_model,
        test_stale_session_response_cannot_replace_active_controls,
        test_model_labels_have_one_shared_implementation,
    ):
        test()
        print(f"PASS {test.__name__}")
