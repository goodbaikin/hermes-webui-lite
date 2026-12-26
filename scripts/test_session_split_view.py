#!/usr/bin/env python3
"""A tab's iframe must never replace the top window's own active chat."""
from pathlib import Path

JS = Path(__file__).resolve().parents[1] / "static/js"


def read(name):
    return (JS / name).read_text(encoding="utf-8")


def test_embedded_tab_does_not_replace_primary_active_session():
    guard = "if (!document.body.classList.contains('split-pane-mode')) {\n"
    assert guard + "          localStorage.setItem('activeSessionId', data.session.id);" in read("input.js")
    assert guard + "      localStorage.setItem('activeSessionId', pendingContinuation);" in read("app.js")
    assert read("resume.js").count(guard + "    localStorage.setItem('activeSessionId', sessionId);") == 2
    assert guard + "    localStorage.removeItem('activeSessionId');" in read("sidebar.js")
    assert guard + "    localStorage.setItem('activeSessionId', id);" in read("sidebar.js")


if __name__ == "__main__":
    test_embedded_tab_does_not_replace_primary_active_session()
    print("PASS test_embedded_tab_does_not_replace_primary_active_session")
