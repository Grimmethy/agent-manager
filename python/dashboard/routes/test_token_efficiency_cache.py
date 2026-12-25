import os
import subprocess
import sys
import tempfile
import threading
import time
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import token_efficiency_cache as tec  # noqa: E402


def _wait_until(pred, timeout=5.0):
    end = time.time() + timeout
    while time.time() < end:
        if pred():
            return True
        time.sleep(0.01)
    return pred()


class TokenEfficiencyCacheTest(unittest.TestCase):
    def setUp(self):
        tec.reset_for_tests()

    def tearDown(self):
        tec.reset_for_tests()

    def test_same_days_starts_one_thread_and_calls_compute_once(self):
        release = threading.Event()
        calls = []

        def compute():
            calls.append(1)
            release.wait(5)
            return {"ok": True}

        self.assertTrue(tec.start_refresh(7, (1,), compute))
        self.assertFalse(tec.start_refresh(7, (1,), compute))
        self.assertTrue(_wait_until(lambda: len(calls) == 1))
        self.assertTrue(tec.in_flight(7))
        self.assertIsNone(tec.get_entry(7))
        release.set()
        self.assertTrue(_wait_until(lambda: tec.get_entry(7) is not None))
        self.assertEqual(len(calls), 1)

    def test_different_days_starts_its_own_thread(self):
        release = threading.Event()
        calls = []

        def compute():
            calls.append(1)
            release.wait(5)
            return "r"

        self.assertTrue(tec.start_refresh(7, (1,), compute))
        self.assertTrue(tec.start_refresh(30, (1,), compute))
        self.assertTrue(_wait_until(lambda: len(calls) == 2))
        release.set()
        self.assertTrue(_wait_until(lambda: tec.get_entry(7) and tec.get_entry(30)))

    def test_stored_entry_has_report_signature_and_computed_at(self):
        tec.start_refresh(7, (1, 2), lambda: {"x": 1})
        self.assertTrue(_wait_until(lambda: tec.get_entry(7) is not None))
        entry = tec.get_entry(7)
        self.assertEqual(entry["report"], {"x": 1})
        self.assertEqual(entry["signature"], (1, 2))
        self.assertIsInstance(entry["computedAt"], float)
        self.assertFalse(tec.in_flight(7))

    def test_compute_failure_keeps_previous_entry_and_allows_retry(self):
        tec.start_refresh(7, (1,), lambda: "old")
        self.assertTrue(_wait_until(lambda: tec.get_entry(7) is not None))

        def boom():
            raise RuntimeError("boom")

        tec.start_refresh(7, (2,), boom)
        self.assertTrue(_wait_until(lambda: not tec.in_flight(7)))
        self.assertEqual(tec.get_entry(7)["report"], "old")
        self.assertEqual(tec.get_entry(7)["signature"], (1,))
        self.assertTrue(tec.start_refresh(7, (3,), lambda: "new"))
        self.assertTrue(_wait_until(lambda: tec.get_entry(7)["report"] == "new"))

    def test_queue_signature_is_int_tuple_and_tracks_mtime(self):
        with tempfile.TemporaryDirectory() as root:
            os.makedirs(os.path.join(root, "queue", "pending"))
            rec = os.path.join(root, "queue", "pending", "T-1.json")
            with open(rec, "w") as f:
                f.write("{}")
            env = {"AGENT_MANAGER_PIPELINE_DIR": root}
            sig1 = tec.queue_signature(env)
            self.assertIsInstance(sig1, tuple)
            self.assertTrue(all(isinstance(v, int) for v in sig1))
            os.utime(rec, ns=(1_000_000_000_000, 2_000_000_000_000))
            sig2 = tec.queue_signature(env)
            self.assertNotEqual(sig1, sig2)

    def test_queue_signature_missing_paths_use_zero(self):
        with tempfile.TemporaryDirectory() as root:
            sig = tec.queue_signature({"AGENT_MANAGER_PIPELINE_DIR": root})
            self.assertEqual(sig, (0, 0))

    def test_module_imports_without_token_efficiency(self):
        here = os.path.dirname(os.path.abspath(__file__))
        code = ("import sys; sys.path.insert(0, %r); import token_efficiency_cache; "
                "print('token_efficiency' in sys.modules)") % here
        out = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True, check=True)
        self.assertEqual(out.stdout.strip(), "False")

    def test_reset_for_tests_clears_everything(self):
        tec.start_refresh(7, (1,), lambda: "r")
        self.assertTrue(_wait_until(lambda: tec.get_entry(7) is not None))
        tec.reset_for_tests()
        self.assertIsNone(tec.get_entry(7))
        self.assertFalse(tec.in_flight(7))


if __name__ == "__main__":
    unittest.main()
