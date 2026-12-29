"""Tests for branch_verdict_log.py (task-side logging of branch verdicts).

Every test works in its own temp queue directory with fake task ids and verdicts, so no live task or hub
record is read or written.

Run: python3 -m unittest python.dashboard.test_branch_verdict_log -v   (from the repo root)
"""
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent))

import branch_verdict_log as blv  # noqa: E402


def task_rec(**extra):
    rec = {"id": "T-1", "promptContext": {}}
    rec.update(extra)
    return rec


class QueueCase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.queue = Path(self.tmp.name) / "queue"
        self.queue.mkdir()

    def put(self, state, task_id, rec):
        d = self.queue / state
        d.mkdir(parents=True, exist_ok=True)
        (d / f"{task_id}.json").write_text(json.dumps(rec), encoding="utf-8")
        return d / f"{task_id}.json"

    def read(self, path):
        return json.loads(Path(path).read_text(encoding="utf-8"))


class ApplyPriorVerdictTests(unittest.TestCase):
    def test_needs_work_from_chat_manual_worker_sets_prior_verdict(self):
        for source in ("chat", "manual", "worker"):
            rec = task_rec()
            changed = blv.apply_prior_verdict(rec, "b1", "needs-work", ["fix it"], source, sha="abc")
            self.assertTrue(changed, source)
            pv = rec["promptContext"]["priorVerdict"]
            self.assertEqual(pv["verdict"], "needs-work")
            self.assertEqual(pv["reasons"], ["fix it"])
            self.assertEqual(pv["sha"], "abc")
            self.assertEqual(pv["source"], source)
            self.assertEqual(pv["branch"], "b1")

    def test_source_gate_ignores_other_sources(self):
        for source in ("bot", "deterministic", "", None):
            rec = task_rec()
            changed = blv.apply_prior_verdict(rec, "b1", "needs-work", ["fix it"], source)
            self.assertFalse(changed, source)
            self.assertNotIn("priorVerdict", rec["promptContext"], source)

    def test_non_dict_prompt_context_is_skipped(self):
        rec = {"id": "T-1", "promptContext": "not a dict"}
        self.assertFalse(blv.apply_prior_verdict(rec, "b1", "needs-work", ["x"], "chat"))
        self.assertEqual(rec["promptContext"], "not a dict")

    def test_merge_clears_existing_prior_verdict(self):
        rec = task_rec()
        blv.apply_prior_verdict(rec, "b1", "needs-work", ["x"], "chat")
        self.assertIn("priorVerdict", rec["promptContext"])
        self.assertTrue(blv.apply_prior_verdict(rec, "b1", "merge", [], "chat"))
        self.assertNotIn("priorVerdict", rec["promptContext"])

    def test_merge_without_prior_verdict_is_noop(self):
        rec = task_rec()
        self.assertFalse(blv.apply_prior_verdict(rec, "b1", "merge", [], "chat"))
        self.assertEqual(rec["promptContext"], {})

    def test_other_verdicts_leave_record_alone(self):
        for verdict in ("hold", "discard", "deterministic-fail"):
            rec = task_rec()
            blv.apply_prior_verdict(rec, "b1", "needs-work", ["x"], "chat")
            before = json.dumps(rec, sort_keys=True)
            self.assertFalse(blv.apply_prior_verdict(rec, "b1", verdict, ["y"], "chat"), verdict)
            self.assertEqual(json.dumps(rec, sort_keys=True), before, verdict)

    def test_reason_count_is_capped_at_eight_in_order(self):
        reasons = [f"r{i}" for i in range(9)]
        rec = task_rec()
        blv.apply_prior_verdict(rec, "b1", "needs-work", reasons, "chat")
        stored = rec["promptContext"]["priorVerdict"]["reasons"]
        self.assertEqual(len(stored), 8)
        self.assertEqual(stored, reasons[:8])

    def test_reason_of_exactly_cap_length_is_kept_whole(self):
        text = "a" * blv._PRIOR_VERDICT_REASON_CHARS
        rec = task_rec()
        blv.apply_prior_verdict(rec, "b1", "needs-work", [text], "chat")
        self.assertEqual(rec["promptContext"]["priorVerdict"]["reasons"], [text])

    def test_long_reason_is_cut_to_char_cap(self):
        text = "x" * (blv._PRIOR_VERDICT_REASON_CHARS + 500)
        rec = task_rec()
        blv.apply_prior_verdict(rec, "b1", "needs-work", [text], "chat")
        stored = rec["promptContext"]["priorVerdict"]["reasons"][0]
        self.assertEqual(len(stored), blv._PRIOR_VERDICT_REASON_CHARS)
        self.assertEqual(stored, text[:blv._PRIOR_VERDICT_REASON_CHARS])


