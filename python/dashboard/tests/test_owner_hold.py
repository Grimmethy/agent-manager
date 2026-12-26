"""An owner's hold cannot be replaced by a merge from a non-human source."""
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import branch_verdicts as bv  # noqa: E402


class OwnerHoldTest(unittest.TestCase):
    def setUp(self):
        self._old_events = os.environ.get('AGENT_MANAGER_QUEUE_EVENTS')
        os.environ['AGENT_MANAGER_QUEUE_EVENTS'] = 'off'
        self._tmp = tempfile.TemporaryDirectory()
        self.queue_dir = os.path.join(self._tmp.name, 'queue')
        os.makedirs(self.queue_dir)

    def tearDown(self):
        self._tmp.cleanup()
        if self._old_events is None:
            os.environ.pop('AGENT_MANAGER_QUEUE_EVENTS', None)
        else:
            os.environ['AGENT_MANAGER_QUEUE_EVENTS'] = self._old_events

    def test_worker_merge_over_owner_hold_is_refused_and_hold_stays(self):
        branch, sha = 'adhoc-ff-15-manager-link-routes-1798003062786', 'abc1234'
        bv.record_verdict(self.queue_dir, branch, sha, 'hold', [], 'chat')
        bv.mark_owner_hold(self.queue_dir, branch, sha)
        with self.assertRaises(bv.VerdictSupersedeRefused):
            bv.record_verdict(self.queue_dir, branch, sha, 'merge', [], 'worker')
        stored = (bv.load_verdicts(self.queue_dir).get(branch) or {}).get(sha)
        self.assertEqual(stored['verdict'], 'hold')
        self.assertIs(stored['owner_decision'], True)


if __name__ == '__main__':
    unittest.main()
