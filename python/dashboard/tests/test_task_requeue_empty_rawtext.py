'''Requeue and answer routes must not make a note or answer the whole request.

When promptContext.rawText is empty, the automatic cause-fixed note and the human
answer go to priorRejectionFeedback and rawText stays empty. When rawText has text,
the note or decision is appended to it as before.
'''
import importlib
import json
import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import app  # noqa: E402

task_mod = importlib.import_module('routes.task')


class EmptyRawTextRequeueTest(unittest.TestCase):
    def setUp(self):
        self._tmp = TemporaryDirectory()
        self.queue = Path(self._tmp.name) / 'queue'
        (self.queue / 'needs-clarification').mkdir(parents=True)
        (self.queue / 'adhoc').mkdir(parents=True)
        self._patches = [
            mock.patch.object(app, 'queue_dir', return_value=self.queue),
            mock.patch.object(app, '_record_manual_requeue', return_value=None),
        ]
        for p in self._patches:
            p.start()
        self.client = app.app.test_client()

    def tearDown(self):
        for p in self._patches:
            p.stop()
        self._tmp.cleanup()

    def _write_held(self, task_id, raw_text):
        prompt = {} if raw_text is None else {'rawText': raw_text}
        task = {
            'id': task_id,
            'status': 'blocked',
            'history': [],
            'promptContext': prompt,
            'needsClarification': {'reason': 'design-decision'},
        }
        src = self.queue / 'needs-clarification' / (task_id + '.json')
        src.write_text(json.dumps(task))
        return src, task

    def _requeue(self, task_id, src, data, cause):
        with app.app.test_request_context():
            task_mod._requeue_adhoc_cause_fixed(task_id, src, data, cause, self.queue, None)
        return json.loads((self.queue / 'adhoc' / (task_id + '.json')).read_text())

    def test_empty_rawtext_requeue_keeps_rawtext_empty_and_records_cause(self):
        src, data = self._write_held('t1', '')
        out = self._requeue('t1', src, data, 'the merged fix for X')
        self.assertFalse(out['promptContext'].get('rawText'))
        self.assertTrue(any('the merged fix for X' in e for e in out['priorRejectionFeedback']))

    def test_missing_rawtext_requeue_keeps_rawtext_empty_and_records_cause(self):
        src, data = self._write_held('t2', None)
        out = self._requeue('t2', src, data, 'the merged fix for Y')
        self.assertFalse(out['promptContext'].get('rawText'))
        self.assertTrue(any('the merged fix for Y' in e for e in out['priorRejectionFeedback']))

    def test_nonempty_rawtext_requeue_still_appends_note(self):
        src, data = self._write_held('t3', 'original text')
        out = self._requeue('t3', src, data, 'the merged fix for Z')
        raw = out['promptContext']['rawText']
        self.assertTrue(raw.startswith('original text'))
        self.assertIn('NOTE (automatic requeue', raw)
        self.assertNotIn('priorRejectionFeedback', out)

    def test_answer_with_empty_rawtext_goes_to_prior_feedback(self):
        self._write_held('t4', '')
        resp = self.client.post('/api/task/needs-clarification/t4/answer', json={'answer': 'use option A'})
        self.assertEqual(resp.status_code, 200)
        out = json.loads((self.queue / 'adhoc' / 't4.json').read_text())
        self.assertFalse(out['promptContext'].get('rawText'))
        self.assertTrue(any('use option A' in e for e in out['priorRejectionFeedback']))

    def test_answer_with_nonempty_rawtext_appends_decision(self):
        self._write_held('t5', 'original text')
        resp = self.client.post('/api/task/needs-clarification/t5/answer', json={'answer': 'use option B', 'from': 'owner-screen'})
        self.assertEqual(resp.status_code, 200)
        out = json.loads((self.queue / 'adhoc' / 't5.json').read_text())
        raw = out['promptContext']['rawText']
        self.assertTrue(raw.startswith('original text'))
        self.assertIn('HUMAN DESIGN DECISION', raw)
        self.assertNotIn('priorRejectionFeedback', out)


