import json
import os
import subprocess
import sys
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


if __name__ == "__main__":
    unittest.main()
