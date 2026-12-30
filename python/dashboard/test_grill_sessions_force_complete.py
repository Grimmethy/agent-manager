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


SUMMARY_REPLY = {'response': 'STATUS: COMPLETE\nSUMMARY: SUMMARYMARK Validate paths before writing them.'}


class ForceCompleteSummaryAndCapTest(unittest.TestCase):
    def test_forced_completion_keeps_summary_reply(self):
        with tempfile.TemporaryDirectory() as tmp:
            with mock.patch.object(grill_sessions, 'generate', side_effect=[CONTINUE_REPLY, SUMMARY_REPLY]):
                with mock.patch.object(grill_sessions, 'MAX_EXCHANGES', 1):
                    brain = Path(tmp)
                    (brain / 'note.md').write_text('# Note\n', encoding='utf-8')
                    started = grill_sessions.start_session(brain, 'note.md', 'grill-me')
                    session = grill_sessions.submit_answer(brain, started['id'], 'my answer')
        self.assertEqual(session['status'], 'complete')
        self.assertIn('SUMMARYMARK', session['transcript'][-1]['text'])
        self.assertNotIn('QSENTINEL', session['transcript'][-1]['text'])

    def test_non_final_turn_stays_active_and_keeps_question(self):
        with tempfile.TemporaryDirectory() as tmp:
            with mock.patch.object(grill_sessions, 'generate', return_value=CONTINUE_REPLY):
                with mock.patch.object(grill_sessions, 'MAX_EXCHANGES', 6):
                    brain = Path(tmp)
                    (brain / 'note.md').write_text('# Note\n', encoding='utf-8')
                    started = grill_sessions.start_session(brain, 'note.md', 'grill-me')
                    session = grill_sessions.submit_answer(brain, started['id'], 'my answer')
        self.assertEqual(session['status'], 'active')
        self.assertIn('QSENTINEL', session['transcript'][-1]['text'])

    def test_cap_boundary_is_exactly_max_exchanges(self):
        with tempfile.TemporaryDirectory() as tmp:
            with mock.patch.object(grill_sessions, 'generate', side_effect=[CONTINUE_REPLY, CONTINUE_REPLY, CONTINUE_REPLY]):
                with mock.patch.object(grill_sessions, 'MAX_EXCHANGES', 2):
                    brain = Path(tmp)
                    (brain / 'note.md').write_text('# Note\n', encoding='utf-8')
                    started = grill_sessions.start_session(brain, 'note.md', 'grill-me')
                    first = grill_sessions.submit_answer(brain, started['id'], 'answer one')
                    self.assertEqual(first['status'], 'active')
                    self.assertIn('QSENTINEL', first['transcript'][-1]['text'])
                    second = grill_sessions.submit_answer(brain, started['id'], 'answer two')
        self.assertEqual(second['status'], 'complete')
        self.assertEqual(second['transcript'][-1]['text'], '')


if __name__ == "__main__":
    unittest.main()
