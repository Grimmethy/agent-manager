import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent))

import grill_sessions  # noqa: E402

CONTINUE_REPLY = {"response": "STATUS: CONTINUE\nQUESTION: QSENTINEL what is the failure mode?"}


class ForceCompleteWithContinueReplyTest(unittest.TestCase):
    def test_forced_completion_does_not_store_continue_question(self):
        with tempfile.TemporaryDirectory() as tmp, \
                mock.patch.object(grill_sessions, "generate", return_value=CONTINUE_REPLY), \
                mock.patch.object(grill_sessions, "MAX_EXCHANGES", 1):
            brain = Path(tmp)
            (brain / "note.md").write_text("# Note\n", encoding="utf-8")
            started = grill_sessions.start_session(brain, "note.md", "grill-me")
            session = grill_sessions.submit_answer(brain, started["id"], "my answer")
        self.assertEqual(session["transcript"][-1]["text"], "")
        self.assertEqual(session["status"], "complete")
        self.assertNotIn("QSENTINEL", session["transcript"][-1]["text"])


if __name__ == "__main__":
    unittest.main()
