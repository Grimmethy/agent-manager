"""Tests for the CEO rules route and the Learned rules section on /concerns.

A fake bin/ceo-rules.js in a temporary folder stands in for the pipeline-ops checkout, so no
live record is read or changed. Run from python/dashboard: python -m unittest test_ceo_rules
"""
import json
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))   # found from any working folder
import app as dashboard_app

FAKE_CLI = r"""
const fs = require('fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_CEO_LOG, JSON.stringify(args) + '\n');
if (args[0] === 'list') {
  console.log(JSON.stringify({
    rules: [{ id: 'ab12', status: 'active', quote: 'keep it short', date: '2026-12-01',
              place: 'chat', reason: 'the owner wants short answers', appliesWhen: 'always', slugs: ['brevity'] }],
    drafts: [{ id: 'd1', title: 'draft one' }],
    unresolved: [],
  }));
} else if (args[0] === 'off' && args[1] === 'ab12') {
  console.log(JSON.stringify({ ok: true, rule: { id: 'ab12', status: 'off' } }));
} else {
  console.log(JSON.stringify({ ok: false, error: 'no such rule' }));
  process.exitCode = 1;
}
"""


class CeoRulesRouteTest(unittest.TestCase):
    def setUp(self):
        self._saved = {k: os.environ.get(k) for k in ("AGENT_MANAGER_PIPELINE_OPS_DIR", "FAKE_CEO_LOG")}
        self.tmp = Path(tempfile.mkdtemp())
        self.checkout = self.tmp / "checkout"
        (self.checkout / "bin").mkdir(parents=True)
        (self.checkout / "bin" / "ceo-rules.js").write_text(FAKE_CLI, encoding="utf-8")
        self.log = self.tmp / "calls.log"
        os.environ["AGENT_MANAGER_PIPELINE_OPS_DIR"] = str(self.checkout)
        os.environ["FAKE_CEO_LOG"] = str(self.log)
        dashboard_app.app.config["TESTING"] = True
        self.client = dashboard_app.app.test_client()

    def tearDown(self):
        for key, value in self._saved.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value
        shutil.rmtree(self.tmp, ignore_errors=True)

    def calls(self):
        if not self.log.exists():
            return []
        return [json.loads(line) for line in self.log.read_text(encoding="utf-8").splitlines()]

    def test_list_passes_the_command_output_through(self):
        res = self.client.get("/api/ceo-rules")
        self.assertEqual(res.status_code, 200)
        body = res.get_json()
        self.assertEqual(body["rules"][0]["id"], "ab12")
        self.assertEqual(body["drafts"][0]["title"], "draft one")
        self.assertEqual(self.calls(), [["list"]])

    def test_undo_runs_off_with_the_id(self):
        res = self.client.post("/api/ceo-rules/ab12/off", json={})
        self.assertEqual(res.status_code, 200)
        self.assertTrue(res.get_json()["ok"])
        self.assertEqual(self.calls(), [["off", "ab12"]])

    def test_id_that_is_not_hex_answers_400_and_runs_nothing(self):
        res = self.client.post("/api/ceo-rules/..%2Fx/off", json={})
        self.assertEqual(res.status_code, 400)
        self.assertIn("error", res.get_json())
        self.assertEqual(self.calls(), [])

    def test_failed_off_answers_502_with_the_reason(self):
        res = self.client.post("/api/ceo-rules/ff00/off", json={})
        self.assertEqual(res.status_code, 502)
        self.assertEqual(res.get_json()["error"], "no such rule")

    def test_checkout_is_the_registered_project_of_that_name(self):
        del os.environ["AGENT_MANAGER_PIPELINE_OPS_DIR"]
        named = self.checkout.parent / "agent-manager-pipeline-ops"
        shutil.copytree(self.checkout, named)
        client = dashboard_app.app.test_client()
        other = {"repoRoot": str(self.checkout.parent / "agent-manager-pipeline-ops-apply")}
        with mock.patch.object(dashboard_app, "read_project_registry", return_value=[other, {"repoRoot": str(named)}]):
            self.assertEqual(client.get("/api/ceo-rules").status_code, 200)
        with mock.patch.object(dashboard_app, "read_project_registry", return_value=[other]):
            answer = client.get("/api/ceo-rules")
        self.assertEqual(answer.status_code, 502)
        self.assertIn("not a registered project", answer.get_json()["error"])

    def test_missing_command_answers_502_with_a_reason(self):
        empty = self.tmp / "empty"
        empty.mkdir()
        os.environ["AGENT_MANAGER_PIPELINE_OPS_DIR"] = str(empty)
        res = self.client.get("/api/ceo-rules")
        self.assertEqual(res.status_code, 502)
        self.assertTrue(res.get_json()["error"])

    def test_uppercase_or_punctuated_id_answers_400_and_runs_nothing(self):
        for bad in ("AB12", "ab_12", "xyz", "ab12g"):
            res = self.client.post(f"/api/ceo-rules/{bad}/off", json={})
            self.assertEqual(res.status_code, 400, bad)
        self.assertEqual(self.calls(), [])

    def test_list_with_json_but_failing_exit_answers_502(self):
        bad = self.tmp / "failing"
        (bad / "bin").mkdir(parents=True)
        (bad / "bin" / "ceo-rules.js").write_text(
            "console.log(JSON.stringify({rules: [], drafts: [], unresolved: []}));\n"
            "console.error('list failed');\nprocess.exitCode = 1;\n", encoding="utf-8")
        os.environ["AGENT_MANAGER_PIPELINE_OPS_DIR"] = str(bad)
        res = self.client.get("/api/ceo-rules")
        self.assertEqual(res.status_code, 502)
        self.assertEqual(res.get_json()["error"], "list failed")


class ConcernsPageTest(unittest.TestCase):
    def setUp(self):
        dashboard_app.app.config["TESTING"] = True
        self.client = dashboard_app.app.test_client()
        self.html = self.client.get("/concerns").get_data(as_text=True)

    def test_page_has_the_learned_rules_section(self):
        self.assertIn("Learned rules", self.html)
        self.assertIn("Try again", self.html)

    def test_script_has_no_native_dialogs(self):
        for banned in ("alert(", "confirm(", "prompt("):
            self.assertNotIn(banned, self.html)

    def test_script_sets_no_innerHTML(self):
        self.assertNotIn("innerHTML", self.html)

    def test_page_renders_each_rule_row_with_quote_date_moves_and_undo(self):
        self.assertIn("box.appendChild(el('div', '\"' + (rule.quote || '') + '\"', 'body'));", self.html)
        self.assertIn("[rule.date, rule.place].filter(Boolean).join(' · ')", self.html)
        self.assertIn("'Moves: ' + ((rule.slugs || []).join(', ') || 'nothing listed')", self.html)
        self.assertIn("if (rule.status === 'active' || rule.status === 'awaiting-owner') box.appendChild(undoControl(rule));", self.html)


if __name__ == "__main__":
    unittest.main()
