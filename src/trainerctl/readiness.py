"""Presentation fixtures for the dashboard's demo view."""
from __future__ import annotations


def demo_rows() -> list[dict]:
    """Presentation fixtures only: no filesystem, game or release operations."""
    return [{
        "game_id": "sample-workspace", "name": "Sample workspace", "status": "research",
        "safety_reviewed": False, "permitted_modes": [], "trainer_version": "0.1.0",
        "releases": [], "stable_channel": None, "beta_channel": None,
        "readiness": [
            {"label": "Trainer manifest", "ok": True, "detail": "Example manifest shown for layout preview"},
            {"label": "Mode review", "ok": False, "detail": "No real game has been reviewed"},
            {"label": "Automated tests", "ok": False, "detail": "No game tests are represented by this demo"},
            {"label": "Manual QA", "ok": False, "detail": "No compatibility evidence recorded"},
        ],
        "next_action": "Configure your workspace, then run trainerctl doctor",
    }]
