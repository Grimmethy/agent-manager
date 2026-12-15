'''GET /api/queue/needs-clarification?project=... keeps the hold on each row.

The needs-clarification table reads needsClarification (reason, question, options) from
every row; the project-aware branch used to return only id/title/state/project/dependsOn,
so the Detail column was empty on the page (which always asks with project=active).

Run with: python3 -I python/dashboard/tests/test_queue_state_project_needs_clarification.py
'''
import json
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest import mock

_DASHBOARD = Path(__file__).resolve().parents[1]
if str(_DASHBOARD) not in sys.path:
    sys.path.insert(0, str(_DASHBOARD))

from flask import Flask  # noqa: E402


def _read_json_safe(path):
    try:
        return json.loads(Path(path).read_text(encoding='utf-8'))
    except (OSError, ValueError):
        return None


class ProjectBranchKeepsHoldTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        root = Path(self.tmp.name)
        self.qdir = root / 'queue'
        (self.qdir / 'needs-clarification').mkdir(parents=True)
        (self.qdir / 'pending').mkdir()
        (self.qdir / 'needs-clarification' / 'a1.json').write_text(json.dumps({
            'id': 'a1', 'title': 'A one', 'status': 'needs-clarification',
            'needsClarification': {'reason': 'design-decision', 'openQuestions': 'Which repo owns it?', 'options': [{}, {}]},
        }), encoding='utf-8')
        (self.qdir / 'needs-clarification' / 'a2.json').write_text(json.dumps({'id': 'a2', 'title': 'A two'}), encoding='utf-8')
        (self.qdir / 'pending' / 'p1.json').write_text(json.dumps({'id': 'p1', 'title': 'P one', 'status': 'pending'}), encoding='utf-8')
        fake = types.ModuleType('app')
        fake.QUEUE_STATES = ('pending', 'needs-clarification')
        fake.queue_dir = lambda: self.qdir
        fake.read_json_safe = _read_json_safe
        fake.task_summary = lambda d: d
        fake._active_project_label = lambda: 'active'
        fake.read_project_registry = lambda: []
        patcher = mock.patch.dict(sys.modules, {'app': fake})
        patcher.start()
        self.addCleanup(patcher.stop)
        from routes import shared_misc
        self.shared_misc = shared_misc

    def _get(self, state):
        app = Flask(__name__)
        with app.test_request_context(f'/api/queue/{state}?project=active&limit=5&offset=0'):
            return self.shared_misc.api_queue_state(state).get_json()

    def test_needs_clarification_rows_carry_the_hold_and_status(self):
        rows = {r['id']: r for r in self._get('needs-clarification')['items']}
        self.assertEqual(rows['a1']['needsClarification']['openQuestions'], 'Which repo owns it?')
        self.assertEqual(rows['a1']['status'], 'needs-clarification')
        self.assertNotIn('needsClarification', rows['a2'])

    def test_other_states_gain_no_hold_field(self):
        rows = self._get('pending')['items']
        self.assertEqual([r['id'] for r in rows], ['p1'])
        self.assertNotIn('needsClarification', rows[0])


if __name__ == '__main__':
    unittest.main()
