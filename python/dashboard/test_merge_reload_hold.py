"""Merge routes hold the reload gate for the whole request (reload_hold.py, routes/pipeline_1_more.py).

A reload asked for while a merge request is in flight must wait until that response is sent and closed. The reloader's trigger is a fake
class method; no process exits (sys.exit is stubbed and asserted never called).

Run: .venv/bin/python -B -m unittest python.dashboard.test_merge_reload_hold -v   (from the repo root)
"""
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent))

try:
    import flask  # noqa: F401
    HAS_FLASK = True
except ImportError:
    HAS_FLASK = False

if HAS_FLASK:
    import app  # noqa: E402
    import branch_projects  # noqa: E402
    import gate_test_support  # noqa: E402
    import reload_hold  # noqa: E402
    import routes.pipeline_1_more as pm  # noqa: E402

BRANCH = "agent/merge-reload-hold-probe-1"
JOIN_S = 10  # failsafe bound so a broken gate fails the test instead of hanging it


class FakeReloaderLoop:
    """Stands in for werkzeug's ReloaderLoop: trigger_reload is the fake original trigger."""
    calls = []

    def trigger_reload(self, filename):
        FakeReloaderLoop.calls.append(filename)


@unittest.skipUnless(HAS_FLASK, "flask is not importable: the merge route needs it")
class MergeRouteReloadHold(unittest.TestCase):
    def setUp(self):
        self.client = gate_test_support.client(self)
        FakeReloaderLoop.calls = []
        exit_patch = mock.patch("sys.exit")
        self.exit_stub = exit_patch.start()
        self.addCleanup(exit_patch.stop)
        reload_hold.uninstall_gate()
        self.assertTrue(reload_hold.install_gate(FakeReloaderLoop))
        self.addCleanup(reload_hold.uninstall_gate)
        patches = [
            mock.patch.object(app, "get_active_repo_root", return_value="/tmp/merge-reload-hold-active-repo"),
            mock.patch.object(pm, "_validate_and_authorize_merge", return_value={"main_branch": "main", "branch": BRANCH}),
            mock.patch.object(pm, "_execute_git_merge", return_value=None),
            mock.patch.object(pm, "_apply_post_merge_side_effects", return_value={"synced": True}),
            mock.patch.object(pm, "_record_merge_in_task_file", return_value=None),
            mock.patch.object(pm, "_record_merge_in_task_log", return_value=None),
            mock.patch.object(branch_projects, "resolve_scope", return_value=None),
            mock.patch.object(app, "_read_plugins_manifest", return_value=[]),
            mock.patch("plugin_process_manager.PluginProcessManager"),
        ]
        for p in patches:
            p.start()
            self.addCleanup(p.stop)

    def post_merge(self, out):
        res = self.client.post(f"/api/git/branches/{BRANCH.replace('/', '%2F')}/merge", json={})
        out["status"] = res.status_code
        out["body"] = res.get_json(silent=True) or {}
        res.close()  # the hold lasts until the response is closed

    def test_a_reload_asked_during_a_merge_waits_for_the_answer_then_runs_once(self):
        started, release = threading.Event(), threading.Event()

        def blocking_merge(ctx):
            started.set()
            release.wait(JOIN_S)

        out = {}
        with mock.patch.object(pm, "_execute_git_merge", side_effect=blocking_merge):
            req = threading.Thread(target=self.post_merge, args=(out,))
            req.start()
            self.assertTrue(started.wait(JOIN_S), "the merge never started")
            with tempfile.TemporaryDirectory() as tmp:
                watched = str(Path(tmp) / "changed_module.py")
                Path(watched).write_text("x = 1\n")
                reload = threading.Thread(target=FakeReloaderLoop().trigger_reload, args=(watched,))
                reload.start()
                reload.join(0.3)
                self.assertTrue(reload.is_alive(), "the reload must wait while the merge is held")
                self.assertEqual(FakeReloaderLoop.calls, [])
                release.set()
                req.join(JOIN_S)
                reload.join(JOIN_S)
        self.assertFalse(req.is_alive())
        self.assertFalse(reload.is_alive())
        self.assertEqual(out["status"], 200)
        self.assertIs(out["body"].get("succeeded"), True)
        self.assertEqual(FakeReloaderLoop.calls, [watched])
        self.exit_stub.assert_not_called()

    def test_a_refused_merge_releases_the_hold_too(self):
        out = {}
        with mock.patch.object(pm, "_execute_git_merge", side_effect=pm.MergeLockBusy()):
            self.post_merge(out)
        self.assertEqual(out["status"], 409)
        reload = threading.Thread(target=FakeReloaderLoop().trigger_reload, args=("changed_module.py",))
        reload.start()
        reload.join(JOIN_S)
        self.assertFalse(reload.is_alive(), "a released hold must not block the reload")
        self.assertEqual(FakeReloaderLoop.calls, ["changed_module.py"])
        self.exit_stub.assert_not_called()


if __name__ == "__main__":
    unittest.main()
