import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from flask import Flask  # noqa: E402

from routes import concerns  # noqa: E402

TOKEN = "test-internal-token"
AUTH = {"X-Internal-Token": TOKEN}


class RoleQuestionAnswerTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.saved = dict(os.environ)
        self.queue = Path(self.tmp.name) / "queue"
        os.environ["HOME"] = self.tmp.name
        os.environ["AGENT_MANAGER_CONCERNS_DIR"] = self.tmp.name
        os.environ["AGENT_MANAGER_DISPATCH_ENQUEUE"] = "off"
        os.environ["AGENT_MANAGER_CHAT_PLUGIN_URL"] = ""
        os.environ["AGENT_MANAGER_DISPATCH_QUEUE"] = str(Path(self.tmp.name) / "dispatch.json")
        os.environ["AGENT_MANAGER_INTERNAL_TOKEN"] = TOKEN
        app = Flask(__name__, template_folder=str(Path(__file__).resolve().parents[1] / "templates"))
        app.register_blueprint(concerns.concerns_bp)
        self.client = app.test_client()

    def tearDown(self):
        os.environ.clear()
        os.environ.update(self.saved)
        self.tmp.cleanup()

    def file(self):
        body = {"fromRole": "developer", "chatId": "chat-1", "title": "Which port", "body": "Which one?"}
        return self.client.post("/api/questions", json=body).get_json()["id"]

    def path_of(self, question_id):
        found = list(self.queue.glob(f"**/{question_id}.json"))
        self.assertEqual(len(found), 1)
        return found[0]

    def record(self, question_id):
        return json.loads(self.path_of(question_id).read_text())["question"]

    def set_holder(self, question_id, holder, kind=None):
        path = self.path_of(question_id)
        data = json.loads(path.read_text())
        data["question"]["holder"] = holder
        if kind:
            data["question"]["passes"] = [{"by": "ceo", "kind": kind, "reason": "r", "recommendation": ""}]
        path.write_text(json.dumps(data))

    def answer(self, question_id, headers=AUTH, **body):
        payload = {"profession": "developer", "itemSlug": "", "chatId": "chat-9", "text": "Use 7420."}
        payload.update(body)
        return self.client.post(f"/api/questions/{question_id}/role-answer", headers=headers, json=payload)

    def test_no_token_is_refused_and_the_record_is_unchanged(self):
        question_id = self.file()
        self.set_holder(question_id, "developer")
        before = self.record(question_id)
        refused = self.answer(question_id, headers={})
        self.assertEqual(refused.status_code, 403)
        self.assertEqual(self.record(question_id), before)

    def test_a_profession_other_than_developer_is_refused(self):
        question_id = self.file()
        self.set_holder(question_id, "developer")
        before = self.record(question_id)
        refused = self.answer(question_id, profession="ceo")
        self.assertEqual(refused.status_code, 403)
        self.assertEqual(self.record(question_id), before)

    def test_another_entrys_developer_gets_409_naming_the_holder(self):
        question_id = self.file()
        self.set_holder(question_id, "developer:alpha")
        before = self.record(question_id)
        refused = self.answer(question_id, itemSlug="beta")
        self.assertEqual(refused.status_code, 409)
        self.assertIn("developer:alpha", refused.get_json()["error"])
        self.assertEqual(self.record(question_id), before)

    def test_the_holder_answer_is_recorded_under_its_own_name_and_chat(self):
        question_id = self.file()
        self.set_holder(question_id, "developer:alpha")
        done = self.answer(question_id, itemSlug="alpha")
        self.assertEqual(done.status_code, 200)
        self.assertEqual(done.get_json()["state"], "answered")
        answer = self.record(question_id)["answer"]
        self.assertEqual(answer["by"], "developer:alpha")
        self.assertEqual(answer["chatId"], "chat-9")
        recorded = self.record(question_id)
        again = self.answer(question_id, itemSlug="alpha", text="No.")
        self.assertEqual(again.status_code, 409)
        self.assertIn("already answered", again.get_json()["error"])
        self.assertEqual(self.record(question_id), recorded)

    def test_an_owner_only_kind_is_refused_on_answer_and_passes_up_to_dev_manager(self):
        question_id = self.file()
        self.set_holder(question_id, "developer", kind="money")
        before = self.record(question_id)
        refused = self.answer(question_id)
        self.assertEqual(refused.status_code, 409)
        self.assertIn("owner-only kind", refused.get_json()["error"])
        self.assertEqual(self.record(question_id), before)
        passed = self.client.post(f"/api/questions/{question_id}/role-pass-up", headers=AUTH,
                                  json={"profession": "developer", "itemSlug": "", "chatId": "chat-9"})
        self.assertEqual(passed.status_code, 200)
        self.assertEqual(passed.get_json()["holder"], "dev-manager")

    def test_owner_by_role_or_holder_in_the_body_changes_nothing(self):
        question_id = self.file()
        self.set_holder(question_id, "developer:alpha")
        before = self.record(question_id)
        refused = self.answer(question_id, itemSlug="", by="owner", role="owner", holder="owner")
        self.assertEqual(refused.status_code, 409)
        self.assertIn("developer:alpha", refused.get_json()["error"])
        self.assertEqual(self.record(question_id), before)
        passed = self.client.post(f"/api/questions/{question_id}/role-pass-up", headers=AUTH,
                                  json={"profession": "developer", "itemSlug": "", "chatId": "c", "by": "owner", "holder": "owner"})
        self.assertEqual(passed.status_code, 409)
        self.assertEqual(self.record(question_id), before)


if __name__ == "__main__":
    unittest.main()
