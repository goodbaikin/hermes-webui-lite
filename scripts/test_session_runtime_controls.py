#!/usr/bin/env python3
"""Regression checks for per-session model/reasoning controls."""
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
INDEX = (ROOT / "static/index.html").read_text()
SESSION_PICKER = (ROOT / "static/js/session-model-picker.js").read_text()
MODEL_PICKER = (ROOT / "static/js/model-picker.js").read_text()
STATUSBAR = (ROOT / "static/js/statusbar.js").read_text()
INSPECTOR = (ROOT / "static/js/inspector.js").read_text()
INPUT = (ROOT / "static/js/input.js").read_text()
APP = (ROOT / "static/js/app.js").read_text()
STORE = (ROOT / "static/js/store.js").read_text()
SIDEBAR = (ROOT / "static/js/sidebar.js").read_text()
PROFILE_PICKER = (ROOT / "static/js/profile-picker.js").read_text()
STATUSBAR_CSS = (ROOT / "static/css/statusbar.css").read_text()


def _function(source: str, name: str) -> str:
    start = source.index(f"function {name}")
    next_function = source.find("\nfunction ", start + 1)
    next_export = source.find("\nexport ", start + 1)
    ends = [end for end in (next_function, next_export) if end >= 0]
    return source[start:min(ends) if ends else len(source)]


def test_reasoning_patch_does_not_pin_the_current_model():
    assert "applySessionRuntime({ reasoning_config: reasoningConfig(effort) })" in SESSION_PICKER
    method = _function(SESSION_PICKER, "applySessionRuntime")
    assert "encodeURIComponent(sessionId), body)" in method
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


def test_landing_runtime_controls_follow_the_input():
    input_start = INDEX.index('<div class="landing-input-box"')
    runtime_start = INDEX.index('<div class="landing-runtime-bar"', input_start)
    runtime = INDEX[runtime_start:INDEX.index('<div id="chat-messages">', runtime_start)]

    assert input_start < runtime_start
    assert 'landing-context-row' not in INDEX
    assert 'landing-profile-picker-trigger' in runtime
    assert 'landing-session-model-picker-trigger' in runtime
    assert 'landing-session-reasoning-picker-trigger' in runtime


def test_profile_picker_follows_the_selected_session():
    assert "currentProfile: activeSession ? (activeSession.profile || 'default')" in STORE
    assert "oldState.currentProfile !== newState.currentProfile" in PROFILE_PICKER
    assert "action?.type === 'SET_PROFILE'" not in PROFILE_PICKER
    assert "PATCH', '/sessions/" not in PROFILE_PICKER
    assert "Sync profile from the selected session" not in SIDEBAR


def test_execution_inspector_is_wired_to_the_status_context():
    assert '"inspector": "/static/js/inspector.js?v={{VERSION}}"' in INDEX
    assert "import { initInspector } from 'inspector';" in APP
    assert 'id="session-inspector-trigger"' in STATUSBAR
    assert "'/inspector'" in INSPECTOR
    assert 'state.activeSessionId !== sessionId' in INSPECTOR
    assert '#inspector-modal-panel' in STATUSBAR_CSS
    assert '@media (max-width: 640px)' in STATUSBAR_CSS


def test_status_context_uses_effective_inspector_usage():
    method = _function(INPUT, "pollSessionUsage")
    assert "'/inspector'" in method
    assert "usage.context_max" in method
    assert "'/available-models'" not in INPUT


if __name__ == "__main__":
    for test in (
        test_reasoning_patch_does_not_pin_the_current_model,
        test_stale_session_response_cannot_replace_active_controls,
        test_model_labels_have_one_shared_implementation,
        test_landing_runtime_controls_follow_the_input,
        test_profile_picker_follows_the_selected_session,
        test_execution_inspector_is_wired_to_the_status_context,
        test_status_context_uses_effective_inspector_usage,
    ):
        test()
        print(f"PASS {test.__name__}")
