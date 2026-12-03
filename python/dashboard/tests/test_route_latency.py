"""Route latency test (HUB1140 3/4): cold call to /api/adhoc-tasks and /api/queue/pending
over a ~3,000-record fixture queue must each finish in under 3 seconds.

Run: python -m pytest python/dashboard/tests/test_route_latency.py -v
"""
import json
import shutil
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))
sys.path.insert(0, str(HERE))

import app as dash_app  # noqa: E402
from routes import queue_project_filter as qpf  # noqa: E402
from routes.shared_misc import shared_misc_bp  # noqa: E402


# ~3,000 records split across queue states + adhoc, with ~1/3 marked adhoc.
_N_RECORDS = 3_000
_STATES = ("pending", "review", "approved", "blocked")
_ADHOC_FRACTION = 0.3


def _write_task(qdir: Path, state: str, task_id: str, title: str, *, domain: str = None):
    """Write a single task JSON into the given queue state directory."""
    d = qdir / state
    d.mkdir(parents=True, exist_ok=True)
    body = {"id": task_id, "title": title}
    if domain is not None:
        body["domain"] = domain
    (d / f"{task_id}.json").write_text(json.dumps(body), encoding="utf-8")


def _build_fixture(root: Path) -> Path:
    """Create ~3,000 task records across a realistic pipeline/queue layout.

    Returns the pipeline directory (root / "pipeline"). The active project's
    repo root is root / "active-repo" (its queue dir is pipeline / "queue").
    """
    pipeline = root / "pipeline"
    pipeline.mkdir(parents=True, exist_ok=True)
    qdir = pipeline / "queue"

    n_adhoc = int(_N_RECORDS * _ADHOC_FRACTION)
    n_regular = _N_RECORDS - n_adhoc

    # Spread regular tasks across the non-done queue states evenly.
    per_state = n_regular // len(_STATES)
    remainder = n_regular - per_state * len(_STATES)
    for si, state in enumerate(_STATES):
        n_here = per_state + (1 if si < remainder else 0)
        for i in range(n_here):
            _write_task(qdir, state, f"task-{state}-{i:04d}",
                        f"Regular task in {state} #{i}")

    # Adhoc tasks: put most in queue/adhoc, some in pending for realism.
    adhoc_in_adhoc = n_adhoc - n_adhoc // 3
    adhoc_in_pending = n_adhoc // 3
    adhoc_dir = qdir / "adhoc"
    adhoc_dir.mkdir(parents=True, exist_ok=True)
    for i in range(adhoc_in_adhoc):
        _write_task(qdir, "adhoc", f"adhoc-{i:04d}",
                    f"Adhoc task #{i}", domain="adhoc")
    for i in range(adhoc_in_pending):
        _write_task(qdir, "pending", f"adhoc-pending-{i:04d}",
                    f"Adhoc pending #{i}", domain="adhoc")

    # Also drop a few adhoc tasks with id prefix 'adhoc-' but no domain field,
    # mirroring queue-adhoc-task.js's fallback detection.
    for i in range(50):
        _write_task(qdir, "review", f"adhoc-{10_000 + i:04d}",
                    f"Adhoc-by-id #{i}")

    return pipeline


class RouteLatencyTests(unittest.TestCase):
    """Cold-call latency over a 3,000-record queue fixture."""

    def setUp(self):
        tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, tmp, True)
        self.pipeline = _build_fixture(tmp)
        self.qdir = self.pipeline / "queue"
        self.active_repo = tmp / "active-repo"
        self.active_repo.mkdir(exist_ok=True)
        # task-domains.json so adhoc domain is recognized
        (self.pipeline / "task-domains.json").write_text(
            json.dumps({"adhoc": {}}), encoding="utf-8")

        registry = [
            {
                "repoRoot": str(self.active_repo),
                "pipelineDir": str(self.pipeline),
                "domainsPath": str(self.pipeline / "task-domains.json"),
                "label": "active-repo",
            }
        ]
        self._patches = [
            mock.patch.object(dash_app, "queue_dir", return_value=self.qdir),
            mock.patch.object(dash_app, "read_project_registry",
                              return_value=registry),
            mock.patch.object(qpf, "_registry", return_value=registry),
        ]
        for p in self._patches:
            p.start()
            self.addCleanup(p.stop)
        qpf.queue_filter_stats.clear()

        self.flask_app = dash_app.Flask(__name__)
        self.flask_app.register_blueprint(shared_misc_bp)
        self.client = self.flask_app.test_client()

    def _cold_get(self, url):
        """Issue a GET and return (status_code, json_body, elapsed_seconds)."""
        t0 = time.perf_counter()
        resp = self.client.get(url)
        elapsed = time.perf_counter() - t0
        body = resp.get_json()
        self.assertEqual(resp.status_code, 200,
                         f"{url} returned {resp.status_code}: {resp.get_data(as_text=True)[:500]}")
        return resp.status_code, body, elapsed

    def test_adhoc_tasks_cold_call_under_3s(self):
        """Cold call to /api/adhoc-tasks over 3,000 records must complete in < 3s."""
        _, body, elapsed = self._cold_get("/api/adhoc-tasks")
        self.assertLess(elapsed, 3.0,
                        f"/api/adhoc-tasks took {elapsed:.3f}s (fixture has "
                        f"{len(body.get('tasks', []))} adhoc rows)")
        # Sanity: we actually scanned the adhoc dir + every state.
        self.assertGreater(len(body.get("tasks", [])), 0,
                           "expected some adhoc tasks in the fixture")

    def test_queue_pending_cold_call_under_3s(self):
        """Cold call to /api/queue/pending over 3,000 records must complete in < 3s."""
        _, body, elapsed = self._cold_get("/api/queue/pending?project=all&limit=100&offset=0")
        self.assertLess(elapsed, 3.0,
                        f"/api/queue/pending took {elapsed:.3f}s (fixture has "
                        f"{body.get('total', '?')} total pending rows)")
        self.assertIn("items", body)
        self.assertIn("total", body)


if __name__ == "__main__":
    unittest.main()
