"""Remote sharing in resolve_scope, and the two merge rules for moved verdict stores.

Seams: sys.modules['app'] is a stub whose read_project_registry returns this test's entries, and
branch_projects._remote_reader is a fake that answers origin URLs by repo folder. Temp folders
stand in for repos (each gets a .git folder).
"""
import os
import subprocess
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import branch_projects  # noqa: E402
import verdict_store  # noqa: E402

URL = "https://example.com/Owner/Tool.git"
SAME_ELSEWHERE = "git@example.com:owner/tool"


class _FakeRemotes:
    """reader(args, cwd): the origin URL for a repo folder; None makes git 'fail' (no origin)."""

    def __init__(self, remotes):
        self.remotes = remotes

    def __call__(self, args, cwd):
        url = self.remotes.get(os.path.realpath(cwd))
        if url is None:
            raise subprocess.CalledProcessError(2, ["git", *args])
        return url + "\n"


class _Base(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = os.path.realpath(tmp.name)
        self.entries = []
        self.remotes = {}
        app_stub = types.ModuleType("app")
        app_stub.read_project_registry = lambda: list(self.entries)
        for patcher in (
            mock.patch.dict(sys.modules, {"app": app_stub}),
            mock.patch.object(branch_projects, "_remote_reader", _FakeRemotes(self.remotes)),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)
        self.active = self._repo("active-checkout", "https://example.com/unrelated/tool.git")

    def _repo(self, name, remote):
        path = os.path.join(self.root, name)
        os.makedirs(os.path.join(path, ".git"), exist_ok=True)
        self.remotes[path] = remote
        return path

    def _pipeline(self, name):
        return os.path.join(self.root, name)

    def _entry(self, label, repo, pipeline=None):
        e = {"label": label, "repoRoot": repo}
        if pipeline:
            e["pipelineDir"] = pipeline
        self.entries.append(e)
        return e

    def _scope(self, repo):
        return branch_projects.resolve_scope(repo, self.active)


class SameRemoteTests(_Base):
    def test_entry_without_pipeline_uses_partner_queue(self):
        pa = self._pipeline("queues-a")
        a = self._repo("a", URL)
        b = self._repo("b", SAME_ELSEWHERE)
        self._entry("A", a, pa)
        self._entry("B", b)
        scope_b = self._scope(b)
        self.assertEqual(scope_b["pipelineDir"], pa)
        self.assertEqual(scope_b["qdir"], Path(pa) / "queue")

    def test_hold_through_either_entry_is_one_file_shown_for_both(self):
        pa = self._pipeline("queues-a")
        a = self._repo("a", URL)
        b = self._repo("b", SAME_ELSEWHERE)
        self._entry("A", a, pa)
        self._entry("B", b)
        scope_a, scope_b = self._scope(a), self._scope(b)
        self.assertEqual(scope_a["qdir"], scope_b["qdir"])
        hold = {"feat": {"abc123": {"verdict": "hold", "source": "chat", "verifiedAt": "2026-12-01T00:00:00Z"}}}
        verdict_store._atomic_write_json(Path(scope_a["qdir"]) / verdict_store.STORE_NAME, hold)
        self.assertEqual(verdict_store.load_verdicts(scope_b["qdir"]), hold)
        self.assertEqual(verdict_store.load_verdicts(scope_a["qdir"]), hold)

    def test_different_remotes_stay_apart(self):
        pa = self._pipeline("queues-a")
        a = self._repo("a", URL)
        b = self._repo("b", "https://example.com/Other/Tool.git")
        self._entry("A", a, pa)
        self._entry("B", b)
        self.assertEqual(self._scope(b)["qdir"], Path(b) / "queue")

    def test_project_without_remote_is_unchanged(self):
        pa = self._pipeline("queues-a")
        a = self._repo("a", URL)
        b = self._repo("b", None)
        self._entry("A", a, pa)
        self._entry("B", b)
        self.assertEqual(self._scope(b)["qdir"], Path(b) / "queue")

    def test_two_partners_raise_naming_both_labels(self):
        a1 = self._repo("a1", URL)
        a2 = self._repo("a2", SAME_ELSEWHERE)
        b = self._repo("b", URL)
        self._entry("A1", a1, self._pipeline("queues-1"))
        self._entry("A2", a2, self._pipeline("queues-2"))
        self._entry("B", b)
        with self.assertRaises(RuntimeError) as cm:
            self._scope(b)
        self.assertIn("A1", str(cm.exception))
        self.assertIn("A2", str(cm.exception))


class PartnerGuardTests(_Base):
    def test_own_pipeline_dir_is_not_replaced_by_a_partner(self):
        pa = self._pipeline("queues-a")
        pb = self._pipeline("queues-b")
        a = self._repo("a", URL)
        b = self._repo("b", SAME_ELSEWHERE)
        self._entry("A", a, pa)
        self._entry("B", b, pb)
        scope_b = self._scope(b)
        self.assertEqual(scope_b["pipelineDir"], pb)
        self.assertEqual(scope_b["qdir"], Path(pb) / "queue")

    def test_partner_without_git_folder_is_ignored(self):
        pa = self._pipeline("queues-a")
        a = os.path.join(self.root, "a-nogit")
        os.makedirs(a)
        self.remotes[a] = URL
        b = self._repo("b", SAME_ELSEWHERE)
        self._entry("A", a, pa)
        self._entry("B", b)
        self.assertEqual(self._scope(b)["qdir"], Path(b) / "queue")

    def test_partner_without_pipeline_dir_is_ignored(self):
        a = self._repo("a", URL)
        b = self._repo("b", SAME_ELSEWHERE)
        self._entry("A", a)
        self._entry("B", b)
        self.assertEqual(self._scope(b)["qdir"], Path(b) / "queue")

    def test_partner_without_origin_is_not_a_partner(self):
        pa1 = self._pipeline("queues-1")
        pa2 = self._pipeline("queues-2")
        a1 = self._repo("a1", None)
        a2 = self._repo("a2", URL)
        b = self._repo("b", URL)
        self._entry("A1", a1, pa1)
        self._entry("A2", a2, pa2)
        self._entry("B", b)
        self.assertEqual(self._scope(b)["pipelineDir"], pa2)

    def test_only_matching_remote_partner_is_used(self):
        pa1 = self._pipeline("queues-1")
        pa2 = self._pipeline("queues-2")
        a1 = self._repo("a1", "https://example.com/Other/Tool.git")
        a2 = self._repo("a2", URL)
        b = self._repo("b", SAME_ELSEWHERE)
        self._entry("A1", a1, pa1)
        self._entry("A2", a2, pa2)
        self._entry("B", b)
        self.assertEqual(self._scope(b)["pipelineDir"], pa2)


class MoveMergeRuleTests(unittest.TestCase):
    def test_person_record_beats_later_automatic_one(self):
        live = {"feat": {"abc": {"verdict": "hold", "source": "chat", "verifiedAt": "2026-01-01T00:00:00Z"}}}
        pipeline = {"feat": {"abc": {"verdict": "pass", "source": "deterministic", "verifiedAt": "2026-06-01T00:00:00Z"}}}
        merged, conflicts = verdict_store.merge_verdict_records(live, pipeline)
        self.assertEqual(merged["feat"]["abc"]["verdict"], "hold")
        self.assertEqual(conflicts, 1)

    def test_later_automatic_record_wins_between_automatic_ones(self):
        live = {"feat": {"abc": {"verdict": "hold", "source": "worker", "verifiedAt": "2026-01-01T00:00:00Z"}}}
        pipeline = {"feat": {"abc": {"verdict": "pass", "source": "deterministic", "verifiedAt": "2026-06-01T00:00:00Z"}}}
        merged, conflicts = verdict_store.merge_verdict_records(live, pipeline)
        self.assertEqual(merged["feat"]["abc"]["verdict"], "pass")
        self.assertEqual(conflicts, 1)

    def test_identical_records_are_not_a_conflict(self):
        rec = {"verdict": "pass", "source": "worker", "verifiedAt": "2026-03-01T00:00:00Z"}
        merged, conflicts = verdict_store.merge_verdict_records({"f": {"s": dict(rec)}}, {"f": {"s": dict(rec)}})
        self.assertEqual(merged, {"f": {"s": rec}})
        self.assertEqual(conflicts, 0)


if __name__ == "__main__":
    unittest.main()
