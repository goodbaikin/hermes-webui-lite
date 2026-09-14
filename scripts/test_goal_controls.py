#!/usr/bin/env python3
"""Focused wiring checks for session goals and work receipts."""
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
INSPECTOR = (ROOT / "static/js/inspector.js").read_text()
STATUSBAR = (ROOT / "static/js/statusbar.js").read_text()
STREAM = (ROOT / "static/js/stream.js").read_text()
CSS = (ROOT / "static/css/statusbar.css").read_text()
SERVER = (ROOT / "server.py").read_text()


def test_goal_editor_uses_safe_session_endpoints():
    assert "'/sessions/' + encodeURIComponent(sessionId) + '/control'" in INSPECTOR
    assert "'/sessions/' + encodeURIComponent(sessionId) + '/goal'" in INSPECTOR
    assert "'/goal/action'" in INSPECTOR
    assert "data-goal-action=\"continue\"" in INSPECTOR
    assert "goal.gate" not in INSPECTOR
    assert 'application.router.add_put("/api/{path:.*}", proxy)' in SERVER


def test_stream_waits_for_goal_evaluation_and_updates_compact_status():
    assistant = STREAM[STREAM.index("case 'assistant.completed':"):STREAM.index("case 'goal.evaluating':")]
    assert "_fireDone" not in assistant
    assert "case 'run.completed':" in STREAM
    assert "session-control-stream-update" in STREAM
    assert "work-receipt-updated" in STREAM
    assert 'id="session-goal-trigger"' in STATUSBAR
    assert ".goal-chip > span:last-child { display: none; }" in CSS


if __name__ == "__main__":
    for test in (test_goal_editor_uses_safe_session_endpoints,
                 test_stream_waits_for_goal_evaluation_and_updates_compact_status):
        test()
        print(f"PASS {test.__name__}")
