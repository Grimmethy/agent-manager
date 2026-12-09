"""A re-filed task's dependents keep waiting for the re-filed work (dependency_move.py, friction agent-manager ...-1796744650111).

Retiring a hub with 'goal re-filed as <id>' (the hub worker's wording) or archiving a task with 'replaced by <id>' (a hand carry) moves every open
dependent's dependsOn onto the new id, with a history line; a reason that names no re-file keeps 'abandoned = satisfied' (nothing moves).

Run: .venv/bin/python -m unittest python.dashboard.test_dependency_move -v
"""
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent))

import app  # noqa: E402
from dependency_move import refiled_ids, move_dependents  # noqa: E402
from dependency_move import cross_project_refiles, held_on  # noqa: E402

HUB = "adhoc-ff-12-lanes-claim-only-1796721512682"
REFILE = "adhoc-re-filed-hub1311-ff-12-lanes-1796743142910"
CARRY = "adhoc-carried-by-hand-ff-12-lanes-1796748616152"
PIECE = "HUB1311-02-rewrite-local-worker-sh"


class TestRefiledIds(unittest.TestCase):
    def test_only_the_ids_right_after_the_phrase_count(self):
        reason = f"hub worker: goal re-filed as {REFILE}; first piece {PIECE} stuck after 3 attempts"
        self.assertEqual(refiled_ids(reason, [HUB]), [REFILE])

    def test_replaced_by_a_list(self):
        a, b = "adhoc-a-1000000000001", "adhoc-b-1000000000002"
        self.assertEqual(refiled_ids(f"replaced by {a}, {b} and {CARRY}"), [a, b, CARRY])

    def test_no_refile_phrase_names_nothing(self):
        self.assertEqual(refiled_ids(f"phantom duplicate of {REFILE}"), [])
        self.assertEqual(refiled_ids(None), [])

    def test_own_id_is_never_its_own_refile(self):
        self.assertEqual(refiled_ids(f"replaced by {HUB}", [HUB]), [])


class RouteBase(unittest.TestCase):
    def setUp(self):
        self.q = Path(tempfile.mkdtemp()) / "queue"
        self.client = app.app.test_client()
        p = mock.patch.object(app, "queue_dir", return_value=self.q)
        p.start()
        self.addCleanup(p.stop)

    def put(self, state, task_id, **extra):
        d = self.q / state
        d.mkdir(parents=True, exist_ok=True)
        (d / f"{task_id}.json").write_text(json.dumps({"id": task_id, "history": [{"stage": "created", "at": "x"}], **extra}))
        return d / f"{task_id}.json"

    def read(self, path):
        return json.loads(path.read_text())


class TestHubRetireMovesDependents(RouteBase):
    def test_goal_refiled_moves_every_open_dependent_and_leaves_in_flight_ones(self):
        self.put("blocked", PIECE)
        self.put("coordinating", HUB, subTasks=[{"id": PIECE}])
        self.put("adhoc", REFILE)
        ff13 = self.put("needs-clarification", "adhoc-ff-13-x-1796721522805", dependsOn=[HUB])
        ff14 = self.put("pending", "adhoc-ff-14-x-1796721532436", dependsOn=["adhoc-other-1000000000003", HUB])
        on_piece = self.put("adhoc", "adhoc-z-1000000000004", dependsOn=[PIECE])
        in_review = self.put("review", "adhoc-r-1000000000005", dependsOn=[HUB])
        r = self.client.post(f"/api/hub/{HUB}/retire", json={"reason": f"hub worker: goal re-filed as {REFILE}; stuck piece {PIECE}"})
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.get_json()["dependentsMoved"]["to"], [REFILE])
        self.assertEqual(self.read(ff13)["dependsOn"], [REFILE])
        self.assertEqual(self.read(ff14)["dependsOn"], ["adhoc-other-1000000000003", REFILE])
        self.assertEqual(self.read(on_piece)["dependsOn"], [REFILE])
        self.assertEqual(self.read(ff13)["history"][-1]["detail"], f"dependency moved to re-filed {REFILE}")
        self.assertEqual(self.read(in_review)["dependsOn"], [HUB])          # in flight: its dependency was already judged

    def test_a_plain_retire_moves_nothing(self):
        self.put("coordinating", HUB, subTasks=[])
        self.put("adhoc", REFILE)
        dep = self.put("pending", "adhoc-d-1000000000006", dependsOn=[HUB])
        r = self.client.post(f"/api/hub/{HUB}/retire", json={"reason": f"phantom: duplicate of {REFILE}"})
        self.assertEqual(r.status_code, 200)
        self.assertEqual(self.read(dep)["dependsOn"], [HUB])
        self.assertNotIn("dependentsMoved", r.get_json())

    def test_a_refile_id_with_no_record_moves_nothing(self):
        self.put("coordinating", HUB, subTasks=[])
        dep = self.put("pending", "adhoc-d-1000000000007", dependsOn=[HUB])
        self.client.post(f"/api/hub/{HUB}/retire", json={"reason": "hub worker: goal re-filed as adhoc-typo-1000000000099"})
        self.assertEqual(self.read(dep)["dependsOn"], [HUB])

    def test_the_refiled_task_never_waits_on_itself(self):
        self.put("coordinating", HUB, subTasks=[])
        refile = self.put("adhoc", REFILE, dependsOn=[HUB])
        self.client.post(f"/api/hub/{HUB}/retire", json={"reason": f"hub worker: goal re-filed as {REFILE}"})
        self.assertEqual(self.read(refile)["dependsOn"], [])
        self.assertIn("this task is its re-file", self.read(refile)["history"][-1]["detail"])