class TaskFileTests(QueueCase):
    def test_earlier_task_dir_wins_when_name_is_in_two_dirs(self):
        self.put("done", "T-1", task_rec())
        pending = self.put("pending", "T-1", task_rec())
        self.assertEqual(blv._task_file(self.queue, "T-1"), pending)

    def test_missing_task_returns_none(self):
        self.assertIsNone(blv._task_file(self.queue, "NOPE"))


class WriteTaskLogTests(QueueCase):
    def test_task_gets_history_and_prior_verdict(self):
        path = self.put("pending", "T-1", task_rec())
        n = blv.write_task_log(self.queue, ["T-1"], None, "b1", "needs-work", ["fix"], "chat", sha="s1")
        self.assertEqual(n, 1)
        rec = self.read(path)
        self.assertEqual(rec["history"][-1]["stage"], "branch-verdict")
        self.assertIn("needs-work", rec["history"][-1]["detail"])
        self.assertEqual(rec["promptContext"]["priorVerdict"]["reasons"], ["fix"])

    def test_hub_gets_history_but_never_prior_verdict(self):
        hub = self.put("adhoc", "HUB0001", task_rec(id="HUB0001"))
        n = blv.write_task_log(self.queue, [], "HUB0001", "b1", "needs-work", ["fix"], "chat")
        self.assertEqual(n, 1)
        rec = self.read(hub)
        self.assertEqual(rec["history"][-1]["stage"], "branch-verdict")
        self.assertNotIn("priorVerdict", rec["promptContext"])

    def test_same_id_listed_twice_is_written_once(self):
        self.put("pending", "T-1", task_rec())
        n = blv.write_task_log(self.queue, ["T-1", "T-1"], None, "b1", "hold", ["r"], "chat")
        self.assertEqual(n, 1)

    def test_missing_task_is_silent_noop(self):
        self.assertEqual(blv.write_task_log(self.queue, ["GHOST"], None, "b1", "hold", ["r"], "chat"), 0)

    def test_no_queue_dir_returns_zero(self):
        self.assertEqual(blv.write_task_log(None, ["T-1"], None, "b1", "hold", ["r"], "chat"), 0)

    def test_unreadable_record_is_reported_in_failed_list(self):
        d = self.queue / "pending"
        d.mkdir(parents=True)
        (d / "T-1.json").write_text("{not json", encoding="utf-8")
        failed = []
        with self.assertLogs(blv.logger, level="WARNING"):
            n = blv.write_task_log(self.queue, ["T-1"], None, "b1", "hold", ["r"], "chat", failed=failed)
        self.assertEqual(n, 0)
        self.assertEqual(failed, ["T-1"])


class AtomicWriteTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.target = Path(self.tmp.name) / "rec.json"

    def test_writes_json_and_leaves_no_temp_file(self):
        blv._atomic_write_json(self.target, {"a": 1})
        self.assertEqual(json.loads(self.target.read_text()), {"a": 1})
        self.assertEqual([p.name for p in Path(self.tmp.name).iterdir()], ["rec.json"])

    def test_failed_replace_keeps_old_content_and_removes_temp(self):
        self.target.write_text(json.dumps({"old": True}))
        with mock.patch("branch_verdict_log.os.replace", side_effect=OSError("boom")):
            with self.assertRaises(OSError):
                blv._atomic_write_json(self.target, {"new": True})
        self.assertEqual(json.loads(self.target.read_text()), {"old": True})
        self.assertEqual([p.name for p in Path(self.tmp.name).iterdir()], ["rec.json"])


if __name__ == "__main__":
    unittest.main()
