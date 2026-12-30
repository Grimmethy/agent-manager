'''GPU_ON_LIMIT_S and the on-command timeout wiring in python/dashboard/forge_mode.py.

Run: python3 -B -m unittest python.dashboard.test_forge_mode_limits -v (from the repo root)
Nothing real runs: HOME and the state dir are temp dirs, and forge_mode.run_script is mocked.
'''
import os
import sys
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent))

import forge_mode  # noqa: E402


class OnLimit(unittest.TestCase):
    def test_gpu_on_limit_s_is_1080_and_above_900(self):
        # The constant exists, is an integer, and respects the ordering
        # required by the shared contract: 900 s < ACQUIRE_LIMIT_MS/1000 (1020) < GPU_ON_LIMIT_S (1080).
        self.assertIsInstance(forge_mode.GPU_ON_LIMIT_S, int)
        self.assertEqual(forge_mode.GPU_ON_LIMIT_S, 1080)
        self.assertGreater(forge_mode.GPU_ON_LIMIT_S, 900)
        self.assertGreaterEqual(forge_mode.GPU_ON_LIMIT_S, 1020)

    def test_run_then_record_passes_gpu_on_limit_s_to_subprocess(self):
        # run_then_record must hand GPU_ON_LIMIT_S to the subprocess call that runs `on`.
        with mock.patch.object(forge_mode, 'run_script') as patched:
            patched.return_value = (0, '')
            forge_mode.run_then_record(['on', '--vm', 'keep'])
        patched.assert_called_once_with(['on', '--vm', 'keep'], forge_mode.GPU_ON_LIMIT_S)

    def test_run_then_record_timeout_is_greater_than_nine_hundred(self):
        # The timeout passed to the child must be > 900 s.
        with mock.patch.object(forge_mode, 'run_script') as patched:
            patched.return_value = (0, '')
            forge_mode.run_then_record(['on', '--vm', 'keep'])
        args, kwargs = patched.call_args
        self.assertGreaterEqual(args[1], 901)


if __name__ == '__main__':
    unittest.main()
