import json
import os
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

from flask import Flask  # noqa: E402
from routes import failures as failures_mod  # noqa: E402

CAUSE = "example-cause"
ROW = {
    "cause": CAUSE,
    "failureCount": 3,
    "tasksHit": 2,
    "firstFailures": 1,
    "firstFailureAt": None,
    "resolvedCount": 0,
    "carries": {"byHand": 0, "sonnet": 1, "opus": 0},
    "taskIds": ["T-1", "T-2"],
    "examples": [],
    "perDay": {},
}

CACHE_BODY = {"rows": [ROW], "resolved": {}, "computedAt": "2025-01-01T00:00:00Z"}


def _proc(returncode, stdout="", stderr=""):
    return subprocess.CompletedProcess(args=[], returncode=returncode, stdout=stdout, stderr=stderr)


class FailuresRoutesTest(unittest.TestCase):
    def setUp(self):
        app = Flask("failures-test", template_folder=os.path.join(HERE, "templates"))
        app.register_blueprint(failures_mod.failures_bp)
        app.config["TESTING"] = True
        self.client = app.test_client()

    # ---- GET /failures: cache-first (NEW) ----

    def test_get_with_fresh_cache_returns_200_with_rows(self):
        """Cache present and fresh → 200 with cached rows, no CLI call."""
        with (
            mock.patch.object(failures_mod, "_read_cache", return_value=(CACHE_BODY, 2)),
            mock.patch.object(failures_mod, "_run_cli") as run,
        ):
            resp = self.client.get("/failures.json")
        self.assertEqual(resp.status_code, 200)
        body = resp.get_json()
        self.assertEqual(body["status"], "ok")
        self.assertEqual(body["rows"], [ROW])
        self.assertEqual(body["ageMinutes"], 2)
        self.assertEqual(body["message"], None)
        run.assert_not_called()

    def test_get_no_cache_returns_200_refreshing_with_one_popen(self):
        """No cache → 200 'refreshing', exactly one Popen spawn."""
        with (
            mock.patch.object(failures_mod, "_read_cache", return_value=(None, None)),
            mock.patch.object(failures_mod, "_acquire_lock", return_value=True),
            mock.patch.object(failures_mod, "Popen") as mock_popen,
        ):
            resp = self.client.get("/failures.json")
        self.assertEqual(resp.status_code, 200)
        body = resp.get_json()
        self.assertEqual(body["status"], "refreshing")
        self.assertEqual(body["rows"], [])
        self.assertEqual(body["resolved"], None)
        self.assertEqual(body["computedAt"], None)
        self.assertEqual(body["ageMinutes"], None)
        self.assertEqual(body["message"], "Refreshing in background")
        self.assertEqual(mock_popen.call_count, 1)
        call_args = mock_popen.call_args[0][0]
        self.assertEqual(call_args[0], "node")
        self.assertIn("--refresh", call_args)
        self.assertIn("--days", call_args)
        self.assertIn("--lock", call_args)

    def test_get_with_lock_present_returns_200_refreshing_no_popen(self):
        """Lock already held (fresh) → 200 'refreshing', no Popen spawn."""
        with (
            mock.patch.object(failures_mod, "_read_cache", return_value=(None, None)),
            mock.patch.object(failures_mod, "_acquire_lock", return_value=False),
            mock.patch.object(failures_mod, "Popen") as mock_popen,
        ):
            resp = self.client.get("/failures.json")
        self.assertEqual(resp.status_code, 200)
        body = resp.get_json()
        self.assertEqual(body["status"], "refreshing")
        self.assertEqual(body["rows"], [])
        self.assertEqual(body["message"], "Refresh in progress")
        mock_popen.assert_not_called()

    def test_get_stale_cache_triggers_one_popen(self):
        """Cache older than 600 s → one Popen spawn (cache treated as missing)."""
        with (
            mock.patch.object(failures_mod, "_read_cache", return_value=(None, None)),
            mock.patch.object(failures_mod, "_acquire_lock", return_value=True),
            mock.patch.object(failures_mod, "Popen") as mock_popen,
        ):
            resp = self.client.get("/failures.json")
        self.assertEqual(resp.status_code, 200)
        body = resp.get_json()
        self.assertEqual(body["status"], "refreshing")
        self.assertEqual(mock_popen.call_count, 1)

    def test_get_popen_raises_removes_lock_and_returns_error(self):
        """Popen OSError → lock removed, status 'error'."""
        with (
            mock.patch.object(failures_mod, "_read_cache", return_value=(None, None)),
            mock.patch.object(failures_mod, "_acquire_lock", return_value=True),
            mock.patch.object(failures_mod, "Popen", side_effect=OSError("spawn failed")),
            mock.patch.object(failures_mod, "_remove_lock") as rm,
        ):
            resp = self.client.get("/failures.json")
        self.assertEqual(resp.status_code, 200)
        body = resp.get_json()
        self.assertEqual(body["status"], "error")
        self.assertEqual(body["message"], "spawn failed")
        rm.assert_called_once()

    # ---- GET /failures renders the page (the tab's iframe) ----

    def test_page_with_cache_renders_html_with_the_rows_cause(self):
        with (
            mock.patch.object(failures_mod, "_read_cache", return_value=(CACHE_BODY, 2)),
            mock.patch.object(failures_mod, "_run_cli") as run,
        ):
            resp = self.client.get("/failures")
        self.assertEqual(resp.status_code, 200)
        self.assertTrue(resp.content_type.startswith("text/html"), resp.content_type)
        self.assertIn(ROW["cause"], resp.get_data(as_text=True))
        run.assert_not_called()

    def test_page_without_cache_renders_html_saying_it_is_refreshing(self):
        with (
            mock.patch.object(failures_mod, "_read_cache", return_value=(None, None)),
            mock.patch.object(failures_mod, "_acquire_lock", return_value=False),
            mock.patch.object(failures_mod, "Popen") as mock_popen,
        ):
            resp = self.client.get("/failures")
        self.assertEqual(resp.status_code, 200)
        self.assertTrue(resp.content_type.startswith("text/html"), resp.content_type)
        self.assertIn("efresh", resp.get_data(as_text=True))
        mock_popen.assert_not_called()

    # ---- FF-3: the Grill model column and the grouping by Grill model ----

    GRILL = {
        "model": "local/ornith:35b-test",
        "pieces": 4,
        "cleanFirstPass": 1,
        "failedThenPassed": 1,
        "carriedByHand": 1,
        "carriedBySonnet": 0,
        "carriedByOpus": 0,
        "notYetBuilt": 1,
        "firstFailureCauses": {"plan-missing-file": 2},
        "taskIds": ["a", "b", "c", "d"],
    }

    def _grill_cache(self):
        row = dict(ROW, grillModels={"claude/unknown": 2})
        return dict(CACHE_BODY, rows=[row], grillModels=[self.GRILL])

    def test_json_carries_the_grouped_grill_models_from_the_cache(self):
        with mock.patch.object(failures_mod, "_read_cache", return_value=(self._grill_cache(), 1)):
            body = self.client.get("/failures.json").get_json()
        self.assertEqual(body["grillModels"], [self.GRILL])
        self.assertEqual(body["rows"][0]["grillModels"], {"claude/unknown": 2})

    def test_json_without_grill_models_in_the_cache_gives_an_empty_list(self):
        with mock.patch.object(failures_mod, "_read_cache", return_value=(CACHE_BODY, 1)):
            body = self.client.get("/failures.json").get_json()
        self.assertEqual(body["grillModels"], [])

    def test_page_shows_the_grill_model_column_and_a_link_to_the_grouping(self):
        with mock.patch.object(failures_mod, "_read_cache", return_value=(self._grill_cache(), 1)):
            html = self.client.get("/failures").get_data(as_text=True)
        self.assertIn("<th>Grill model</th>", html)
        self.assertIn("claude/unknown: 2", html)
        self.assertIn("group=grill-model", html)
        self.assertNotIn('id="grill-model-table"', html)

    def test_page_grouped_by_grill_model_shows_one_row_per_model(self):
        with mock.patch.object(failures_mod, "_read_cache", return_value=(self._grill_cache(), 1)):
            html = self.client.get("/failures?group=grill-model").get_data(as_text=True)
        self.assertIn('id="grill-model-table"', html)
        self.assertIn("<td>local/ornith:35b-test</td>", html)
        self.assertIn("<td>4</td>", html)
        self.assertIn("plan-missing-file: 2", html)
        self.assertNotIn(ROW["cause"], html)

    # ---- FF-5: the Drafting model grouping ----

    DRAFT = {
        "model": "Haiku",
        "pieces": 6,
        "cleanFirstPass": 3,
        "failedThenPassed": 1,
        "carriedByHand": 1,
        "carriedBySonnet": 0,
        "carriedByOpus": 0,
        "notYetBuilt": 1,
        "runs": 5,
        "medianTurns": 8,
        "maxTurns": 16,
        "taskIds": ["a"],
    }

    def _draft_cache(self, tmpdir, frm="2026-12-10", to="", **extra):
        """Write a fresh drafting cache file for the range into tmpdir and return its path."""
        with mock.patch.object(failures_mod, "_CACHE_DIR", tmpdir):
            cache_file, _ = failures_mod._drafting_paths(frm, to)
        body = {"computedAt": "2026-12-12T00:00:00Z", "from": frm or "2026-12-05", "to": to or "2026-12-12",
                "models": [self.DRAFT], "turnsSource": "model-stats.db", "turnsError": None}
        body.update(extra)
        with open(cache_file, "w", encoding="utf-8") as f:
            json.dump(body, f)
        return cache_file

    def test_drafting_page_from_a_fresh_cache_shows_one_card_per_model_with_turns(self):
        with tempfile.TemporaryDirectory() as d:
            self._draft_cache(d)
            with mock.patch.object(failures_mod, "_CACHE_DIR", d), mock.patch.object(failures_mod, "Popen") as popen:
                resp = self.client.get("/failures?group=drafting-model&from=2026-12-10")
            html = resp.get_data(as_text=True)
        self.assertEqual(resp.status_code, 200)
        self.assertIn('class="dm-card"', html)
        self.assertIn("<h2>Haiku</h2>", html)
        self.assertIn("<dt>Clean first passes</dt><dd>3</dd>", html)
        self.assertIn("<dt>Median turns per run</dt><dd>8</dd>", html)
        self.assertIn("<dt>Max turns per run</dt><dd>16</dd>", html)
        self.assertIn('value="2026-12-10"', html)           # the date filter keeps the chosen day
        self.assertIn("to=2026-12-09", html)                # the before-2026-12-10 preset
        self.assertNotIn("drafting-turns-error", html)
        self.assertNotIn("<table", html)                    # cards, not a table: no sideways scroll on a phone
        self.assertIn('name="viewport"', html)
        popen.assert_not_called()

    def test_drafting_page_with_no_cache_starts_one_refresh_for_that_range(self):
        with tempfile.TemporaryDirectory() as d, mock.patch.object(failures_mod, "_CACHE_DIR", d):
            with mock.patch.object(failures_mod, "Popen") as popen:
                resp = self.client.get("/failures?group=drafting-model&from=2026-12-10&to=2026-12-12")
            html = resp.get_data(as_text=True)
        self.assertEqual(resp.status_code, 200)
        self.assertIn("drafting-refreshing", html)
        self.assertEqual(popen.call_count, 1)
        args = popen.call_args[0][0]
        self.assertEqual(args[:3], ["node", failures_mod._CLI, "--drafting-model"])
        self.assertEqual(args[args.index("--from") + 1], "2026-12-10")
        self.assertEqual(args[args.index("--to") + 1], "2026-12-12")
        self.assertIn("--cache", args)
        self.assertIn("--lock", args)

    def test_drafting_page_does_not_start_the_cause_rows_refresh(self):
        with tempfile.TemporaryDirectory() as d, mock.patch.object(failures_mod, "_CACHE_DIR", d):
            with mock.patch.object(failures_mod, "Popen") as popen, mock.patch.object(failures_mod, "_serve_from_cache") as causes:
                self.client.get("/failures?group=drafting-model")
        causes.assert_not_called()
        self.assertEqual(popen.call_count, 1)
        self.assertNotIn("--refresh", popen.call_args[0][0])

    def test_drafting_page_with_a_lock_held_says_refreshing_and_spawns_nothing(self):
        with tempfile.TemporaryDirectory() as d, mock.patch.object(failures_mod, "_CACHE_DIR", d):
            with mock.patch.object(failures_mod, "_acquire_lock", return_value=False), mock.patch.object(failures_mod, "Popen") as popen:
                html = self.client.get("/failures?group=drafting-model").get_data(as_text=True)
        self.assertIn("drafting-refreshing", html)
        popen.assert_not_called()

    def test_drafting_page_with_a_running_refresh_says_how_long_and_when_it_is_retried(self):
        with tempfile.TemporaryDirectory() as d, mock.patch.object(failures_mod, "_CACHE_DIR", d):
            _, lock_file = failures_mod._drafting_paths("", "")
            with open(lock_file, "w", encoding="utf-8"):
                pass
            old = os.path.getmtime(lock_file) - 7 * 60
            os.utime(lock_file, (old, old))
            with mock.patch.object(failures_mod, "Popen") as popen:
                html = self.client.get("/failures?group=drafting-model").get_data(as_text=True)
        self.assertIn("started 7 minutes ago", html)
        self.assertIn("retried by the first page load after 30 minutes", html)
        popen.assert_not_called()

    def test_drafting_page_unreadable_model_stats_shows_the_reason_and_still_the_cards(self):
        with tempfile.TemporaryDirectory() as d:
            self._draft_cache(d, turnsSource="task records", turnsError="model-stats.db not found at /x/model-stats.db")
            with mock.patch.object(failures_mod, "_CACHE_DIR", d):
                html = self.client.get("/failures?group=drafting-model&from=2026-12-10").get_data(as_text=True)
        self.assertIn('id="drafting-turns-error"', html)
        self.assertIn("model-stats.db not found at /x/model-stats.db", html)
        self.assertIn("<h2>Haiku</h2>", html)

    def test_drafting_page_a_failed_refresh_shows_its_error_and_the_filter_form(self):
        with tempfile.TemporaryDirectory() as d:
            cache_file = self._draft_cache(d)
            with open(cache_file, "w", encoding="utf-8") as f:
                json.dump({"computedAt": "2026-12-12T00:00:00Z", "error": "ENOENT: projects.json"}, f)
            with mock.patch.object(failures_mod, "_CACHE_DIR", d):
                resp = self.client.get("/failures?group=drafting-model&from=2026-12-10")
            html = resp.get_data(as_text=True)
        self.assertEqual(resp.status_code, 200)
        self.assertIn('id="drafting-error"', html)
        self.assertIn("ENOENT: projects.json", html)
        self.assertIn('id="drafting-filter"', html)

    def test_drafting_page_rejects_a_bad_date_without_running_anything(self):
        with mock.patch.object(failures_mod, "Popen") as popen:
            resp = self.client.get("/failures?group=drafting-model&from=2026-13-45")
        self.assertEqual(resp.status_code, 400)
        self.assertIn("YYYY-MM-DD", resp.get_data(as_text=True))
        popen.assert_not_called()

    def test_drafting_json_serves_the_models_of_the_range(self):
        with tempfile.TemporaryDirectory() as d:
            self._draft_cache(d, frm="2026-12-01", to="2026-12-09")
            with mock.patch.object(failures_mod, "_CACHE_DIR", d):
                body = self.client.get("/failures/drafting-model.json?from=2026-12-01&to=2026-12-09").get_json()
        self.assertEqual(body["status"], "ok")
        self.assertEqual(body["models"], [self.DRAFT])
        self.assertEqual(body["turnsSource"], "model-stats.db")

    def test_the_other_views_link_to_the_drafting_grouping(self):
        with mock.patch.object(failures_mod, "_read_cache", return_value=(CACHE_BODY, 1)):
            for url in ("/failures", "/failures?group=grill-model"):
                self.assertIn("group=drafting-model", self.client.get(url).get_data(as_text=True))

    # ---- POST /failures/<cause>/resolved (existing behavior) ----

    def test_post_cli_exit_2_is_400(self):
        with mock.patch.object(failures_mod, "_run_cli", return_value=_proc(2, '{"error":"unknown failure cause"}')):
            resp = self.client.post(f"/failures/{CAUSE}/resolved", data={"note": "x"})
        self.assertEqual(resp.status_code, 400)

    def test_post_other_failure_is_502(self):
        with mock.patch.object(failures_mod, "_run_cli", return_value=_proc(1, "", "crash")):
            resp = self.client.post(f"/failures/{CAUSE}/resolved", data={"note": "x"})
        self.assertEqual(resp.status_code, 502)

    def test_post_success_redirects_and_sends_fields_on_stdin(self):
        with mock.patch.object(failures_mod, "_run_cli", return_value=_proc(0, '{"ok":true}')) as run:
            resp = self.client.post(f"/failures/{CAUSE}/resolved", data={"note": "fixed", "fixTaskId": "HUB0001"})
        self.assertEqual(resp.status_code, 302)
        args, kwargs = run.call_args
        self.assertEqual(args[0], ["--write-mark", CAUSE])
        self.assertEqual(json.loads(kwargs["stdin_text"]), {"note": "fixed", "fixTaskId": "HUB0001"})


    # ---- ready tasks missing from the dispatch queue ----

    def _page_with_missing(self, content):
        with tempfile.TemporaryDirectory() as d:
            if content is not None:
                with open(os.path.join(d, "overseer-missing-from-queue.json"), "w", encoding="utf-8") as f:
                    f.write(content)
            with (
                mock.patch.dict(os.environ, {"AGENT_MANAGER_DISPATCH_QUEUE": os.path.join(d, "dispatch-queue.json")}),
                mock.patch.object(failures_mod, "_read_cache", return_value=(CACHE_BODY, 2)),
            ):
                return self.client.get("/failures").get_data(as_text=True)

    def test_missing_from_queue_rows_show_with_since(self):
        page = self._page_with_missing(json.dumps([
            {"taskId": "T-missing-1", "projectLabel": "alpha", "since": "2026-12-14T08:41:41.859Z"},
            {"taskId": "T-missing-2", "project": "/p/beta", "since": "2026-12-14T09:00:00.000Z"},
        ]))
        self.assertIn("Ready but not in the dispatch queue (2)", page)
        self.assertIn("T-missing-1", page)
        self.assertIn("alpha, since 2026-12-14 08:41 UTC", page)
        self.assertIn("/p/beta, since 2026-12-14 09:00 UTC", page)

    def test_missing_from_queue_section_is_gone_when_empty_absent_or_unreadable(self):
        for content in ("[]", None, "{not json", '{"a": 1}'):
            self.assertNotIn("not in the dispatch queue", self._page_with_missing(content), content)

    # ---- GET /failures/no-response: fp: rows of the friction ledger (synthetic files only; no reader is mocked) ----

    @staticmethod
    def _fp(key, task=None, seen=None, **extra):
        row = {"kind": "other", "key": key, "by": "test"}
        if task is not None:
            row["taskId"] = task
        if seen is not None:
            row["whatSeen"] = seen
        row.update(extra)
        return json.dumps(row)

    def _no_response(self, ledger_text=None, queue=None, pipeline="absent", ledger_is_dir=False):
        """GET /failures/no-response with a temp ledger and (optionally) a temp queue.

        ledger_text None: no ledger file. queue: [(state, task_id, record)] written under <tmp>/pipe/queue.
        pipeline 'absent': AGENT_MANAGER_PIPELINE_DIR points at a folder that does not exist; 'unset': the variable is empty.
        Returns (response, ledger bytes before, ledger bytes after, tmp listing before, tmp listing after).
        """
        with tempfile.TemporaryDirectory() as d:
            ledger = os.path.join(d, "ledger.jsonl")
            if ledger_is_dir:
                os.mkdir(ledger)
            elif ledger_text is not None:
                with open(ledger, "w", encoding="utf-8") as f:
                    f.write(ledger_text)
            pipe = os.path.join(d, "pipe")
            if queue is not None:
                for state, tid, rec in queue:
                    folder = os.path.join(pipe, "queue", *state.split("/"))
                    os.makedirs(folder, exist_ok=True)
                    with open(os.path.join(folder, f"{tid}.json"), "w", encoding="utf-8") as f:
                        json.dump(rec, f)
                pipeline_env = pipe
            elif pipeline == "unset":
                pipeline_env = ""
            else:
                pipeline_env = os.path.join(d, "no-such-pipe")

            def snapshot():
                listing = sorted(os.path.relpath(os.path.join(r, n), d) for r, ds, fs in os.walk(d) for n in ds + fs)
                data = None
                if os.path.isfile(ledger):
                    with open(ledger, "rb") as f:
                        data = f.read()
                return data, listing

            before_bytes, before_list = snapshot()
            env = {"AGENT_MANAGER_FRICTION_LEDGER": ledger, "AGENT_MANAGER_PIPELINE_DIR": pipeline_env, "HOME": d}
            with mock.patch.dict(os.environ, env):
                resp = self.client.get("/failures/no-response")
            after_bytes, after_list = snapshot()
        return resp, before_bytes, after_bytes, before_list, after_list

    def test_no_response_empty(self):
        resp, *_ = self._no_response("")
        self.assertEqual(resp.status_code, 200)
        body = resp.get_json()
        self.assertEqual(body["rows"], [])
        self.assertEqual(body["open_count"], 0)
        self.assertEqual(body["skipped_lines"], 0)
        self.assertIsNone(body["note"])

    def test_no_response_rows(self):
        text = "\n".join([
            self._fp("fp:stall|src/a.js", "task-a", "page a stalls"),
            self._fp("fp:slow|src/b.js", "task-b", "page b is slow"),
            json.dumps({"kind": "carry", "key": "carry-row", "taskId": "task-c", "whatSeen": "not a fingerprint"}),
            self._fp("fp:stall|src/a.js", "task-a", "page a stalls again"),
        ]) + "\n"
        resp, *_ = self._no_response(text)
        body = resp.get_json()
        self.assertEqual(resp.status_code, 200)
        self.assertEqual([r["fix_task_id"] for r in body["rows"]], ["task-a", "task-b"])
        a, b = body["rows"]
        self.assertEqual(a["sightings"], 2)
        self.assertEqual(b["sightings"], 1)
        self.assertEqual(a["what_failed"], "page a stalls again")
        self.assertEqual(b["what_failed"], "page b is slow")
        for r in (a, b):
            self.assertEqual(r["stage"], "unknown")
            self.assertIs(r["merged"], False)
            self.assertIsNone(r["link"])
            self.assertEqual(set(r), {"what_failed", "sightings", "fix_task_id", "stage", "merged", "link"})
        self.assertEqual(body["open_count"], 2)
        self.assertEqual(body["skipped_lines"], 0)

    def _merged_case_ledger(self):
        return "\n".join([
            self._fp("fp:stall|src/a.js", "task-a", "a"),
            self._fp("fp:slow|src/b.js", "task-b", "b"),
            self._fp("fp:hang|src/c.js", "task-c", "c"),
            self._fp("fp:leak|src/d.js", "task-d", "d"),
        ]) + "\n"

    def test_no_response_merged(self):
        queue = [
            ("done", "task-a", {"id": "task-a", "mergedAt": "2026-12-01T00:00:00Z"}),
            ("review", "task-b", {"id": "task-b"}),
            ("done/_archived/2026-11", "task-c", {"id": "task-c", "history": [{"stage": "review"}, {"stage": "merged"}]}),
        ]
        resp, *_ = self._no_response(self._merged_case_ledger(), queue=queue)
        rows = {r["fix_task_id"]: r for r in resp.get_json()["rows"]}
        self.assertIs(rows["task-a"]["merged"], True)
        self.assertEqual(rows["task-a"]["stage"], "done")
        self.assertEqual(rows["task-a"]["link"], "/api/task/done/task-a")
        self.assertIs(rows["task-b"]["merged"], False)
        self.assertEqual(rows["task-b"]["stage"], "review")
        self.assertEqual(rows["task-b"]["link"], "/api/task/review/task-b")
        self.assertIs(rows["task-c"]["merged"], True)
        self.assertEqual(rows["task-d"]["stage"], "unknown")     # no record anywhere: open, unknown
        self.assertIs(rows["task-d"]["merged"], False)
        self.assertEqual(resp.get_json()["open_count"], 2)

    def test_no_response_queue_absent_or_unset_leaves_every_finding_open_and_unknown(self):
        for pipeline in ("absent", "unset"):
            resp, *_ = self._no_response(self._merged_case_ledger(), pipeline=pipeline)
            body = resp.get_json()
            self.assertEqual(body["open_count"], 4, pipeline)
            self.assertEqual({r["stage"] for r in body["rows"]}, {"unknown"}, pipeline)
            self.assertFalse(any(r["merged"] for r in body["rows"]), pipeline)

    def test_no_response_missing_file(self):
        resp, before, after, before_list, after_list = self._no_response(None)
        self.assertEqual(resp.status_code, 200)
        body = resp.get_json()
        self.assertEqual(body["rows"], [])
        self.assertEqual(body["open_count"], 0)
        self.assertEqual(body["skipped_lines"], 0)
        self.assertIsNone(body["note"])
        self.assertIsNone(after, "the route must not create the ledger")
        self.assertEqual(before_list, after_list)

    def test_no_response_torn_line_counts_in_skipped_lines(self):
        text = "\n".join([
            self._fp("fp:stall|src/a.js", "task-a", "a1"),
            '{"key": "fp:stall|src/a.js", "broken',
            "[1, 2]",
            "",
            self._fp("fp:stall|src/a.js", "task-a", "a2"),
        ])
        resp, *_ = self._no_response(text)
        body = resp.get_json()
        self.assertEqual(body["skipped_lines"], 2)
        self.assertEqual(len(body["rows"]), 1)
        self.assertEqual(body["rows"][0]["sightings"], 2)
        self.assertEqual(body["rows"][0]["what_failed"], "a2")

    def test_no_response_unreadable_ledger_gives_empty_rows_and_a_note(self):
        resp, *_ = self._no_response(ledger_is_dir=True)
        self.assertEqual(resp.status_code, 200)
        body = resp.get_json()
        self.assertEqual(body["rows"], [])
        self.assertEqual(body["open_count"], 0)
        self.assertTrue(body["note"] and "unreadable" in body["note"])

    def test_no_response_what_failed_pick(self):
        text = "\n".join([
            self._fp("fp:one|x", "t1", "first text"),
            self._fp("fp:two|y", "t2"),                          # no whatSeen at all: the key
            self._fp("fp:three|z", "t3", "older"),
            self._fp("fp:three|z", "t3", "   "),                 # blank latest: the latest non-empty one
            self._fp("fp:four|w", "t4", "before"),
            self._fp("fp:four|w", "t4", "after"),                # latest wins
            self._fp("fp:five|v", None, "no task", title="a title is not used"),
        ]) + "\n"
        resp, *_ = self._no_response(text)
        got = {r["fix_task_id"]: r["what_failed"] for r in resp.get_json()["rows"]}
        self.assertEqual(got, {"t1": "first text", "t2": "fp:two|y", "t3": "older", "t4": "after", None: "no task"})

    def test_no_response_route_never_writes(self):
        text = self._fp("fp:stall|src/a.js", "task-a", "a") + "\n"
        queue = [("review", "task-a", {"id": "task-a"})]
        _, before, after, before_list, after_list = self._no_response(text, queue=queue)
        self.assertEqual(before, after)
        self.assertEqual(before_list, after_list)

    def test_no_response_rows_pure_and_default_ledger_path(self):
        rows = failures_mod._no_response_rows(
            [{"key": "fp:k|w", "taskId": "t", "whatSeen": "w"}, {"key": "plain"}, "not a dict"],
            {"t": {"stage": "pending", "merged": False}},
        )
        self.assertEqual(rows, [{"what_failed": "w", "sightings": 1, "fix_task_id": "t", "stage": "pending", "merged": False,
                                 "link": "/api/task/pending/t"}])
        self.assertEqual(failures_mod._LEDGER_FILE, os.path.join(failures_mod._CACHE_DIR, "friction-ledger.jsonl"))
        self.assertEqual(failures_mod._read_ledger("/nonexistent-dir-for-test/ledger.jsonl"), [])


if __name__ == "__main__":
    unittest.main()
