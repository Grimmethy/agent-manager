"""The blocked card's 'held xN' (repeat_hold.py), read through both task routes. Everything lives in a temp dir.

Run from python/dashboard: python -m unittest test_repeat_hold -v
"""
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent))

import app  # noqa: E402

TASK = "adhoc-held-1"
ROW = {"at": "2026-12-28T02:00:00Z", "repo": "r", "key": TASK, "outcome": "NC-SORT", "action": "repeat-block-hold", "repeat": {"count": 4, "reason": "same words"}}


class RepeatHoldTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        self.blocked = root / "queue" / "blocked"
        self.blocked.mkdir(parents=True)
        self.ledger = root / "ledger.jsonl"
        env = root / "agent-manager.env"
        env.write_text(f"AGENT_MANAGER_PIPELINE_DIR={root}\n", encoding="utf-8")
        for p in (mock.patch.object(app, "ENV_FILE_PATH", env), mock.patch.dict(os.environ, {"AGENT_MANAGER_OVERSEER_LEDGER": str(self.ledger)})):
            p.start()
            self.addCleanup(p.stop)
        for k in ("AGENT_MANAGER_REPO_ROOT", "AGENT_MANAGER_PIPELINE_DIR"):
            os.environ.pop(k, None)
        self.client = app.app.test_client()
        self.record("2026-12-28T01:00:00Z")

    def record(self, blocked_at):
        (self.blocked / f"{TASK}.json").write_text(json.dumps({"id": TASK, "blockedReason": "x", "history": [{"stage": "blocked", "at": blocked_at}]}), encoding="utf-8")

    def holds(self, *lines):
        self.ledger.write_text("".join((x if isinstance(x, str) else json.dumps(x)) + "\n" for x in lines), encoding="utf-8")
        out = []
        for url in (f"/api/task/blocked/{TASK}", f"/api/task-anywhere/{TASK}"):
            res = self.client.get(url)
            self.assertEqual(res.status_code, 200, url)
            out.append(res.get_json()["_repeatHold"])
        self.assertEqual(out[0], out[1])
        return out[0]

    def test_a_held_task_carries_its_count_and_reason(self):
        self.assertEqual(self.holds(ROW), {"count": 4, "reason": "same words"})

    def test_no_row_or_another_tasks_row_or_another_action_is_no_hold(self):
        self.assertIsNone(self.holds({**ROW, "key": TASK + "2"}, {**ROW, "action": "would repeat-block-hold"}))

    def test_a_held_task_waiting_in_needs_clarification_shows_it_too(self):
        self.ledger.write_text(json.dumps(ROW) + "\n", encoding="utf-8")
        nc = self.blocked.parent / "needs-clarification"
        nc.mkdir()
        (self.blocked / f"{TASK}.json").rename(nc / f"{TASK}.json")
        for url in (f"/api/task/needs-clarification/{TASK}", f"/api/task-anywhere/{TASK}"):
            self.assertEqual(self.client.get(url).get_json()["_repeatHold"], {"count": 4, "reason": "same words"}, url)

    def test_a_task_in_another_state_gets_no_hold(self):
        self.ledger.write_text(json.dumps(ROW) + "\n", encoding="utf-8")
        pending = self.blocked.parent / "pending"
        pending.mkdir()
        (self.blocked / f"{TASK}.json").rename(pending / f"{TASK}.json")
        self.assertIsNone(self.client.get(f"/api/task/pending/{TASK}").get_json()["_repeatHold"])

    def test_a_malformed_row_is_skipped(self):
        self.assertIsNone(self.holds('{"action": "repeat-block-hold", "key": "' + TASK + '"', {**ROW, "repeat": None}, {**ROW, "repeat": {"count": "many"}}))

    def test_a_block_after_the_hold_ends_it(self):
        self.record("2026-12-28T03:00:00Z")
        self.assertIsNone(self.holds(ROW))


if __name__ == "__main__":
    unittest.main()
