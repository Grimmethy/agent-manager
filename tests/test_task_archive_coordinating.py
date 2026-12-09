import json
import sys
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest import mock

REPO = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO / "python" / "dashboard"))
sys.path.insert(0, str(REPO / "python"))

import app as dash  # noqa: E402


class ArchiveCoordinatingTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        self.qdir = root / "queue"
        for s in list(dash.QUEUE_STATES) + ["drafting", "done", "done/_archived_no_action"]:
            (self.qdir / s).mkdir(parents=True, exist_ok=True)
        self.inst = root / "instances"
        self.inst.mkdir()
        for p in (
            mock.patch.object(dash, "queue_dir", return_value=self.qdir),
            mock.patch.object(dash, "instances_dir", return_value=self.inst),
            mock.patch.object(dash, "get_active_repo_root", return_value=str(root)),
        ):
            p.start()
            self.addCleanup(p.stop)
        dash.app.config["TESTING"] = True
        self.client = dash.app.test_client()

    def _put(self, state, tid):
        (self.qdir / state / f"{tid}.json").write_text(json.dumps({"id": tid, "title": tid}), encoding="utf-8")

    def _claim(self, tid, heartbeat):
        (self.inst / "w1.json").write_text(json.dumps({
            "instanceId": "w1", "status": "working", "currentTaskId": tid,
            "lastHeartbeat": heartbeat}), encoding="utf-8")

    def _archive(self, state, tid):
        return self.client.post(f"/api/task/{state}/{tid}/archive", json={"reason": "replaced by a hand carry"})

    def test_a_coordinating_piece_without_claim_archives(self):
        self._put("coordinating", "HUB0131-01-x")
        r = self._archive("coordinating", "HUB0131-01-x")
        self.assertEqual(r.status_code, 200, r.get_data(as_text=True))
        self.assertTrue((self.qdir / "done" / "_archived_no_action" / "HUB0131-01-x.json").is_file())
        self.assertFalse((self.qdir / "coordinating" / "HUB0131-01-x.json").exists())

    def test_b_fresh_claim_refuses_with_log(self):
        self._put("coordinating", "HUB0131-02-y")
        self._claim("HUB0131-02-y", datetime.now(timezone.utc).isoformat())
        with self.assertLogs(level="INFO") as cm:
            r = self._archive("coordinating", "HUB0131-02-y")
        self.assertEqual(r.status_code, 409)
        self.assertTrue((self.qdir / "coordinating" / "HUB0131-02-y.json").is_file())
        self.assertTrue(any("archive-refused" in line and "HUB0131-02-y" in line for line in cm.output))

    def test_c_stale_claim_does_not_block(self):
        self._put("coordinating", "HUB0131-03-z")
        self._claim("HUB0131-03-z", "2000-01-01T00:00:00+00:00")
        r = self._archive("coordinating", "HUB0131-03-z")
        self.assertEqual(r.status_code, 200, r.get_data(as_text=True))

    def test_d_unknown_id_names_folders(self):
        r = self._archive("coordinating", "NO-SUCH-TASK")
        self.assertEqual(r.status_code, 404)
        body = r.get_json()
        self.assertIsInstance(body, dict)
        self.assertIn("searchedFolders", body)
        for s in dash.QUEUE_STATES:
            self.assertIn(s, body["searchedFolders"])

    def test_e_adhoc_piece_still_archives(self):
        self._put("adhoc", "ADHOC-1")
        r = self._archive("adhoc", "ADHOC-1")
        self.assertEqual(r.status_code, 200, r.get_data(as_text=True))

    def test_f_unregistered_project_is_404_json(self):
        with mock.patch.object(dash, "queue_dir", return_value=self.qdir):
            r = self.client.post("/api/task/coordinating/X/archive?project=/no/such/project", json={})
        self.assertEqual(r.status_code, 404)
        self.assertIsNotNone(r.get_json())


if __name__ == "__main__":
    unittest.main()
