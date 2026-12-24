import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from flask import Flask  # noqa: E402

from routes import concerns  # noqa: E402

PAGE = {"Origin": "http://localhost"}


class QuestionsRouteTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.saved = dict(os.environ)
        self.queue = Path(self.tmp.name) / "queue"
        os.environ["HOME"] = self.tmp.name
        os.environ["AGENT_MANAGER_CONCERNS_DIR"] = self.tmp.name
        os.environ["AGENT_MANAGER_DISPATCH_ENQUEUE"] = "off"
        os.environ["AGENT_MANAGER_CHAT_PLUGIN_URL"] = ""   # no chat plugin here, so no test can post to the live one
        os.environ["AGENT_MANAGER_DISPATCH_QUEUE"] = str(Path(self.tmp.name) / "dispatch.json")
        app = Flask(__name__, template_folder=str(Path(__file__).resolve().parents[1] / "templates"))
        app.register_blueprint(concerns.concerns_bp)
        self.client = app.test_client()

    def tearDown(self):
        os.environ.clear()
        os.environ.update(self.saved)
        self.tmp.cleanup()

    def file(self, **extra):
        body = {"fromRole": "developer", "chatId": "chat-1", "title": "Which port", "body": "Which one?"}
        body.update(extra)
        return self.client.post("/api/questions", json=body)

    def path_of(self, question_id):
        found = list(self.queue.glob(f"**/{question_id}.json"))
        self.assertEqual(len(found), 1)
        return found[0]

    def record(self, question_id):
        return json.loads(self.path_of(question_id).read_text())["question"]

    def listed(self):
        return self.client.get("/api/questions").get_json()["questions"]

    def test_the_page_is_served(self):
        page = self.client.get("/api/questions/page")
        self.assertEqual(page.status_code, 200)
        self.assertIn(b"Waiting questions", page.data)
        for native in (b"confirm(", b"alert(", b"prompt("):
            self.assertNotIn(native, page.data)

    def test_file_list_pass_up_and_answer(self):
        made = self.file()
        self.assertEqual(made.status_code, 201)
        question_id = made.get_json()["id"]
        self.assertEqual(made.get_json()["holder"], "dev-manager")
        [one] = self.listed()
        self.assertEqual((one["id"], one["holder"], one["chatId"]), (question_id, "dev-manager", "chat-1"))
        self.assertTrue(one["since"])

        passed = self.client.post(f"/api/questions/{question_id}/up", headers=PAGE,
                                  json={"reason": "not mine", "recommendation": "Use 7420.", "by": "ceo"})
        self.assertEqual(passed.get_json(), {"id": question_id, "state": "waiting", "holder": "ceo"})
        [one] = self.listed()
        self.assertEqual(one["passes"][0]["by"], "owner")
        self.assertEqual(one["passes"][0]["recommendation"], "Use 7420.")

        done = self.client.post(f"/api/questions/{question_id}/answer", headers=PAGE,
                                json={"answer": "Use 7420.", "by": "ceo"})
        self.assertEqual(done.get_json()["state"], "answered")
        self.assertEqual(self.record(question_id)["answer"]["by"], "owner")
        # A chat asked and this pipeline has no chat plugin address: it stays listed, only as not delivered.
        [left] = self.listed()
        self.assertEqual(left["undelivered"], "no chat plugin address is configured")

        again = self.client.post(f"/api/questions/{question_id}/answer", headers=PAGE, json={"answer": "No."})
        self.assertEqual(again.status_code, 409)
        self.assertIn("already answered", again.get_json()["error"])

    def test_only_the_dashboard_page_may_act_as_the_owner(self):
        question_id = self.file().get_json()["id"]
        before = self.record(question_id)
        for headers in ({}, {"Origin": "http://elsewhere.example"}, {"Origin": "null"}):
            for verb, body in (("answer", {"answer": "yes"}), ("up", {"reason": "r"})):
                refused = self.client.post(f"/api/questions/{question_id}/{verb}", headers=headers, json=body)
                self.assertEqual(refused.status_code, 403, (headers, verb))
                self.assertIn("only the dashboard page", refused.get_json()["error"])
        self.assertEqual(self.record(question_id), before)

    def test_the_owner_closes_a_question_and_the_list_no_longer_has_it(self):
        question_id = self.file(fromRole="ceo").get_json()["id"]
        url = f"/api/questions/{question_id}/close"
        for headers in ({}, {"Origin": "http://elsewhere.example"}):
            refused = self.client.post(url, headers=headers, json={"reason": "r"})
            self.assertEqual(refused.status_code, 403, headers)
        empty = self.client.post(url, headers=PAGE, json={})
        self.assertEqual(empty.status_code, 400)
        self.assertIn("reason is required", empty.get_json()["error"])
        done = self.client.post(url, headers=PAGE, json={"reason": "a test question", "by": "ceo"})
        self.assertEqual(done.get_json(), {"id": question_id, "state": "closed", "holder": "owner"})
        self.assertEqual(self.record(question_id)["closed"]["by"], "owner")
        self.assertEqual(self.record(question_id)["closed"]["reason"], "a test question")
        self.assertEqual(self.listed(), [])
        again = self.client.post(url, headers=PAGE, json={"reason": "again"})
        self.assertEqual(again.status_code, 409)
        self.assertIn("already closed", again.get_json()["error"])

    def test_a_form_post_is_refused(self):
        question_id = self.file().get_json()["id"]
        refused = self.client.post(f"/api/questions/{question_id}/answer", headers=PAGE, data={"answer": "yes"})
        self.assertEqual(refused.status_code, 400)
        self.assertIsNone(self.record(question_id)["answer"])

    def test_a_question_a_lane_holds_refuses_an_answer(self):
        question_id = self.file().get_json()["id"]
        lane = self.queue / "drafting" / "worker-1"
        lane.mkdir(parents=True)
        shutil.move(str(self.path_of(question_id)), lane / f"{question_id}.json")
        self.assertEqual(self.listed()[0]["where"], "working")
        refused = self.client.post(f"/api/questions/{question_id}/answer", headers=PAGE, json={"answer": "yes"})
        self.assertEqual(refused.status_code, 409)
        self.assertIn("a lane may have it", refused.get_json()["error"])

    def test_a_bad_request_says_why(self):
        for extra, words in (({"title": ""}, "title is required"), ({"fromRole": None}, "fromRole is required")):
            bad = self.file(**extra)
            self.assertEqual(bad.status_code, 400)
            self.assertIn(words, bad.get_json()["error"])
        question_id = self.file().get_json()["id"]
        empty = self.client.post(f"/api/questions/{question_id}/answer", headers=PAGE, json={})
        self.assertEqual(empty.status_code, 400)
        self.assertIn("answer is required", empty.get_json()["error"])

    def test_a_command_that_does_not_finish_is_a_500_with_a_message(self):
        slow = subprocess.TimeoutExpired(cmd="node", timeout=1)
        with mock.patch.object(concerns.subprocess, "run", side_effect=slow) as run:
            failed = self.client.get("/api/questions")
        self.assertEqual(failed.status_code, 500)
        self.assertEqual(failed.get_json()["error"], "the question command did not finish")
        self.assertEqual(run.call_args.kwargs["timeout"], concerns._TIMEOUT_S)


if __name__ == "__main__":
    unittest.main()
