"""Archiving a queued task that others wait on does not release them unless the caller says so (2026-12-14, friction agent-manager ...1797294720472).

An archive of an unfinished task stamps terminalDisposition 'abandoned', and src/dependency-release.js counts that as 'no code is coming', so every task that dependsOn it was
released at once, with no message. Now, with dependents and no choice, the record is archived WITHOUT the stamp and the answer names the dependents; body `dependents: 'release'`
keeps the old behaviour; a reason that re-files the work still moves them to the re-file; no dependents answers exactly as before.

Run: .venv/bin/python -m unittest python.dashboard.test_task_archive_dependents -v   (from the repo root)
"""
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent))

import app  # noqa: E402
from dependency_move import open_dependents  # noqa: E402


class TestArchiveDependents(unittest.TestCase):
    def setUp(self):
        self.q = Path(tempfile.mkdtemp()) / "queue"
        self.client = app.app.test_client()
        p = mock.patch.object(app, "queue_dir", return_value=self.q)
        p.start()
        self.addCleanup(p.stop)
        self.put("adhoc", "adhoc-a-1797000000001")
        self.put("adhoc", "adhoc-b-1797000000002", dependsOn=["adhoc-a-1797000000001"])
        self.put("pending", "adhoc-c-1797000000003", dependsOn=["adhoc-a-1797000000001", "other"])
        self.put("pending", "adhoc-d-1797000000004", dependsOn=["other"])

    def put(self, state, task_id, **extra):
        d = self.q / state
        d.mkdir(parents=True, exist_ok=True)
        (d / f"{task_id}.json").write_text(json.dumps({"id": task_id, "source": "manual", "status": "pending", "history": [], **extra}))

    def archived(self, task_id):
        return json.loads((self.q / "done" / "_archived_no_action" / f"{task_id}.json").read_text())

    def archive(self, task_id, state="adhoc", **body):
        return self.client.post(f"/api/task/{state}/{task_id}/archive", json=body)

    def test_dependents_are_named_and_not_released_without_a_choice(self):
        r = self.archive("adhoc-a-1797000000001")
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.get_json(), {"id": "adhoc-a-1797000000001", "archived": True, "disposition": None,
                                        "dependents": ["adhoc-b-1797000000002", "adhoc-c-1797000000003"], "dependentsReleased": False})
        rec = self.archived("adhoc-a-1797000000001")
        self.assertNotIn("terminalDisposition", rec)
        self.assertNotIn("manualArchive", rec)

    def test_a_shared_branch_step_archived_while_others_wait_releases_nothing(self):
        import subprocess
        self.put("adhoc", "adhoc-a-1797000000001", stacked={"branch": "agent/x"})
        self.archive("adhoc-a-1797000000001")
        rule = Path(__file__).resolve().parents[2] / "src" / "dependency-release.js"
        script = "const r=require(process.argv[1]);process.stdout.write(String(r.defaultReleaseSignals(JSON.parse(require('fs').readFileSync(process.argv[2])))))"
        record = self.q / "done" / "_archived_no_action" / "adhoc-a-1797000000001.json"
        out = subprocess.run(["node", "-e", script, str(rule), str(record)], capture_output=True, text=True, timeout=60)
        self.assertEqual(out.stdout, "false", out.stderr)

    def test_the_keep_choice_is_the_same_as_no_choice(self):
        r = self.archive("adhoc-a-1797000000001", dependents="keep")
        self.assertEqual(r.get_json()["dependentsReleased"], False)
        self.assertNotIn("terminalDisposition", self.archived("adhoc-a-1797000000001"))

    def test_the_release_choice_stamps_abandoned_as_before(self):
        r = self.archive("adhoc-a-1797000000001", dependents="release", reason="not needed")
        self.assertEqual(r.get_json(), {"id": "adhoc-a-1797000000001", "archived": True, "disposition": "abandoned",
                                        "dependents": ["adhoc-b-1797000000002", "adhoc-c-1797000000003"], "dependentsReleased": True})
        self.assertEqual(self.archived("adhoc-a-1797000000001")["terminalDisposition"], "abandoned")

    def test_no_dependents_answers_exactly_as_before(self):
        r = self.archive("adhoc-d-1797000000004")
        self.assertEqual(r.get_json(), {"id": "adhoc-d-1797000000004", "archived": True, "disposition": "abandoned"})

    def test_a_bad_choice_is_refused_and_nothing_moves(self):
        r = self.archive("adhoc-a-1797000000001", dependents="maybe")
        self.assertEqual(r.status_code, 400)
        self.assertTrue((self.q / "adhoc" / "adhoc-a-1797000000001.json").exists())

    def test_a_reason_that_refiles_the_work_still_moves_the_dependents_to_the_refile(self):
        self.put("pending", "adhoc-new-1797000000009")
        r = self.archive("adhoc-a-1797000000001", reason="replaced by adhoc-new-1797000000009")
        body = r.get_json()
        self.assertEqual(body["disposition"], "abandoned")
        self.assertNotIn("dependents", body)
        self.assertIn("dependentsMoved", body)

    def test_an_archive_that_stamps_no_disposition_names_no_dependents(self):
        # a coordinating hub is archived without the 'abandoned' stamp (it is not a give-up state), so it releases nobody and has nobody to name
        self.put("coordinating", "hub-1")
        self.put("pending", "adhoc-e-1797000000005", dependsOn=["hub-1"])
        r = self.archive("hub-1", state="coordinating")
        self.assertEqual(r.status_code, 200, r.get_data(as_text=True))
        self.assertEqual(r.get_json(), {"id": "hub-1", "archived": True, "disposition": None})

    def test_open_dependents_ignores_in_flight_folders_and_its_own_record(self):
        self.put("review", "adhoc-f-1797000000006", dependsOn=["adhoc-a-1797000000001"])
        self.put("adhoc", "adhoc-g-1797000000007", dependsOn="adhoc-a-1797000000001")   # not a list
        self.assertEqual(open_dependents(self.q, "adhoc-a-1797000000001"), ["adhoc-b-1797000000002", "adhoc-c-1797000000003"])


if __name__ == "__main__":
    unittest.main()
