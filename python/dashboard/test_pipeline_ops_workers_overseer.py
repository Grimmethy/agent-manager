"""The Workers tab's overseer card (routes/overseer_card.py, GET /api/pipeline-ops-workers). Everything read lives in a temp folder.

Run: .venv/bin/python -m unittest python.dashboard.test_pipeline_ops_workers_overseer -v   (from the repo root)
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

from routes import overseer_card, pipeline_ops_workers  # noqa: E402


def parked(step, action, task):
    return {"outcome": "PARKED", "step": step, "action": action, "taskId": task}


class OverseerCardRoute(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        folder = self.root / "p" / "queue" / "blocked"
        folder.mkdir(parents=True)
        (folder / "w.json").write_text("{}")
        (self.root / "projects.json").write_text(json.dumps([{"label": "p", "repoRoot": str(self.root / "p")}]))
        app = Flask(__name__)
        app.register_blueprint(pipeline_ops_workers.pipeline_ops_workers_bp)
        self.client = app.test_client()

    def get(self, rows):
        ledger = self.root / "overseer.jsonl"
        if rows is not None:
            ledger.write_text("torn\n" + "".join(json.dumps(r) + "\n" for r in rows))
        env = {"HOME": str(self.root), "AGENT_MANAGER_PROJECTS_PATH": str(self.root / "projects.json"), "AGENT_MANAGER_OVERSEER_LEDGER": str(ledger)}
        overseer_card._cache.update(key=None, value=None)
        with mock.patch.dict(os.environ, env, clear=True):
            return self.client.get("/api/pipeline-ops-workers").get_json()["workers"].get("overseer")

    def test_counts_each_task_once_and_only_what_was_really_done(self):
        card = self.get([
            parked("archive", "archived", "a"), parked("archive", "archived", "a"), parked("archive", "would archive", "b"),
            parked("archive", "archive-refused", "c"), parked("archive", "archived", "a2"),
            {"outcome": "ASK-OWNER", "step": "PARKED", "taskId": "n"}, {"outcome": "OTHER", "step": "archive", "action": "archived", "taskId": "z", "note": "PARKED"}, parked("refile", "refiled", "d"), parked("retry", "requeued", "e"),
            parked("reground", "requeued", "f"), parked("fix-group", "requeued", "g"), parked("retry", "would requeue", "h"),
            {"outcome": "ASK-OWNER", "repo": "p", "key": "w", "at": "2026-01-01T00:00:00Z", "action": "owner-list"},
        ])
        self.assertEqual(card["parked"], {"archived": 2, "moved": 1, "retried": 3, "waiting": 1})

    def test_an_unreadable_projects_list_leaves_waiting_unknown(self):
        (self.root / "projects.json").unlink()
        card = self.get([parked("index", "indexed", "a")])
        self.assertEqual(card["parked"], {"archived": 0, "moved": 0, "retried": 0, "waiting": None})

    def test_no_card_without_a_ledger_or_without_parked_rows(self):
        self.assertIsNone(self.get(None))
        self.assertIsNone(self.get([{"outcome": "ASK-OWNER", "repo": "p", "key": "w"}]))


if __name__ == "__main__":
    unittest.main()