class TestArchiveMovesDependents(RouteBase):
    def test_replaced_by_a_carry_moves_dependents_onto_the_carry(self):
        self.put("needs-clarification", REFILE)
        self.put("done", CARRY, mergedAt="2026-12-08T17:07:23Z")
        dep = self.put("pending", "adhoc-d-1000000000008", dependsOn=[REFILE])
        r = self.client.post(f"/api/task/needs-clarification/{REFILE}/archive", json={"reason": f"replaced by {CARRY} (hand carry)"})
        self.assertEqual(r.status_code, 200)
        self.assertEqual(self.read(dep)["dependsOn"], [CARRY])
        self.assertEqual(r.get_json()["dependentsMoved"]["to"], [CARRY])

    def test_a_give_up_archive_keeps_abandoned_satisfied(self):
        self.put("blocked", REFILE)
        dep = self.put("pending", "adhoc-d-1000000000009", dependsOn=[REFILE])
        r = self.client.post(f"/api/task/blocked/{REFILE}/archive", json={"reason": "not worth chasing"})
        self.assertEqual(self.read(dep)["dependsOn"], [REFILE])
        self.assertNotIn("dependentsMoved", r.get_json())             # a plain archive answers exactly as before


class TestMoveDependentsDirect(unittest.TestCase):
    def test_edit_never_adds_a_record_to_its_own_dependsOn(self):
        from dependency_move import edit_depends_on
        f = Path(tempfile.mkdtemp()) / "adhoc-s-1000000000013.json"
        data = {"id": "adhoc-s-1000000000013", "dependsOn": ["x"]}
        f.write_text(json.dumps(data))
        self.assertEqual(edit_depends_on(f, data, remove=["x"], add=["adhoc-s-1000000000013", "y"], detail="t"), ["y"])

    def test_two_records_that_name_each_other_do_not_loop(self):
        q = Path(tempfile.mkdtemp()) / "queue"
        (q / "pending").mkdir(parents=True)
        a, b = "adhoc-a-1000000000011", "adhoc-b-1000000000012"
        (q / "pending" / f"{a}.json").write_text(json.dumps({"id": a, "dependsOn": [b]}))
        (q / "pending" / f"{b}.json").write_text(json.dumps({"id": b, "dependsOn": [a]}))
        out = move_dependents(q, [a], f"replaced by {b}")
        self.assertEqual(json.loads((q / "pending" / f"{b}.json").read_text())["dependsOn"], [])
        self.assertEqual(sorted(out["moved"]), [b])


class TestCrossProjectHolds(RouteBase):
    def test_cross_project_refiles_parses_the_repo_and_the_id(self):
        x = "adhoc-x-1000000000021"
        self.assertEqual(cross_project_refiles(f"replaced by {x} in agent-manager"), [("agent-manager", x)])

    def test_archive_holds_a_dependent_when_the_replacement_is_in_another_queue(self):
        a, remote = "adhoc-a-1000000000022", "adhoc-r-1000000000023"
        self.put("needs-clarification", a)
        dep = self.put("pending", "adhoc-d-1000000000024", dependsOn=[a])
        r = self.client.post(f"/api/task/needs-clarification/{a}/archive", json={"reason": f"replaced by {remote} in agent-manager"})
        self.assertEqual(r.status_code, 200)
        data = self.read(dep)
        self.assertEqual(data["dependsOn"], [f"agent-manager/{remote}"])
        self.assertEqual(held_on(data), [f"agent-manager/{remote}"])
        self.assertTrue(data["history"][-1]["detail"].startswith("dependency held for agent-manager/"))

    def test_a_mixed_reason_moves_the_local_id_and_holds_the_remote_one(self):
        a, local, remote = "adhoc-a-1000000000025", "adhoc-l-1000000000026", "adhoc-r-1000000000027"
        self.put("adhoc", local)
        dep = self.put("pending", "adhoc-d-1000000000028", dependsOn=[a])
        out = move_dependents(self.q, [a], f"replaced by {local}; replaced by {remote} in agent-manager")
        self.assertEqual(self.read(dep)["dependsOn"], [local, f"agent-manager/{remote}"])
        self.assertEqual(out["to"], [local])
        self.assertEqual(out["held"], {"adhoc-d-1000000000028": [f"agent-manager/{remote}"]})

    def test_a_dependent_in_review_is_not_edited(self):
        a, remote = "adhoc-a-1000000000029", "adhoc-r-1000000000030"
        dep = self.put("review", "adhoc-d-1000000000031", dependsOn=[a])
        out = move_dependents(self.q, [a], f"replaced by {remote} in agent-manager")
        data = self.read(dep)
        self.assertEqual(data["dependsOn"], [a])
        self.assertEqual(len(data["history"]), 1)
        self.assertNotIn("adhoc-d-1000000000031", out["held"])


if __name__ == "__main__":
    unittest.main()
