#!/usr/bin/env python3
"""Regression checks for the Codex-style status pet."""
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
INDEX = (ROOT / "static/index.html").read_text(encoding="utf-8")
APP = (ROOT / "static/js/app.js").read_text(encoding="utf-8")
PET = (ROOT / "static/js/pet.js").read_text(encoding="utf-8")
SETTINGS = (ROOT / "static/js/settings.js").read_text(encoding="utf-8")
CSS = (ROOT / "static/css/pet.css").read_text(encoding="utf-8")


def test_pet_is_loaded_and_initialized():
    assert 'href="/static/css/pet.css?v={{VERSION}}"' in INDEX
    assert '"pet": "/static/js/pet.js?v={{VERSION}}"' in INDEX
    assert "import { initPet } from 'pet';" in APP
    assert "initPet();" in APP


def test_pet_tracks_active_stream_state():
    assert "newState.streamingSessions.has(newState.activeSessionId)" in PET
    assert "action.type === 'STREAMING_END'" in PET
    assert "setPetState('working')" in PET
    assert "setPetState('ready')" in PET


def test_pet_can_be_disabled():
    assert "petEnabled: true" in SETTINGS
    assert 'id="setting-pet-enabled"' in SETTINGS
    assert "petEl.hidden = !settings.petEnabled" in PET


def test_pet_respects_motion_preference():
    assert "@media (prefers-reduced-motion: reduce)" in CSS
    assert "body.split-pane-mode.panes-split #hermes-pet" in CSS


if __name__ == "__main__":
    for test in (
        test_pet_is_loaded_and_initialized,
        test_pet_tracks_active_stream_state,
        test_pet_can_be_disabled,
        test_pet_respects_motion_preference,
    ):
        test()
        print(f"PASS {test.__name__}")
