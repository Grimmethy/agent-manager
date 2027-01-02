"""Tests for routes/task_amend.py (amend + insert-piece). Run: python3 python/dashboard/tests/test_task_amend.py"""
import ast
import importlib.util
import json
import os
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest import mock

from flask import Flask, jsonify

ROUTE_FILE = Path(__file__).resolve().parents[1] / "routes" / "task_amend.py"
# The route imports sibling modules (prerequisite_repoint, app) from python/dashboard; put that folder on sys.path.
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

# Stub the existing requeue view so the amend route can be tested without the full dashboard.
_stub = types.ModuleType("routes.task")
_stub.requeued = []


def _fake_requeue(state, task_id):
    _stub.requeued.append((state, task_id))
    return jsonify({"ok": True, "requeued": task_id}), 200


_stub.api_task_requeue = _fake_requeue
_stub._qdir_for_request = lambda body=None, queue_only=False: ((Path(os.environ["AGENT_MANAGER_PIPELINE_DIR"]) / "queue") if os.environ.get("AGENT_MANAGER_PIPELINE_DIR") else None, None)
_stub._hub_project_for_request = lambda body=None: (None, None, None)
# The clean-slate helper and its field list come from routes/task.py itself (same list as the blocked path), not a copy.
_TASK_TREE = ast.parse((Path(__file__).resolve().parents[1] / "routes" / "task.py").read_text(encoding="utf-8"))
_CLEAN_NAMES = {"_NC_READMIT_CLEAN_SLATE_FIELDS", "_clean_slate_for_fresh_adhoc_attempt"}
_CLEAN_NODES = [n for n in _TASK_TREE.body if (isinstance(n, ast.Assign) and any(getattr(t, "id", None) in _CLEAN_NAMES for t in n.targets)) or (isinstance(n, ast.FunctionDef) and n.name in _CLEAN_NAMES)]
_CLEAN_NS = {}
exec(compile(ast.Module(body=_CLEAN_NODES, type_ignores=[]), "routes/task.py", "exec"), _CLEAN_NS)
_stub._clean_slate_for_fresh_adhoc_attempt = _CLEAN_NS["_clean_slate_for_fresh_adhoc_attempt"]
sys.modules["routes.task"] = _stub

spec = importlib.util.spec_from_file_location("task_amend_under_test", ROUTE_FILE)
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)


class AmendRouteTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.pdir = Path(self.tmp.name)
        (self.pdir / "queue" / "blocked").mkdir(parents=True)
        (self.pdir / "queue" / "done").mkdir(parents=True)
        self.env = mock.patch.dict(os.environ, {"AGENT_MANAGER_PIPELINE_DIR": str(self.pdir)})
        self.env.start()
        app = Flask(__name__)
        app.register_blueprint(mod.task_amend_bp)
        self.client = app.test_client()
        _stub.requeued.clear()
        self.target = self.pdir / "queue" / "blocked" / "T1.json"
        self.other = self.pdir / "queue" / "blocked" / "T2.json"
        base = {"id": "T1", "promptContext": {"rawText": "Do the thing.\nFiles: a.py"}, "blockedReason": "same blocker", "localRejectCount": 3}
        self.target.write_text(json.dumps(base), encoding="utf-8")
        other = {"id": "T2", "promptContext": {"rawText": "Other."}, "blockedReason": "same blocker"}
        self.other.write_text(json.dumps(other), encoding="utf-8")

    def tearDown(self):
        self.env.stop()
        self.tmp.cleanup()

    def test_amend_edits_only_target_and_clears_block(self):
        r = self.client.post("/api/task/blocked/T1/amend", json={"reason": "fixed", "rawText": "New text.", "files": ["b.py"]})
        self.assertEqual(r.status_code, 200)
        rec = json.loads(self.target.read_text(encoding="utf-8"))
        self.assertEqual(rec["promptContext"]["rawText"], "New text.\nFiles: b.py")
        self.assertIsNone(rec["blockedReason"])
        self.assertEqual(rec["localRejectCount"], 0)
        self.assertEqual([h for h in rec["history"] if h["stage"] == "amended"].__len__(), 1)
        self.assertEqual(_stub.requeued, [("blocked", "T1")])
        # Case A: the other task with the same blocker text is untouched.
        other = json.loads(self.other.read_text(encoding="utf-8"))
        self.assertEqual(other["blockedReason"], "same blocker")
        self.assertNotIn("history", other)

    def test_rawtext_amend_records_replaced_text_in_history(self):
        rec = json.loads(self.target.read_text(encoding="utf-8"))
        rec["promptContext"]["rawText"] = "Do the thing.\nBUILD IT WHOLE, do not split\nFiles: a.py"
        self.target.write_text(json.dumps(rec), encoding="utf-8")
        r = self.client.post("/api/task/blocked/T1/amend", json={"reason": "fixed", "rawText": "New text."})
        self.assertEqual(r.status_code, 200)
        out = json.loads(self.target.read_text(encoding="utf-8"))
        amended = [h for h in out["history"] if h["stage"] == "amended"][-1]
        self.assertIn("BUILD IT WHOLE, do not split", amended["previousRawText"])

    def test_unchanged_raw_text_amend_omits_previous_raw_text(self):
        # Text unchanged: the amended event must not carry previousRawText (kills the 'and -> or' mutant on the guard).
        r = self.client.post("/api/task/blocked/T1/amend", json={"reason": "requeue as is", "rawText": "Do the thing.\nFiles: a.py"})
        self.assertEqual(r.status_code, 200)
        rec = json.loads(self.target.read_text(encoding="utf-8"))
        self.assertEqual(rec["promptContext"]["rawText"], "Do the thing.\nFiles: a.py")
        amended = [h for h in rec["history"] if h["stage"] == "amended"][-1]
        self.assertNotIn("previousRawText", amended)

    def test_changed_raw_text_amend_records_exact_previous_text(self):
        r = self.client.post("/api/task/blocked/T1/amend", json={"reason": "fixed", "rawText": "New text."})
        self.assertEqual(r.status_code, 200)
        rec = json.loads(self.target.read_text(encoding="utf-8"))
        amended = [h for h in rec["history"] if h["stage"] == "amended"][-1]
        self.assertEqual(amended["previousRawText"], "Do the thing.\nFiles: a.py")

    def test_rejects_done_and_archived_without_writing(self):
        for state in ("done", "archived"):
            before = self.target.read_text(encoding="utf-8")
            r = self.client.post(f"/api/task/{state}/T1/amend", json={"reason": "x", "rawText": "y"})
            self.assertEqual(r.status_code, 400)
            self.assertEqual(self.target.read_text(encoding="utf-8"), before)
        self.assertEqual(_stub.requeued, [])

    def test_requires_reason(self):
        r = self.client.post("/api/task/blocked/T1/amend", json={"rawText": "y"})
        self.assertEqual(r.status_code, 400)
        self.assertNotIn("history", json.loads(self.target.read_text(encoding="utf-8")))

    def test_requires_rawtext_or_files(self):
        r = self.client.post("/api/task/blocked/T1/amend", json={"reason": "x"})
        self.assertEqual(r.status_code, 400)
        self.assertNotIn("history", json.loads(self.target.read_text(encoding="utf-8")))

    def test_missing_task_is_404(self):
        r = self.client.post("/api/task/blocked/NOPE/amend", json={"reason": "x", "rawText": "y"})
        self.assertEqual(r.status_code, 404)


class AmendUnclaimedTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.pdir = Path(self.tmp.name)
        for st in ("adhoc", "pending"):
            (self.pdir / "queue" / st).mkdir(parents=True)
        self.env = mock.patch.dict(os.environ, {"AGENT_MANAGER_PIPELINE_DIR": str(self.pdir)})
        self.env.start()
        app = Flask(__name__)
        app.register_blueprint(mod.task_amend_bp)
        self.client = app.test_client()
        _stub.requeued.clear()

    def tearDown(self):
        self.env.stop()
        self.tmp.cleanup()

    def _write(self, state, tid, extra=None):
        rec = {"id": tid, "promptContext": {"rawText": "Old text."}}
        rec.update(extra or {})
        (self.pdir / "queue" / state / f"{tid}.json").write_text(json.dumps(rec), encoding="utf-8")
        return self.pdir / "queue" / state / f"{tid}.json"

    def test_unclaimed_adhoc_and_pending_are_amended_with_source_state(self):
        for state, tid in (("adhoc", "A1"), ("pending", "P1")):
            f = self._write(state, tid)
            r = self.client.post(f"/api/task/{state}/{tid}/amend", json={"reason": "file gone", "rawText": "New text."})
            self.assertEqual(r.status_code, 200, state)
            rec = json.loads(f.read_text(encoding="utf-8"))
            self.assertEqual(rec["promptContext"]["rawText"], "New text.")
            last = rec["history"][-1]
            self.assertEqual(last["stage"], "amended")
            self.assertEqual(last["from"], state)
        self.assertEqual(_stub.requeued, [], "an unclaimed task is already in its state: no requeue, so no 409")
        self.assertTrue(r.get_json()["amended"])

    def test_claimed_adhoc_and_pending_are_refused_without_writing(self):
        for state, tid in (("adhoc", "A2"), ("pending", "P2")):
            f = self._write(state, tid, {"claimedBy": "worker-1"})
            before = f.read_text(encoding="utf-8")
            r = self.client.post(f"/api/task/{state}/{tid}/amend", json={"reason": "x", "rawText": "y"})
            self.assertEqual(r.status_code, 400, state)
            self.assertIn("claimed", r.get_json()["error"])
            self.assertEqual(f.read_text(encoding="utf-8"), before)
        self.assertEqual(_stub.requeued, [])


class NodeLeaseHoldTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.pdir = Path(self.tmp.name)
        self.nodes = self.pdir / "nodes"
        (self.pdir / "queue" / "pending").mkdir(parents=True)
        self.env = mock.patch.dict(os.environ, {"AGENT_MANAGER_PIPELINE_DIR": str(self.pdir), "AGENT_MANAGER_NODES_DIR": str(self.nodes)})
        self.env.start()
        app = Flask(__name__)
        app.register_blueprint(mod.task_amend_bp)
        self.client = app.test_client()
        _stub.requeued.clear()

    def tearDown(self):
        self.env.stop()
        self.tmp.cleanup()

    def _write(self, tid, extra=None):
        rec = {"id": tid, "promptContext": {"rawText": "Old text."}}
        rec.update(extra or {})
        f = self.pdir / "queue" / "pending" / f"{tid}.json"
        f.write_text(json.dumps(rec), encoding="utf-8")
        return f

    def _ledger(self, payload):
        self.nodes.mkdir(parents=True, exist_ok=True)
        (self.nodes / "leases.json").write_text(payload, encoding="utf-8")

    def _amend(self, tid):
        return self.client.post(f"/api/task/pending/{tid}/amend", json={"reason": "fix", "rawText": "New text."})

    def test_record_leased_to_node_refuses_and_keeps_bytes(self):
        f = self._write("N1", {"leasedTo": "grimm"})
        before = f.read_bytes()
        r = self._amend("N1")
        self.assertEqual(r.status_code, 409)
        self.assertIn("grimm", r.get_json()["error"])
        self.assertEqual(f.read_bytes(), before)

    def test_live_ledger_row_refuses_and_keeps_bytes(self):
        f = self._write("N2")
        self._ledger(json.dumps({"N2": {"taskId": "N2", "nodeId": "grimm", "state": "lent", "expiresAt": "2099-01-01T00:00:00.000Z"}}))
        before = f.read_bytes()
        r = self._amend("N2")
        self.assertEqual(r.status_code, 409)
        self.assertIn("grimm", r.get_json()["error"])
        self.assertEqual(f.read_bytes(), before)

    def test_unleased_task_is_amended_as_today(self):
        self._write("N3")
        r = self._amend("N3")
        self.assertEqual(r.status_code, 200)
        self.assertTrue(r.get_json()["amended"])

    def test_unreadable_ledger_refuses_and_keeps_bytes(self):
        f = self._write("N4")
        self._ledger("{oops")
        before = f.read_bytes()
        r = self._amend("N4")
        self.assertEqual(r.status_code, 409)
        self.assertIn("cannot be read", r.get_json()["error"])
        self.assertEqual(f.read_bytes(), before)


