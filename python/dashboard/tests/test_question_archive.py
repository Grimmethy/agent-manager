"""The task archive route on a question held by the owner (queue/questions/): it is closed, with the reason, and never deleted."""
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import app  # noqa: E402

PAGE = {"Origin": "http://localhost"}
ID = "question-is-this-a-test-1-abcdef"


class QuestionArchiveTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.queue = Path(tmp.name) / "queue"
        environment = mock.patch.dict(os.environ, {
            "HOME": tmp.name,
            "AGENT_MANAGER_CONCERNS_DIR": str(Path(tmp.name) / "another-pipeline"),
            "AGENT_MANAGER_DISPATCH_ENQUEUE": "off",
            "AGENT_MANAGER_DISPATCH_QUEUE": str(Path(tmp.name) / "dispatch.json"),
            "AGENT_MANAGER_CHAT_PLUGIN_URL": "",
        })
        environment.start()
        self.addCleanup(environment.stop)
        queue_patch = mock.patch.object(app, "queue_dir", return_value=self.queue)
        queue_patch.start()
        self.addCleanup(queue_patch.stop)
        self.client = app.app.test_client()
        held = self.queue / "questions"
        held.mkdir(parents=True)
        (held / f"{ID}.json").write_text(json.dumps({
            "id": ID,
            "source": "role_question",
            "title": "Is this a test",
            "status": "waiting",
            "history": [],
            "question": {"fromRole": "ceo", "chatId": "", "holder": "owner", "state": "waiting", "passes": [], "answer": None},
        }))

    def archive(self, headers=PAGE, **body):
        return self.client.post(f"/api/task/questions/{ID}/archive", headers=headers, json=body)

    def test_a_held_question_is_closed_and_kept(self):
        answer = self.archive(reason="a test question")
        self.assertEqual(answer.status_code, 200)
        self.assertEqual(answer.get_json(), {"id": ID, "state": "closed", "holder": "owner"})
        self.assertFalse((self.queue / "questions" / f"{ID}.json").exists())
        record = json.loads((self.queue / "done" / f"{ID}.json").read_text())
        self.assertEqual(record["question"]["closed"]["reason"], "a test question")

    def test_a_script_cannot_close_it_as_the_owner(self):
        refused = self.archive(headers={}, reason="r")
        self.assertEqual(refused.status_code, 403)
        self.assertIn("only the dashboard page", refused.get_json()["error"])
        self.assertTrue((self.queue / "questions" / f"{ID}.json").exists())

    def test_a_reason_is_needed(self):
        refused = self.archive()
        self.assertEqual(refused.status_code, 400)
        self.assertIn("reason is required", refused.get_json()["error"])
        self.assertTrue((self.queue / "questions" / f"{ID}.json").exists())

    def test_an_unknown_question_is_not_found_and_the_folder_is_named(self):
        missing = self.client.post("/api/task/questions/question-none/archive", headers=PAGE, json={"reason": "r"})
        self.assertEqual(missing.status_code, 404)
        self.assertIn("questions", missing.get_json()["searchedFolders"])


if __name__ == "__main__":
    unittest.main()
