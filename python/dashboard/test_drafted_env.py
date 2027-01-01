"""A project's tests command gets only what a test needs."""
import os
import tempfile
import unittest

import sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import drafted_env


class TestDraftedEnv(unittest.TestCase):
    def test_the_command_sees_nothing_else_of_the_caller(self):
        before = os.environ.get("PROBE_SETTING")
        os.environ["PROBE_SETTING"] = "harmless"
        try:
            with tempfile.TemporaryDirectory() as cwd:
                r = drafted_env.run('echo "seen=${PROBE_SETTING:-none}"; test -d "$TMPDIR" && test -f "$HOME/.gitconfig"', cwd)
        finally:
            if before is None:
                os.environ.pop("PROBE_SETTING", None)
            else:
                os.environ["PROBE_SETTING"] = before
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(r.stdout.strip(), "seen=none")


if __name__ == "__main__":
    unittest.main()