class AmendCleanSlateTests(unittest.TestCase):
    STALE = {"priorPartialDiff": "diff --git a/x b/x", "isAgenticContinuation": True, "agenticContinuationCount": 2, "premiseReadmitCount": 1}

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.pdir = Path(self.tmp.name)
        for st in ("adhoc", "pending"):
            (self.pdir / "queue" / st).mkdir(parents=True)
        self.env = mock.patch.dict(os.environ, {"AGENT_MANAGER_PIPELINE_DIR": str(self.pdir)})
        self.env.start()
        app = Flask(__name__)
        app.register_blueprint(mod.task_amend_bp)
        self.client = app.test_client()
        _stub.requeued.clear()

    def tearDown(self):
        self.env.stop()
        self.tmp.cleanup()

    def _write(self, state, tid, extra):
        rec = {"id": tid, "promptContext": {"rawText": "Old text."}, "history": [{"stage": "queued", "at": "2026-12-01T00:00:00+00:00"}]}
        rec.update(extra)
        f = self.pdir / "queue" / state / f"{tid}.json"
        f.write_text(json.dumps(rec), encoding="utf-8")
        return f

    def test_new_rawtext_strips_stale_plan_fields_in_pending_and_adhoc(self):
        for state, tid in (("pending", "S1"), ("adhoc", "S2")):
            f = self._write(state, tid, dict(self.STALE))
            r = self.client.post(f"/api/task/{state}/{tid}/amend", json={"reason": "rewritten", "rawText": "New text."})
            self.assertEqual(r.status_code, 200, state)
            rec = json.loads(f.read_text(encoding="utf-8"))
            for field in self.STALE:
                self.assertNotIn(field, rec, f"{state}: {field}")
            self.assertEqual(rec["promptContext"]["rawText"], "New text.")
            self.assertEqual(rec["history"][0]["stage"], "queued")
            self.assertEqual(rec["history"][-1]["stage"], "amended")

    def test_text_free_amend_keeps_stale_plan_fields(self):
        f = self._write("pending", "S3", dict(self.STALE))
        r = self.client.post("/api/task/pending/S3/amend", json={"reason": "file list fix", "files": ["b.py"]})
        self.assertEqual(r.status_code, 200)
        rec = json.loads(f.read_text(encoding="utf-8"))
        for field, value in self.STALE.items():
            self.assertEqual(rec[field], value, field)
        self.assertEqual(rec["history"][-1]["stage"], "amended")


class BlocksAmendTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.pdir = Path(self.tmp.name)
        (self.pdir / "queue" / "adhoc").mkdir(parents=True)
        self.env = mock.patch.dict(os.environ, {"AGENT_MANAGER_PIPELINE_DIR": str(self.pdir)})
        self.env.start()
        app = Flask(__name__)
        app.register_blueprint(mod.task_amend_bp)
        self.client = app.test_client()
        _stub.requeued.clear()
        self.f = self.pdir / "queue" / "adhoc" / "B1.json"
        self.f.write_text(json.dumps({"id": "B1", "promptContext": {"rawText": "Old text."}}), encoding="utf-8")

    def tearDown(self):
        self.env.stop()
        self.tmp.cleanup()

    def test_blocks_stored_with_one_history_line_and_text_unchanged(self):
        r = self.client.post("/api/task/adhoc/B1/amend", json={"reason": "critical feature waits", "blocks": [" F1 ", "F2", "F1"]})
        self.assertEqual(r.status_code, 200)
        rec = json.loads(self.f.read_text(encoding="utf-8"))
        self.assertEqual(rec["blocks"], ["F1", "F2"])
        self.assertEqual(rec["promptContext"]["rawText"], "Old text.")
        lines = [h for h in rec["history"] if h["stage"] == "blocks-amended"]
        self.assertEqual(len(lines), 1)
        self.assertIn("-> F1, F2", lines[0]["detail"])

    def test_invalid_blocks_answer_400_and_write_nothing(self):
        for bad in ("F1", [], ["a b"], ["a/b"], ["x..y"]):
            before = self.f.read_bytes()
            r = self.client.post("/api/task/adhoc/B1/amend", json={"reason": "x", "blocks": bad})
            self.assertEqual(r.status_code, 400, repr(bad))
            self.assertEqual(self.f.read_bytes(), before, repr(bad))

    def test_amend_without_blocks_leaves_blocks_alone(self):
        self.f.write_text(json.dumps({"id": "B1", "promptContext": {"rawText": "Old text."}, "blocks": ["K1"]}), encoding="utf-8")
        r = self.client.post("/api/task/adhoc/B1/amend", json={"reason": "fix", "rawText": "New text."})
        self.assertEqual(r.status_code, 200)
        rec = json.loads(self.f.read_text(encoding="utf-8"))
        self.assertEqual(rec["blocks"], ["K1"])
        self.assertEqual([h for h in rec["history"] if h["stage"] == "blocks-amended"], [])


class AmendGoneAfterWriteTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.pdir = Path(self.tmp.name)
        for st in ("adhoc", "pending"):
            (self.pdir / "queue" / st).mkdir(parents=True)
        self.env = mock.patch.dict(os.environ, {"AGENT_MANAGER_PIPELINE_DIR": str(self.pdir)})
        self.env.start()
        app = Flask(__name__)
        app.register_blueprint(mod.task_amend_bp)
        self.client = app.test_client()
        _stub.requeued.clear()

    def tearDown(self):
        self.env.stop()
        self.tmp.cleanup()

    def test_file_gone_after_write_is_409_naming_new_folder_and_no_copy(self):
        adhoc = self.pdir / "queue" / "adhoc" / "G1.json"
        pending = self.pdir / "queue" / "pending" / "G1.json"
        adhoc.write_text(json.dumps({"id": "G1", "promptContext": {"rawText": "Old."}}), encoding="utf-8")
        real_replace = os.replace

        def promote_after_write(src, dst):
            real_replace(src, dst)
            if Path(dst) == adhoc:
                pending.write_text(adhoc.read_text(encoding="utf-8"), encoding="utf-8")
                adhoc.unlink()

        with mock.patch.object(mod.os, "replace", side_effect=promote_after_write):
            r = self.client.post("/api/task/adhoc/G1/amend", json={"reason": "fix", "rawText": "New."})
        self.assertEqual(r.status_code, 409)
        body = r.get_json()
        self.assertEqual(body["now_in"], "pending")
        self.assertFalse(adhoc.exists())
        copies = list((self.pdir / "queue").rglob("G1.json"))
        self.assertEqual(copies, [pending])


class InsertPieceRouteTests(unittest.TestCase):
    def setUp(self):
        app = Flask(__name__)
        app.register_blueprint(mod.task_amend_bp)
        self.client = app.test_client()

    def test_requires_exactly_one_anchor(self):
        base = {"title": "T", "rawText": "R"}
        r = self.client.post("/api/hub/H1/insert-piece", json=dict(base, before="a", after="b"))
        self.assertEqual(r.status_code, 400)
        r = self.client.post("/api/hub/H1/insert-piece", json=base)
        self.assertEqual(r.status_code, 400)

    def test_cli_error_mapping(self):
        def run_with(stdout, code=1):
            return mock.Mock(stdout=stdout, stderr="", returncode=code)
        body = {"title": "T", "rawText": "R", "before": "a"}
        with mock.patch.object(mod.subprocess, "run", return_value=run_with(json.dumps({"ok": False, "error": "no coordinating hub 'H1'"}) + "\n")):
            self.assertEqual(self.client.post("/api/hub/H1/insert-piece", json=body).status_code, 404)
        with mock.patch.object(mod.subprocess, "run", return_value=run_with(json.dumps({"ok": False, "error": "anchor 'a' is in state done"}) + "\n")):
            self.assertEqual(self.client.post("/api/hub/H1/insert-piece", json=body).status_code, 409)
        with mock.patch.object(mod.subprocess, "run", return_value=run_with(json.dumps({"ok": True, "id": "X"}) + "\n", 0)) as run:
            self.assertEqual(self.client.post("/api/hub/H1/insert-piece", json=body).status_code, 200)
            args = run.call_args[0][0]
            self.assertIn("--before", args)
            self.assertFalse(run.call_args[1].get("shell", False))


if __name__ == "__main__":
    unittest.main()
