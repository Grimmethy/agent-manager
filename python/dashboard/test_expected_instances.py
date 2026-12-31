"""Worker lanes are one per GPU and named for it; the dashboard's expected-instance list must match
what scripts/launch.sh starts. src/lanes.js is the single definition; app.worker_lane_ids() shells out
to it.

Run: .venv/bin/python -m unittest python.dashboard.test_expected_instances -v
"""
import os
import subprocess
import sys
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent))

import app  # noqa: E402

REPO = Path(__file__).resolve().parents[2]


class ExpectedInstancesTest(unittest.TestCase):
    def setUp(self):
        app._LANE_IDS_CACHE.update(at=0.0, ids=[])
        app._LANE_DEFS_CACHE.update(at=0.0, lanes=[])
        self.addCleanup(lambda: app._LANE_IDS_CACHE.update(at=0.0, ids=[]))
        self.addCleanup(lambda: app._LANE_DEFS_CACHE.update(at=0.0, lanes=[]))
        # The lane caches refresh in the background once they hold a value (swr_cache.py); run that refresh inline so a test never races a thread.
        import swr_cache
        p = mock.patch.object(swr_cache, "run_background", lambda fn: fn())
        p.start()
        self.addCleanup(p.stop)

    def test_expected_ids_are_lanes_plus_reviewer_and_watchdog(self):
        # reviewer and watchdog rows now require an active repo root (get_active_repo_root), so this case sets one.
        defs = [{"id": "worker-3090"}, {"id": "worker-p40"}]
        with mock.patch.object(app, "worker_lane_defs", return_value=defs), \
             mock.patch.object(app, "get_active_repo_root", return_value="/tmp/repo"):
            self.assertEqual(app._expected_instance_ids(), ["worker-3090", "worker-p40", "reviewer", "watchdog"])

    def test_no_repo_root_and_one_cloud_lane_gives_just_that_lane(self):
        # Reviewer and watchdog need an active repo root, so a machine with no project shows only its own lane.
        defs = [{"id": "worker-cloud-claude", "provider": "cloud", "cloud": True}]
        with mock.patch.object(app, "worker_lane_defs", return_value=defs), \
             mock.patch.object(app, "get_active_repo_root", return_value=None):
            self.assertEqual(app._expected_instance_ids(), ["worker-cloud-claude"])

    def test_repo_root_adds_reviewer_and_watchdog(self):
        defs = [{"id": "worker-cloud-claude", "provider": "cloud", "cloud": True}]
        with mock.patch.object(app, "worker_lane_defs", return_value=defs), \
             mock.patch.object(app, "get_active_repo_root", return_value="/tmp/repo"):
            ids = app._expected_instance_ids()
        self.assertIn("reviewer", ids)
        self.assertIn("watchdog", ids)

    def test_unknown_lane_ids_never_appear(self):
        # worker-local and reviewer-ghost are not in the registry, so they must never become cards, with or without a repo root.
        defs = [{"id": "worker-3090"}]
        for root in (None, "/tmp/repo"):
            with mock.patch.object(app, "worker_lane_defs", return_value=defs), \
                 mock.patch.object(app, "get_active_repo_root", return_value=root):
                ids = app._expected_instance_ids()
            self.assertNotIn("worker-local", ids)
            self.assertNotIn("reviewer-ghost", ids)

    def test_empty_registry_and_no_repo_root_gives_no_placeholders(self):
        with mock.patch.object(app, "worker_lane_defs", return_value=[]), \
             mock.patch.object(app, "get_active_repo_root", return_value=None):
            self.assertEqual(app._expected_instance_ids(), [])

    def test_a_lane_that_opts_in_adds_its_review_daemon(self):
        defs = [{"id": "worker-3090", "reviewer": True, "reviewerId": "reviewer"},
                {"id": "worker-p40", "reviewer": True, "reviewerId": "reviewer-p40"},
                {"id": "worker-rx580", "reviewer": False, "reviewerId": "reviewer-rx580"}]
        # reviewer and watchdog rows now require an active repo root (get_active_repo_root), so this case sets one.
        with mock.patch.object(app, "worker_lane_ids", return_value=["worker-3090", "worker-p40", "worker-rx580"]), \
             mock.patch.object(app, "worker_lane_defs", return_value=defs), \
             mock.patch.object(app, "get_active_repo_root", return_value="/tmp/repo"):
            self.assertEqual(app.reviewer_instance_ids(), ["reviewer", "reviewer-p40"])
            self.assertEqual(app._expected_instance_ids(), ["worker-3090", "worker-p40", "worker-rx580", "reviewer", "reviewer-p40", "watchdog"])

    def test_p40_reviewer_env_switch_reaches_the_dashboard_through_lanes_js(self):
        env = {**os.environ, "AGENT_MANAGER_LOCAL_GPU": "3090", "AGENT_MANAGER_P40_OLLAMA_URL": "http://p40:11434",
               "AGENT_MANAGER_P40_MODEL": "m", "AGENT_MANAGER_P40_REVIEWER": "true"}
        with mock.patch.dict(os.environ, env, clear=True), mock.patch.object(app, "read_env_file", return_value={}):
            self.assertEqual(app.reviewer_instance_ids(), ["reviewer", "reviewer-p40"])

    def test_worker_lane_ids_matches_the_node_lane_definition(self):
        """Parity: whatever src/lanes.js says, the dashboard says. One P40 configured -> two lanes."""
        env = {**os.environ, "AGENT_MANAGER_LOCAL_GPU": "3090",
               "AGENT_MANAGER_P40_OLLAMA_URL": "http://p40:11434", "AGENT_MANAGER_P40_MODEL": "m"}
        node_ids = subprocess.run(["node", str(REPO / "src" / "lanes.js"), "--ids"], capture_output=True,
                                  text=True, env=env, timeout=10).stdout.split()
        with mock.patch.dict(os.environ, env, clear=True), \
             mock.patch.object(app, "read_env_file", return_value={}):
            self.assertEqual(app.worker_lane_ids(), node_ids)
        self.assertEqual(node_ids, ["worker-3090", "worker-p40"])

    def test_no_p40_config_means_a_single_lane(self):
        env = {k: v for k, v in os.environ.items() if not k.startswith("AGENT_MANAGER_P40")}
        env["AGENT_MANAGER_LOCAL_GPU"] = "3090"
        with mock.patch.dict(os.environ, env, clear=True), mock.patch.object(app, "read_env_file", return_value={}):
            self.assertEqual(app.worker_lane_ids(), ["worker-3090"])

    def test_falls_back_to_last_good_answer_when_node_is_unavailable(self):
        app._LANE_IDS_CACHE.update(at=-1e9, ids=["worker-3090"])  # stale cache entry
        with mock.patch.object(app.subprocess, "run", side_effect=OSError("no node")):
            self.assertEqual(app.worker_lane_ids(), ["worker-3090"])

    def test_last_resort_when_nothing_is_known(self):
        with mock.patch.object(app.subprocess, "run", side_effect=OSError("no node")):
            self.assertEqual(app.worker_lane_ids(), ["worker-local"])

    def test_worker_lane_defs_matches_the_node_definition_including_a_registry_lane(self):
        """A lane declared only in the lanes registry file shows up, with its preempt/taskClasses, in the dashboard's view too."""
        import json
        import tempfile
        with tempfile.TemporaryDirectory() as td:
            reg = Path(td) / "lanes.json"
            reg.write_text(json.dumps([{"gpu": "rx580", "ollamaUrl": "http://100.96.112.78:11434", "model": "qwen3-vl:8b-instruct",
                                        "taskClasses": ["brain_dump_sort"]}]))
            env = {**os.environ, "AGENT_MANAGER_LOCAL_GPU": "3090", "AGENT_MANAGER_LANES_PATH": str(reg)}
            for k in ("AGENT_MANAGER_P40_OLLAMA_URL", "AGENT_MANAGER_P40_MODEL"):
                env.pop(k, None)
            node_lanes = json.loads(subprocess.run(["node", str(REPO / "src" / "lanes.js")], capture_output=True,
                                                   text=True, env=env, timeout=10).stdout)
            with mock.patch.dict(os.environ, env, clear=True), mock.patch.object(app, "read_env_file", return_value={}):
                self.assertEqual(app.worker_lane_defs(), node_lanes)
        self.assertEqual([l["id"] for l in node_lanes], ["worker-3090", "worker-rx580"])
        self.assertEqual(node_lanes[0]["preempt"], "always")
        self.assertEqual(node_lanes[1]["preempt"], "never")
        self.assertEqual(node_lanes[1]["taskClasses"], ["brain_dump_sort"])

    def test_worker_lane_defs_falls_back_to_last_good_then_empty_when_node_is_unavailable(self):
        with mock.patch.object(app.subprocess, "run", side_effect=OSError("no node")):
            self.assertEqual(app.worker_lane_defs(), [], "nothing known: [] (callers must treat it as unknown, not as no lanes)")
        app._LANE_DEFS_CACHE.update(at=-1e9, lanes=[{"id": "worker-3090", "preempt": "always"}])  # stale cache entry
        with mock.patch.object(app.subprocess, "run", side_effect=OSError("no node")):
            self.assertEqual(app.worker_lane_defs(), [{"id": "worker-3090", "preempt": "always"}])

    def test_expected_ids_come_only_from_the_registry_definitions(self):
        # worker_lane_ids() can name an id the registry defs do not (its 'worker-local' fallback). Placeholders must come from the defs only.
        defs = [{"id": "worker-3090"}]
        with mock.patch.object(app, "worker_lane_defs", return_value=defs), \
             mock.patch.object(app, "worker_lane_ids", return_value=["worker-3090", "worker-local"]), \
             mock.patch.object(app, "get_active_repo_root", return_value=None):
            self.assertEqual(app._expected_instance_ids(), ["worker-3090"])

    def _api_instances_with(self, defs, lane_ids, root=None):
        """GET /api/instances through the Flask test client, with an empty temp instances dir (no heartbeat files). Returns the cards by instanceId."""
        import tempfile
        td = tempfile.TemporaryDirectory()
        self.addCleanup(td.cleanup)
        patches = [
            mock.patch.object(app, "worker_lane_defs", return_value=defs),
            mock.patch.object(app, "worker_lane_ids", return_value=lane_ids),
            mock.patch.object(app, "get_active_repo_root", return_value=root),
            mock.patch.object(app, "instances_dir", return_value=Path(td.name)),
        ]
        for p in patches:
            p.start()
            self.addCleanup(p.stop)
        resp = app.app.test_client().get("/api/instances")
        self.assertEqual(resp.status_code, 200)
        return {r["instanceId"]: r for r in resp.get_json()}

    def test_route_placeholders_come_only_from_this_machines_registry(self):
        cards = self._api_instances_with(defs=[{"id": "worker-3090"}], lane_ids=["worker-3090", "worker-local"])
        self.assertIn("worker-3090", cards)
        self.assertEqual(cards["worker-3090"]["status"], "offline")
        self.assertNotIn("worker-local", cards)
        self.assertNotIn("reviewer", cards)
        self.assertNotIn("watchdog", cards)

    def test_empty_registry_gives_no_fallback_worker_card_through_the_route(self):
        # worker_lane_ids() falls back to ['worker-local'] when node is unavailable; with an empty registry that fallback must never become a card.
        cards = self._api_instances_with(defs=[], lane_ids=["worker-local"])
        self.assertEqual(cards, {})
        self.assertEqual(app._expected_instance_ids(), [])


if __name__ == "__main__":
    unittest.main()
