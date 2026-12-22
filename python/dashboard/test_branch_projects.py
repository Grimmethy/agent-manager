"""Unmerged Branches across every registered project (branch_projects.py + `?projects=all`).

Nothing here touches a real repo or the network: the per-project recompute and the registry are stubbed.

Run: .venv/bin/python -m unittest python.dashboard.test_branch_projects -v   (from the repo root)
"""
import os
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent))

import app  # noqa: E402
import branch_projects  # noqa: E402


def row(branch, pushed="2026-10-01T00:00:00-06:00"):
    return {"branch": branch, "pushedAt": pushed, "headSha": "sha-" + branch}


class ProjectsCase(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.roots = {}
        for name in ("alpha", "beta", "gamma"):
            r = self.tmp / name
            (r / ".git").mkdir(parents=True)
            self.roots[name] = str(r.resolve())
        (self.tmp / "sub").mkdir()  # in the registry but not its own repo
        self.registry = [
            {"repoRoot": self.roots["alpha"], "pipelineDir": str(self.tmp / "alpha-pipe"), "label": "alpha"},
            {"repoRoot": self.roots["beta"], "pipelineDir": str(self.tmp / "beta-pipe"), "label": "beta"},
            {"repoRoot": self.roots["gamma"], "pipelineDir": str(self.tmp / "gamma-pipe"), "label": "gamma"},
            {"repoRoot": self.roots["beta"], "pipelineDir": str(self.tmp / "beta-pipe"), "label": "beta-dup"},
            {"repoRoot": str(self.tmp / "sub"), "pipelineDir": str(self.tmp), "label": "sub"},
        ]
        with branch_projects._lock:
            self._saved = dict(branch_projects._state)
            for info in branch_projects._retry.values():
                info["timer"].cancel()
            branch_projects._retry.clear()
            branch_projects._state.update({"cache": {}, "thread": None})
            branch_projects._queue[:] = []
            branch_projects._current["root"] = None
        self.addCleanup(self._restore)
        p = mock.patch.object(app, "read_project_registry", lambda: list(self.registry))
        p.start()
        self.addCleanup(p.stop)

    def _restore(self):
        t = branch_projects._state.get("thread")
        if t is not None:
            t.join(5)
        with branch_projects._lock:
            branch_projects._state.clear()
            branch_projects._state.update(self._saved)

    def join(self):
        t = branch_projects._state.get("thread")
        if t is not None:
            t.join(5)

    def test_registry_dedupes_by_real_root_skips_non_repos_and_flags_active(self):
        ps = branch_projects.registered_projects(self.roots["alpha"])
        self.assertEqual([p["label"] for p in ps], ["alpha", "beta", "gamma"])
        self.assertEqual([p["active"] for p in ps], [True, False, False])

    def test_active_project_missing_from_registry_still_listed(self):
        extra = self.tmp / "delta"
        (extra / ".git").mkdir(parents=True)
        ps = branch_projects.registered_projects(str(extra))
        self.assertEqual([p["label"] for p in ps if p["active"]], ["delta"])

    def test_first_call_returns_active_rows_and_names_pending_projects_without_blocking(self):
        gate = threading.Event()

        def slow(**kw):
            gate.wait(5)
            return []
        with mock.patch.object(app, "_list_unmerged_branches_uncached", side_effect=slow):
            rows, pending = branch_projects.combined_branches([row("agent/a1")], self.roots["alpha"])
            self.assertEqual([r["branch"] for r in rows], ["agent/a1"])
            self.assertEqual(rows[0]["project"]["label"], "alpha")
            self.assertTrue(rows[0]["project"]["active"])
            self.assertEqual(sorted(pending), ["beta", "gamma"])
            gate.set()
            self.join()

    def test_active_first_then_other_projects_alphabetical_oldest_push_first(self):
        by_root = {
            self.roots["beta"]: [row("agent/b-new", "2026-10-05T00:00:00-06:00"), row("agent/b-old", "2026-10-02T00:00:00-06:00")],
            self.roots["gamma"]: [row("agent/g1")],
        }
        with mock.patch.object(app, "_list_unmerged_branches_uncached", side_effect=lambda **kw: by_root[kw["repo_root"]]):
            branch_projects.combined_branches([row("agent/a1"), row("agent/a2")], self.roots["alpha"])
            self.join()
            rows, pending = branch_projects.combined_branches([row("agent/a1"), row("agent/a2")], self.roots["alpha"])
        self.assertEqual(pending, [])
        self.assertEqual([r["branch"] for r in rows], ["agent/a1", "agent/a2", "agent/b-old", "agent/b-new", "agent/g1"])
        self.assertEqual([r["project"]["label"] for r in rows], ["alpha", "alpha", "beta", "beta", "gamma"])

    def test_cached_lists_are_not_mutated_by_tagging(self):
        cached = [row("agent/b1")]
        with mock.patch.object(app, "_list_unmerged_branches_uncached", return_value=cached):
            branch_projects.combined_branches([], self.roots["alpha"])
            self.join()
            branch_projects.combined_branches([], self.roots["alpha"])
        self.assertNotIn("project", cached[0])

    def test_one_failing_project_does_not_stop_the_others_and_is_not_retried_every_call(self):
        calls = []

        def stub(**kw):
            calls.append(kw["repo_root"])
            if kw["repo_root"] == self.roots["beta"]:
                raise RuntimeError("fetch failed")
            return [row("agent/g1")]
        with mock.patch.object(app, "_list_unmerged_branches_uncached", side_effect=stub):
            branch_projects.combined_branches([], self.roots["alpha"])
            self.join()
            rows, pending = branch_projects.combined_branches([], self.roots["alpha"])
            self.join()
        self.assertEqual([r["branch"] for r in rows], ["agent/g1"])
        self.assertEqual(pending, [])
        self.assertEqual(sorted(calls), sorted([self.roots["beta"], self.roots["gamma"]]), "each project computed once; the failure waits for its backoff retry")

    def test_other_projects_use_their_own_repo_and_pipeline_dir(self):
        seen = {}
        with mock.patch.object(app, "_list_unmerged_branches_uncached", side_effect=lambda **kw: seen.update({kw["repo_root"]: (kw["pipeline_dir"], kw["force_fetch"])}) or []):
            branch_projects.combined_branches([], self.roots["alpha"])
            self.join()
        self.assertEqual(seen[self.roots["beta"]], (str(self.tmp / "beta-pipe"), True))

    def test_failed_project_becomes_a_notice_and_healthy_project_still_contributes(self):
        now = time.time()
        with branch_projects._lock:
            branch_projects._state["cache"][self.roots["beta"]] = {"at": now, "branches": [], "error": "fetch failed", "pipelineDir": str(self.tmp / "beta-pipe")}
            branch_projects._state["cache"][self.roots["gamma"]] = {"at": now, "branches": [row("agent/g1")], "error": None, "pipelineDir": str(self.tmp / "gamma-pipe")}
        rows, pending, notices = branch_projects.combined_branches_with_notices([row("agent/a1")], self.roots["alpha"])
        self.assertEqual([r["branch"] for r in rows], ["agent/a1", "agent/g1"])
        self.assertEqual(pending, [])
        self.assertEqual(notices, [{"projectId": self.roots["beta"], "message": "fetch failed"}])
        rows2, pending2 = branch_projects.combined_branches([row("agent/a1")], self.roots["alpha"])
        self.assertEqual([r["branch"] for r in rows2], ["agent/a1", "agent/g1"])
        self.assertEqual(pending2, [])

    def test_find_other_project_branch_only_matches_cached_rows(self):
        with mock.patch.object(app, "_list_unmerged_branches_uncached", return_value=[row("agent/b1")]):
            branch_projects.combined_branches([], self.roots["alpha"])
            self.join()
        real, match = branch_projects.find_other_project_branch(self.roots["beta"], "agent/b1")
        self.assertEqual((real, match["branch"]), (self.roots["beta"], "agent/b1"))
        self.assertEqual(branch_projects.find_other_project_branch(self.roots["beta"], "agent/nope"), (None, None))
        self.assertEqual(branch_projects.find_other_project_branch(str(self.tmp / "elsewhere"), "agent/b1"), (None, None))

    def test_empty_cache_scans_preferred_project_first(self):
        seen = []
        with mock.patch.object(app, "_list_unmerged_branches_uncached", side_effect=lambda **kw: seen.append(kw["repo_root"]) or []):
            branch_projects.other_project_branches(self.roots["alpha"], prefer_root=self.roots["gamma"])
            self.join()
        self.assertEqual(seen[0], self.roots["gamma"])
        self.assertEqual(sorted(seen), sorted([self.roots["beta"], self.roots["gamma"]]))

    def test_call_during_running_scan_queues_preferred_project_after_running_one(self):
        delta = self.tmp / "delta"
        (delta / ".git").mkdir(parents=True)
        self.roots["delta"] = str(delta.resolve())
        self.registry.append({"repoRoot": self.roots["delta"], "pipelineDir": str(self.tmp / "delta-pipe"), "label": "delta"})
        gate, started, calls = threading.Event(), threading.Event(), []

        def slow(**kw):
            calls.append(kw["repo_root"])
            started.set()
            gate.wait(5)
            return []
        with mock.patch.object(app, "_list_unmerged_branches_uncached", side_effect=slow):
            branch_projects.other_project_branches(self.roots["alpha"])
            self.assertTrue(started.wait(5))
            self.assertEqual(branch_projects._current["root"], self.roots["beta"])
            branch_projects.other_project_branches(self.roots["alpha"], prefer_root=self.roots["delta"])
            with branch_projects._lock:
                queued = [q["repoRoot"] for q in branch_projects._queue]
            self.assertEqual(queued, [self.roots["delta"], self.roots["gamma"]])
            gate.set()
            self.join()
        self.assertEqual(calls, [self.roots["beta"], self.roots["delta"], self.roots["gamma"]])

    def test_cached_project_is_not_listed_as_pending(self):
        branch_projects._state["cache"][self.roots["beta"]] = {"at": time.time(), "branches": [row("agent/b1")], "error": None}
        with mock.patch.object(app, "_list_unmerged_branches_uncached", return_value=[]):
            _, pending = branch_projects.other_project_branches(self.roots["alpha"])
            self.join()
        self.assertNotIn("beta", pending)
        self.assertEqual(pending, ["gamma"])

    def test_request_refresh_rescans_a_cached_project(self):
        branch_projects._state["cache"][self.roots["beta"]] = {"at": time.time(), "branches": [], "error": None}
        calls = []
        with mock.patch.object(app, "_list_unmerged_branches_uncached", side_effect=lambda **kw: calls.append(kw["repo_root"]) or []):
            branch_projects.request_refresh(self.roots["beta"])
            self.join()
        self.assertEqual(calls, [self.roots["beta"]])

    def test_scan_states_report_scanning_and_queued(self):
        gate, started = threading.Event(), threading.Event()

        def slow(**kw):
            started.set()
            gate.wait(5)
            return []
        with mock.patch.object(app, "_list_unmerged_branches_uncached", side_effect=slow):
            branch_projects.other_project_branches(self.roots["alpha"])
            self.assertTrue(started.wait(5))
            states = {s["label"]: s["state"] for s in branch_projects.project_scan_states(self.roots["alpha"])}
            gate.set()
            self.join()
        self.assertEqual(states, {"beta": "scanning", "gamma": "queued"})

    def test_scan_states_report_ready_and_pending(self):
        branch_projects._state["cache"][self.roots["gamma"]] = {"at": time.time(), "branches": [], "error": None}
        states = {s["label"]: s["state"] for s in branch_projects.project_scan_states(self.roots["alpha"])}
        self.assertEqual(states, {"beta": "pending", "gamma": "ready"})

    def test_held_hub_groups_tags_active_project_when_include_other_projects(self):
        """list_held_hub_groups(include_other_projects=True) must tag the active
        project's own groups too -- the Hub worker drops untagged ones as
        'project undefined is not registered'. Default (no projects=all) must stay
        unchanged.
        """
        active_held = [row("agent/a1"), row("agent/a2")]
        other_held = [row("agent/b1")]
        with mock.patch.object(app, "list_unmerged_branches"), \
             mock.patch.object(app, "get_active_repo_root", return_value=self.roots["alpha"]), \
             mock.patch.dict(app._branch_cache, {"held": active_held, "held_other": {self.roots["beta"]: other_held}, "at": 0, "branches": [], "filled": True, "digest": None, "refreshing": False, "thread": None, "at_": 0}, clear=True):
            groups = app.list_held_hub_groups(include_other_projects=True)
        self.assertEqual(len(groups), 3)
        for g in groups:
            self.assertIn("project", g, "every group must carry a project field")
            self.assertIn("label", g["project"])
            self.assertIn("repoRoot", g["project"])
        active_groups = [g for g in groups if g["project"]["label"] == "alpha"]
        other_groups = [g for g in groups if g["project"]["label"] == "beta"]
        self.assertEqual(len(active_groups), 2)
        self.assertEqual(len(other_groups), 1)
        self.assertEqual(active_groups[0]["project"]["repoRoot"], self.roots["alpha"])
        self.assertEqual(other_groups[0]["project"]["repoRoot"], self.roots["beta"])
        # Default path: no tagging, no project field added
        with mock.patch.object(app, "list_unmerged_branches"), \
             mock.patch.dict(app._branch_cache, {"held": active_held, "held_other": {}, "at": 0, "branches": [], "filled": True, "digest": None, "refreshing": False, "thread": None, "at_": 0}, clear=True):
            default_groups = app.list_held_hub_groups()
        self.assertEqual(len(default_groups), 2)
        for g in default_groups:
            self.assertNotIn("project", g)


if __name__ == "__main__":
    unittest.main()
