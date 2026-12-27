"""The Schedule route: the page, the view from the node command, and a command failure said as an error.

subprocess.run is replaced, so no test reads the real registry or ledger.
"""
import subprocess
import sys
import unittest
from pathlib import Path
from unittest import mock

from flask import Flask

# Loadable from the repo root too, as the branch checker runs it.
sys.path.insert(0, str(Path(__file__).parent))

from routes import schedule  # noqa: E402


class ScheduleRouteTest(unittest.TestCase):
    def setUp(self):
        app = Flask(__name__, template_folder="templates")
        app.register_blueprint(schedule.schedule_bp)
        self.client = app.test_client()

    def _done(self, code=0, out="{}", err=""):
        return mock.patch.object(schedule.subprocess, "run",
                                 return_value=subprocess.CompletedProcess([], code, out, err))

    def test_page_is_one_column_for_a_phone(self):
        page = self.client.get("/schedule")
        self.assertEqual(page.status_code, 200)
        body = page.get_data(as_text=True)
        self.assertIn("width=device-width", body)
        self.assertIn("Polls remaining", body)
        self.assertNotIn("<table", body)

    def test_view_is_what_the_node_command_prints(self):
        with self._done(out='{"entries": [], "polls": []}') as run:
            res = self.client.get("/api/schedule")
        self.assertEqual(res.get_json(), {"entries": [], "polls": []})
        self.assertTrue(run.call_args[0][0][1].endswith("src/schedule-view.js"))

    def test_a_failing_command_is_an_error_not_an_empty_list(self):
        with self._done(code=1, err="boom\nschedule: broke"):
            res = self.client.get("/api/schedule")
        self.assertEqual(res.status_code, 500)
        self.assertEqual(res.get_json(), {"error": "schedule: broke"})

    def test_a_command_that_hangs_is_an_error(self):
        with mock.patch.object(schedule.subprocess, "run", side_effect=subprocess.TimeoutExpired("node", 1)):
            res = self.client.get("/api/schedule")
        self.assertEqual(res.status_code, 500)

    def test_the_tab_is_wired(self):
        root = Path(__file__).resolve().parent
        app_py = (root / "app.py").read_text()
        self.assertIn("app.register_blueprint(schedule_bp)", app_py)
        tabs = (root / "static/js/branches-joblist-hardware-tabs.js").read_text()
        self.assertIn("activeTab === 'schedule'", tabs)
        self.assertIn('src="/schedule"', tabs)
        for name, needle in (("templates/index.html", "key: 'schedule'"), ("static/js/nav-sections.js", "'schedule'")):
            self.assertIn(needle, (root / name).read_text())


if __name__ == "__main__":
    unittest.main()
