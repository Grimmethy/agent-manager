'''Tests for the HUB0536 cascade retire panel: cascade planning/refusal (server module) and the panel source (client).

unittest only, no timers, no network. Uses a temp queue dir.
'''
import json
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import hub_retire_cascade as hrc  # noqa: E402


def _write(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data), encoding='utf-8')


class CascadePlanTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.qdir = Path(self._tmp.name)

    def tearDown(self):
        self._tmp.cleanup()

    def test_a_nested_child_hub_and_leaf_give_no_blocker_and_children_come_first(self):
        q = self.qdir
        _write(q / 'coordinating' / 'ROOT.json', {'id': 'ROOT', 'subTasks': [{'id': 'CHILD'}, {'id': 'LEAF'}]})
        _write(q / 'coordinating' / 'CHILD.json', {'id': 'CHILD', 'subTasks': [{'id': 'GRAND'}]})
        _write(q / 'adhoc' / 'GRAND.json', {'id': 'GRAND'})
        _write(q / 'adhoc' / 'LEAF.json', {'id': 'LEAF'})
        blockers, order = hrc.plan_cascade('ROOT', q)
        self.assertEqual(blockers, [])
        self.assertIn('CHILD', order)
        self.assertLess(order.index('CHILD'), order.index('ROOT'))
        self.assertLess(order.index('GRAND'), order.index('CHILD'))

    def test_an_in_flight_grandchild_is_a_blocker_and_refusal_records_every_blocker(self):
        q = self.qdir
        _write(q / 'coordinating' / 'ROOT.json', {'id': 'ROOT', 'subTasks': [{'id': 'CHILD'}]})
        _write(q / 'coordinating' / 'CHILD.json', {'id': 'CHILD', 'subTasks': [{'id': 'BUSY'}]})
        _write(q / 'review' / 'BUSY.json', {'id': 'BUSY'})
        blockers, order = hrc.plan_cascade('ROOT', q)
        self.assertEqual(order, [])
        self.assertTrue(any(b.startswith('BUSY ') for b in blockers), blockers)

        before = hrc.COUNTERS['hub_retire_refusals']
        result = hrc.refuse_cascade('ROOT', blockers, 'test', 'why', q)
        self.assertFalse(result['ok'])
        self.assertEqual(hrc.COUNTERS['hub_retire_refusals'], before + 1)
        root = json.loads((q / 'coordinating' / 'ROOT.json').read_text(encoding='utf-8'))
        refused = [e for e in root['history'] if e.get('type') == 'refused']
        self.assertEqual(len(refused), 1)
        self.assertEqual(refused[0]['blockers'], blockers)


class PanelSourceTests(unittest.TestCase):
    def setUp(self):
        static = HERE / 'static' / 'js'
        self.modal = (static / 'task-detail-modal.js').read_text(encoding='utf-8')
        self.helper = (static / 'hub-retire.js').read_text(encoding='utf-8')

    def test_c_confirm_is_rendered_disabled_and_gated_by_label_on_input(self):
        self.assertIn('id="task-hub-retire-confirm" disabled', self.modal)
        self.assertIn('oninput = () => {', self.modal)
        self.assertIn('hubRetireLabelMatches(hubRetireLabel.value, task.hubLabel, task.id)', self.modal)
        self.assertIn('hubRetireLabelMatches', self.helper)

    def test_c_posts_cascade_true_and_renders_blockers_archived_and_cascade_root(self):
        self.assertIn('{ cascade: true }', self.modal)
        self.assertIn('options.cascade', self.helper)
        self.assertIn('blockers', self.modal)
        self.assertIn('payload.archived', self.modal)
        self.assertIn('payload.cascadeRoot', self.modal)


if __name__ == '__main__':
    unittest.main()
