"""POST /api/task/drafting/<task_id>/stop (step 1 of 2): sets stopAfterPass and appends a 'stop' history event on the record in its real lane.

Lane resolution only counts a lane that actually holds <task_id>.json (an empty lane that sorts first must not receive a copy), a repeated stop
keeps the flag and appends another event, and a record that leaves its lane mid-request answers 409 and is not recreated. Every path comes from a
temp directory; no real queue is touched.

Run: python3 -m unittest python.dashboard.test_task_stop_route -v   (from the repo root)
"""
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent))

import app  # noqa: E402

ROUTE = "task-bp.api_task_drafting_stop"


class TestDraftingStopRoute(unittest.TestCase):
    def setUp(self):
        self.q = Path(tempfile.mkdtemp()) / "queue"
        self.client = app.app.test_client()
        p = mock.patch.object(app, "queue_dir", return_value=self.q)
        p.start()
        self.addCleanup(p.stop)
        self.tid = "adhoc-stop-1797000000010"

    def put(self, lane, task_id=None):
        d = self.q / "drafting" / lane
        d.mkdir(parents=True, exist_ok=True)
        tid = task_id or self.tid
        (d / f"{tid}.json").write_text(json.dumps({"id": tid, "status": "drafting", "history": []}))

    def record(self, lane):
        return json.loads((self.q / "drafting" / lane / f"{self.tid}.json").read_text())

    def stop(self, task_id=None):
        return self.client.post(f"/api/task/drafting/{task_id or self.tid}/stop", json={})

    def drafting_files(self):
        root = self.q / "drafting"
        return sorted(str(p.relative_to(root)) for p in root.rglob("*") if p.is_file())

    def test_happy_path_sets_flag_appends_stop_and_returns_record(self):
        self.put("lane-a")
        r = self.stop()
        self.assertEqual(r.status_code, 200)
        body = r.get_json()
        self.assertIs(body["stopAfterPass"], True)
        rec = self.record("lane-a")
        self.assertIs(rec["stopAfterPass"], True)
        self.assertEqual(len(rec["history"]), 1)
        self.assertEqual(rec["history"][-1]["type"], "stop")

    def test_lane_order_writes_only_into_the_lane_that_holds_the_record(self):
        # 'a-empty' sorts before 'b-real' and holds no record; a directory-only check would write a copy there.
        (self.q / "drafting" / "a-empty").mkdir(parents=True)
        self.put("b-real")
        r = self.stop()
        self.assertEqual(r.status_code, 200)
        self.assertIs(self.record("b-real")["stopAfterPass"], True)
        self.assertEqual(list((self.q / "drafting" / "a-empty").iterdir()), [])
        self.assertEqual(self.drafting_files(), [f"b-real/{self.tid}.json"])

    def test_unknown_id_returns_404_and_creates_nothing(self):
        self.put("lane-a")
        before = self.drafting_files()
        r = self.stop("adhoc-nope-1797000000099")
        self.assertEqual(r.status_code, 404)
        self.assertEqual(self.drafting_files(), before)
        self.assertNotIn("stopAfterPass", self.record("lane-a"))

    def test_repeated_stop_keeps_flag_and_appends_a_second_event(self):
        self.put("lane-a")
        self.assertEqual(self.stop().status_code, 200)
        r = self.stop()
        self.assertEqual(r.status_code, 200)
        rec = self.record("lane-a")
        self.assertIs(rec["stopAfterPass"], True)
        self.assertEqual([e["type"] for e in rec["history"]], ["stop", "stop"])

    def test_record_leaving_its_lane_mid_request_is_409_and_not_recreated(self):
        self.put("lane-a")
        path = self.q / "drafting" / "lane-a" / f"{self.tid}.json"
        real_read = app.app.view_functions[ROUTE].__globals__["_read_task_json"]

        def read_then_remove(p):
            data = real_read(p)
            path.unlink()  # the lane moves the record after the lookup, before the write
            return data

        with mock.patch.dict(app.app.view_functions[ROUTE].__globals__, {"_read_task_json": read_then_remove}):
            r = self.stop()
        self.assertEqual(r.status_code, 409)
        self.assertFalse(path.exists())
        self.assertEqual(self.drafting_files(), [])


if __name__ == "__main__":
    unittest.main()
