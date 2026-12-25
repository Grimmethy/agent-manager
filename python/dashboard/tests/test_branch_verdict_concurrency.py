"""Concurrent writers to the verdict store must not lose each other's entries; a refused or empty change must not touch the file.

All queue dirs are temporary. The verdict_recorded journal is replaced by a recorder, so nothing is written outside the temp folder.
"""
import os
import subprocess
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import branch_reverify  # noqa: E402
import branch_verdicts as bv  # noqa: E402
from verdict_store import STORE_NAME  # noqa: E402

DASH = Path(__file__).resolve().parent.parent
SHA = "a" * 40


class VerdictConcurrencyTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.qdir = Path(self.tmp.name) / "queue"
        self.qdir.mkdir()
        self.assertTrue(str(self.qdir).startswith(self.tmp.name))
        self.store = self.qdir / STORE_NAME
        self.emits = []
        patcher = mock.patch.object(bv, "_emit_verdict_event", side_effect=lambda *a: self.emits.append(a))
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_twenty_threads_each_record_another_branch(self):
        errors = []

        def record(i):
            try:
                bv.record_verdict(str(self.qdir), f"agent/t{i}", SHA, "needs-work", ["r"], "manual")
            except Exception as exc:  # noqa: BLE001 -- collected and asserted below
                errors.append(exc)

        threads = [threading.Thread(target=record, args=(i,)) for i in range(20)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        self.assertEqual(errors, [])
        got = bv.load_verdicts(str(self.qdir))
        self.assertEqual(sorted(got), sorted(f"agent/t{i}" for i in range(20)))

    def test_two_processes_each_record_their_own_branches(self):
        script = ("import sys; sys.path.insert(0, '.'); import branch_verdicts as bv; "
                  "p, prefix = sys.argv[1], sys.argv[2]; "
                  "[bv.record_verdict(p, prefix + str(i), 'a' * 40, 'needs-work', ['r'], 'manual') for i in range(15)]")
        env = dict(os.environ, AGENT_MANAGER_QUEUE_EVENTS="off")
        procs = [subprocess.Popen([sys.executable, "-c", script, str(self.qdir), f"agent/p{k}-"],
                                  cwd=str(DASH), env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
                 for k in (0, 1)]
        for proc in procs:
            _, err = proc.communicate(timeout=120)
            self.assertEqual(proc.returncode, 0, err.decode(errors="replace"))
        got = bv.load_verdicts(str(self.qdir))
        expected = {f"agent/p{k}-{i}" for k in (0, 1) for i in range(15)}
        self.assertEqual(set(got), expected)

    def test_demote_beside_record_loses_neither(self):
        bv.record_verdict(str(self.qdir), "agent/A", SHA, "merge", ["ok"], "manual")
        existing = bv.load_verdicts(str(self.qdir))["agent/A"][SHA]
        b = {"mainBranch": "master", "conflictFiles": ["x.py"], "willConflict": True}
        errors = []

        def demote():
            try:
                branch_reverify.Demotion.demote(str(self.qdir), "agent/A", SHA, existing, b)
            except Exception as exc:  # noqa: BLE001
                errors.append(exc)

        def record_many():
            try:
                for i in range(10):
                    bv.record_verdict(str(self.qdir), f"agent/B{i}", SHA, "needs-work", ["r"], "manual")
            except Exception as exc:  # noqa: BLE001
                errors.append(exc)

        threads = [threading.Thread(target=demote), threading.Thread(target=record_many)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        self.assertEqual(errors, [])
        got = bv.load_verdicts(str(self.qdir))
        self.assertEqual(got["agent/A"][SHA]["source"], "deterministic")
        self.assertEqual(got["agent/A"][SHA]["verdict"], "needs-work")
        self.assertEqual({f"agent/B{i}" for i in range(10)} - set(got), set())

    def test_non_json_store_is_untouched_and_refused(self):
        raw = b"{not json"
        self.store.write_bytes(raw)
        with self.assertRaises(bv.VerdictStoreCorruptError):
            bv.record_verdict(str(self.qdir), "agent/x", SHA, "needs-work", ["r"], "manual")
        self.assertEqual(self.store.read_bytes(), raw)
        self.assertEqual(self.emits, [])

    def test_worker_verdict_against_chat_hold_returns_hold_and_writes_nothing(self):
        bv.record_verdict(str(self.qdir), "agent/H", SHA, "hold", ["waits on hub"], "chat")
        before = self.store.read_bytes()
        self.emits.clear()
        rec, written = bv.record_verdict(str(self.qdir), "agent/H", SHA, "needs-work", ["worker found"], "worker")
        self.assertFalse(written)
        self.assertEqual(rec["verdict"], "hold")
        self.assertEqual(rec["source"], "chat")
        self.assertEqual(self.store.read_bytes(), before)
        self.assertEqual(self.emits, [])

    def test_clear_verdict_with_nothing_to_remove_leaves_file_time_alone(self):
        bv.record_verdict(str(self.qdir), "agent/C", SHA, "hold", ["x"], "chat")
        os.utime(self.store, ns=(1, 1))
        self.assertFalse(bv.clear_verdict(str(self.qdir), "agent/C", SHA))
        self.assertEqual(self.store.stat().st_mtime_ns, 1)

    def test_stale_snapshot_cannot_overwrite_a_later_hold(self):
        bv.record_verdict(str(self.qdir), "agent/S", SHA, "merge", ["ok"], "manual")
        existing = bv.load_verdicts(str(self.qdir))["agent/S"][SHA]
        bv.record_verdict(str(self.qdir), "agent/S", SHA, "hold", ["waits on hub"], "chat")
        held = self.store.read_bytes()
        self.emits.clear()
        b = {"mainBranch": "master", "conflictFiles": ["x.py"], "willConflict": True}
        self.assertIsNone(branch_reverify.Demotion.demote(str(self.qdir), "agent/S", SHA, existing, b))
        stale = dict(existing)
        stale["supersedes"] = {"verdict": "merge", "reasons": [], "source": "manual", "verifiedAt": "x"}
        self.assertIsNone(branch_reverify.Demotion.restore(str(self.qdir), "agent/S", SHA, stale))
        self.assertEqual(self.store.read_bytes(), held)
        self.assertEqual(bv.load_verdicts(str(self.qdir))["agent/S"][SHA]["verdict"], "hold")
        self.assertEqual(self.emits, [])


class RouteCorruptStore(unittest.TestCase):
    """The verdict POST routes answer 500 with a reason and leave an unparseable store byte for byte the same."""

    def setUp(self):
        import app  # noqa: WPS433
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.qdir = Path(self.tmp.name) / "queue"
        self.qdir.mkdir()
        self.store = self.qdir / STORE_NAME
        self.raw = b"{not json"
        self.store.write_bytes(self.raw)
        branch = {"branch": "agent/t1", "taskId": "t1", "headSha": SHA, "hub": None, "mainBranch": "master"}
        patches = [
            mock.patch.object(app, "get_active_repo_root", return_value="/repo"),
            mock.patch.object(app, "queue_dir", return_value=self.qdir),
            mock.patch.object(app, "list_unmerged_branches", return_value=[branch]),
            mock.patch.object(app, "_invalidate_branch_cache"),
            mock.patch.object(app, "_run_git", return_value=""),
        ]
        for p in patches:
            p.start()
            self.addCleanup(p.stop)
        self.client = app.app.test_client()

    def test_single_route_answers_500_with_reason_and_store_unchanged(self):
        r = self.client.post("/api/git/branches/agent/t1/verdict", json={"verdict": "merge", "reasons": ["r"], "source": "manual"})
        self.assertEqual(r.status_code, 500)
        body = r.get_json()
        self.assertFalse(body["succeeded"])
        self.assertTrue(body["reason"])
        self.assertEqual(self.store.read_bytes(), self.raw)

    def test_batch_route_item_is_500_with_reason_and_store_unchanged(self):
        r = self.client.post("/api/git/branches/verdicts", json={"verdicts": [{"branch": "agent/t1", "verdict": "merge", "reasons": ["r"], "source": "manual"}]})
        self.assertEqual(r.status_code, 200)
        item = r.get_json()["results"][0]
        self.assertFalse(item["succeeded"])
        self.assertEqual(item["status"], 500)
        self.assertTrue(item["reason"])
        self.assertEqual(self.store.read_bytes(), self.raw)


if __name__ == "__main__":
    unittest.main()
