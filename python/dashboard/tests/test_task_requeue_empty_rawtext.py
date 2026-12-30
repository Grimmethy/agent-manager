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
        resp = self.client.post('/api/task/needs-clarification/t5/answer', json={'answer': 'use option B'})
        self.assertEqual(resp.status_code, 200)
        out = json.loads((self.queue / 'adhoc' / 't5.json').read_text())
        raw = out['promptContext']['rawText']
        self.assertTrue(raw.startswith('original text'))
        self.assertIn('HUMAN DESIGN DECISION', raw)
        self.assertNotIn('priorRejectionFeedback', out)


if __name__ == '__main__':
    unittest.main()
