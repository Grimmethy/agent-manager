"""Owner holds read from the overseer ledger (routes/owner_holds.py, GET /api/owner-holds). Everything read lives in a temp folder.

Run: .venv/bin/python -m unittest python.dashboard.test_owner_holds_overseer -v   (from the repo root)
"""
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from flask import Flask

sys.path.insert(0, str(Path(__file__).parent))

from routes import owner_holds  # noqa: E402


def ask(key, at, action="owner-list", reason="which one?"):
    return {"at": at, "repo": "p", "key": key, "taskId": key, "outcome": "ASK-OWNER", "action": action, "reason": reason, "mode": "on"}


class OverseerHoldsRoute(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        parked = root / "p" / "queue" / "needs-clarification"
        parked.mkdir(parents=True)
        for key in ("asked", "answered"):
            (parked / f"{key}.json").write_text("{}")
        (root / "projects.json").write_text(json.dumps([{"label": "p", "repoRoot": str(root / "p")}]))
        rows = [
            ask("asked", "2026-01-01T00:00:00Z", reason="first"),
            ask("asked", "2026-01-02T00:00:00Z", reason="second"),
            ask("answered", "2026-01-01T00:00:00Z"),
            ask("answered", "2026-01-02T00:00:00Z", action="bot-answer"),
            ask("left", "2026-01-01T00:00:00Z"),
            {"at": "2026-01-03T00:00:00Z", "outcome": "PARKED", "taskId": "asked"},
        ]
        (root / "overseer.jsonl").write_text("not json\n" + "".join(json.dumps(r) + "\n" for r in rows))
        (root / "stalled.jsonl").write_text(
            json.dumps({"at": "2026-01-01T00:00:00Z", "outcome": "HOLD-FOR-OWNER", "taskId": "old-worker", "phase": "result", "question": "q"}) + "\n")
        self.env = {
            "HOME": str(root), "AGENT_MANAGER_PROJECTS_PATH": str(root / "projects.json"),
            "AGENT_MANAGER_OVERSEER_LEDGER": str(root / "overseer.jsonl"), "STALLED_LEDGER_PATH": str(root / "stalled.jsonl"),
            "NEEDSWORK_LEDGER_PATH": str(root / "none"), "HUB_INDEX_PATH": str(root / "none"),
            "OWNER_HOLDS_SWITCH_DIR": str(root / "none"), "AGENT_MANAGER_PIPELINE_DIR": str(root / "none"),
        }
        app = Flask(__name__)
        app.register_blueprint(owner_holds.owner_holds_bp)
        self.client = app.test_client()

    def get(self, mode=None):
        env = dict(self.env, **({"OVERSEER_OWNER_HOLDS": mode} if mode else {}))
        owner_holds._switch_cache.update(key=None, value=None, ts=0)
        with mock.patch.dict(os.environ, env, clear=True):
            return self.client.get("/api/owner-holds").get_json()

    def test_on_gives_one_row_per_parked_task_however_often_it_was_asked(self):
        body = self.get("on")
        self.assertEqual([r["taskId"] for r in body["rows"]], ["asked"])
        row = body["rows"][0]
        self.assertEqual((row["question"], row["at"], row["project"]), ("second", "2026-01-01T00:00:00Z", "p"))
        self.assertEqual(body["bySource"]["stalled"], 1)

    def test_off_by_default_keeps_the_stalled_ledger(self):
        self.assertEqual([r["taskId"] for r in self.get()["rows"]], ["old-worker"])
        self.assertNotIn("overseerParked", self.get())

    def test_dry_run_keeps_the_rows_and_counts_what_on_would_show(self):
        body = self.get("dry-run")
        self.assertEqual([r["taskId"] for r in body["rows"]], ["old-worker"])
        self.assertEqual(body["overseerParked"], 1)

    def test_an_unreadable_projects_list_shows_no_row_and_does_not_fail(self):
        self.env["AGENT_MANAGER_PROJECTS_PATH"] = str(Path(self.env["HOME"]) / "missing")
        self.assertEqual(self.get("on"), {"configured": False})


if __name__ == "__main__":
    unittest.main()