class TaskHelpersTest(unittest.TestCase):
    """Tests for pure helper functions in routes.task that are not covered by the
    EmptyRawTextRequeueTest suite."""

    def test_caller_name_with_valid_string(self):
        self.assertEqual(task_mod._caller_name({'caller': 'alice'}), 'alice')

    def test_caller_name_with_whitespace_stripped(self):
        self.assertEqual(task_mod._caller_name({'caller': '  bob  '}), 'bob')

    def test_caller_name_with_empty_string_returns_unknown(self):
        self.assertEqual(task_mod._caller_name({'caller': ''}), 'unknown')

    def test_caller_name_with_missing_key_returns_unknown(self):
        self.assertEqual(task_mod._caller_name({}), 'unknown')

    def test_caller_name_with_non_string_returns_unknown(self):
        self.assertEqual(task_mod._caller_name({'caller': 42}), 'unknown')

    def test_caller_name_with_none_returns_unknown(self):
        self.assertEqual(task_mod._caller_name({'caller': None}), 'unknown')

    def test_caller_name_with_non_dict_returns_unknown(self):
        self.assertEqual(task_mod._caller_name('not a dict'), 'unknown')

    def test_clean_requeue_feedback_strips_control_chars(self):
        result = task_mod._clean_requeue_feedback('hello\x00world\x7f')
        self.assertEqual(result, 'helloworld')

    def test_clean_requeue_feedback_trims_whitespace(self):
        result = task_mod._clean_requeue_feedback('  trimmed  ')
        self.assertEqual(result, 'trimmed')

    def test_clean_requeue_feedback_caps_at_max_chars(self):
        long_text = 'x' * 3000
        result = task_mod._clean_requeue_feedback(long_text)
        self.assertEqual(len(result), task_mod.REQUEUE_FEEDBACK_MAX_CHARS)

    def test_clean_requeue_feedback_returns_none_when_empty(self):
        result = task_mod._clean_requeue_feedback('   ')
        self.assertIsNone(result)

    def test_clean_requeue_feedback_raises_type_error_for_none_input(self):
        with self.assertRaises(TypeError):
            task_mod._clean_requeue_feedback(None)

    def test_is_apply_only_failure_with_raw_diff_and_apply_stage(self):
        task = {
            'rawDiff': 'diff --git a/file.py',
            'blockedStage': 'apply',
            'localVerdict': 'approved',
            'localVotes': [{'voter': 'a'}, {'voter': 'b'}],
        }
        self.assertTrue(task_mod._is_apply_only_failure(task))

    def test_is_apply_only_failure_without_raw_diff(self):
        task = {
            'blockedStage': 'apply',
            'localVerdict': 'approved',
            'localVotes': [{'voter': 'a'}, {'voter': 'b'}],
        }
        self.assertFalse(task_mod._is_apply_only_failure(task))

    def test_is_apply_only_failure_with_wrong_stage(self):
        task = {
            'rawDiff': 'diff',
            'blockedStage': 'review',
            'localVerdict': 'approved',
            'localVotes': [{'voter': 'a'}, {'voter': 'b'}],
        }
        self.assertFalse(task_mod._is_apply_only_failure(task))

    def test_is_apply_only_failure_with_legacy_approved_and_two_votes(self):
        task = {
            'rawDiff': 'diff',
            'blockedStage': 'apply',
            'localVerdict': 'approved',
            'localVotes': [{'voter': 'a'}, {'voter': 'b'}],
        }
        self.assertTrue(task_mod._is_apply_only_failure(task))

    def test_is_apply_only_failure_with_legacy_approved_but_one_vote(self):
        task = {
            'rawDiff': 'diff',
            'blockedStage': 'apply',
            'localVerdict': 'approved',
            'localVotes': [{'voter': 'a'}],
        }
        self.assertFalse(task_mod._is_apply_only_failure(task))

    def test_is_apply_only_failure_with_confident_majority_approve(self):
        task = {
            'rawDiff': 'diff',
            'blockedStage': 'apply',
            'localVerdict': 'Confident majority APPROVE (votes: 2/3 real) ...',
            'localVotes': [
                {'verdict': 'APPROVE', 'voter': 'a'},
                {'verdict': 'APPROVE', 'voter': 'b'},
                {'verdict': 'REJECT', 'voter': 'c'},
            ],
        }
        self.assertTrue(task_mod._is_apply_only_failure(task))

    def test_is_apply_only_failure_with_confident_majority_but_one_approve(self):
        task = {
            'rawDiff': 'diff',
            'blockedStage': 'apply',
            'localVerdict': 'Confident majority APPROVE (votes: 1/3 real) ...',
            'localVotes': [
                {'verdict': 'APPROVE', 'voter': 'a'},
                {'verdict': 'REJECT', 'voter': 'b'},
                {'verdict': 'REJECT', 'voter': 'c'},
            ],
        }
        self.assertFalse(task_mod._is_apply_only_failure(task))

    def test_is_apply_only_failure_with_non_approve_verdict(self):
        task = {
            'rawDiff': 'diff',
            'blockedStage': 'apply',
            'localVerdict': 'Confident majority REJECT (votes: 2/3 real) ...',
            'localVotes': [
                {'verdict': 'REJECT', 'voter': 'a'},
                {'verdict': 'REJECT', 'voter': 'b'},
            ],
        }
        self.assertFalse(task_mod._is_apply_only_failure(task))

    def test_is_apply_only_failure_with_non_string_verdict(self):
        task = {
            'rawDiff': 'diff',
            'blockedStage': 'apply',
            'localVerdict': 123,
            'localVotes': [{'voter': 'a'}, {'voter': 'b'}],
        }
        self.assertFalse(task_mod._is_apply_only_failure(task))

    def test_clean_slate_removes_stale_fields(self):
        data = {
            'blockedReason': 'old reason',
            'blockedStage': 'review',
            'status': 'blocked',
            'needsClarification': {'reason': 'x'},
            'localRejectCount': 5,
            'keep_me': 'should stay',
        }
        task_mod._clean_slate_for_fresh_adhoc_attempt(data)
        self.assertEqual(data['status'], 'pending')
        self.assertNotIn('blockedReason', data)
        self.assertNotIn('blockedStage', data)
        self.assertNotIn('needsClarification', data)
        self.assertNotIn('localRejectCount', data)
        self.assertEqual(data['keep_me'], 'should stay')

    def test_partial_work_decision_non_continuation(self):
        data = {'isAgenticContinuation': False}
        self.assertEqual(task_mod._partial_work_decision(data, 5, False), 'none')

    def test_partial_work_decision_no_limit(self):
        data = {'isAgenticContinuation': True, 'agenticContinuationCount': 3}
        self.assertEqual(task_mod._partial_work_decision(data, None, False), 'dismiss_no_limit')

    def test_partial_work_decision_at_limit(self):
        data = {'isAgenticContinuation': True, 'agenticContinuationCount': 5}
        self.assertEqual(task_mod._partial_work_decision(data, 5, False), 'dismiss_limit')

    def test_partial_work_decision_below_limit_keep(self):
        data = {'isAgenticContinuation': True, 'agenticContinuationCount': 3}
        self.assertEqual(task_mod._partial_work_decision(data, 5, False), 'keep')

    def test_partial_work_decision_below_limit_drop(self):
        data = {'isAgenticContinuation': True, 'agenticContinuationCount': 3}
        self.assertEqual(task_mod._partial_work_decision(data, 5, True), 'drop')


if __name__ == '__main__':
    unittest.main()
