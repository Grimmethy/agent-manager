"""Regression: the dashboard's QUEUE_STATES must include the adhoc queue directory,
which the Node-side pipeline treats as a real queue state.

Run: python -m unittest python/dashboard/test_queue_states.py
"""

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from app_settings_helpers import QUEUE_STATES  # noqa: E402


class QueueStatesTest(unittest.TestCase):
    def test_adhoc_is_a_queue_state(self):
        self.assertIn("adhoc", QUEUE_STATES)

    def test_existing_states_keep_their_order(self):
        self.assertEqual(
            QUEUE_STATES[:8],
            ["pending", "review", "approved", "blocked", "done",
             "needs-clarification", "awaiting-confirm", "coordinating"],
        )


if __name__ == "__main__":
    unittest.main()
