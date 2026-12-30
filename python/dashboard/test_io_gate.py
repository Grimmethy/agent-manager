import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import io_gate  # noqa: E402


class DecideTests(unittest.TestCase):
    def test_below_limit_is_ok(self):
        result = io_gate.decide(10.0, 79.9)
        print("79.9 ok =", result["ok"])
        self.assertTrue(result["ok"])

    def test_exactly_at_limit_refuses(self):
        result = io_gate.decide(10.0, 80.0)
        print("80.0 ok =", result["ok"])
        self.assertFalse(result["ok"])

    def test_above_limit_refuses(self):
        result = io_gate.decide(10.0, 85.0)
        print("85.0 ok =", result["ok"])
        self.assertFalse(result["ok"])

    def test_avg10_is_ignored(self):
        low = io_gate.decide(1.0, 85.0)
        high = io_gate.decide(99.0, 85.0)
        self.assertEqual(low["ok"], high["ok"])
        self.assertFalse(low["ok"])

    def test_reason_contains_avg60_and_limit(self):
        result = io_gate.decide(10.0, 85.0)
        self.assertIn("85.0", result["reason"])
        self.assertIn("80", result["reason"])

    def test_remedy_mentions_pause_and_80(self):
        result = io_gate.decide(10.0, 85.0)
        self.assertIn("pause", result["remedy"].lower())
        self.assertIn("80", result["remedy"])

    def test_unreadable_value_refuses_with_reason(self):
        result = io_gate.decide(None, None)
        self.assertFalse(result["ok"])
        self.assertIn("could not be read", result["reason"])


class SettleTests(unittest.TestCase):
    def test_success_on_later_attempt(self):
        readings = iter([90.0, 85.0, 50.0])
        sleeps = []
        result = io_gate.settle(lambda: next(readings), attempts=3,
                                sleep_fn=sleeps.append)
        self.assertTrue(result["ok"])
        self.assertEqual(len(sleeps), 2)

    def test_exhaustion_returns_last_refusal(self):
        calls = []

        def reader():
            calls.append(1)
            return 81.0 + len(calls)

        sleeps = []
        result = io_gate.settle(reader, attempts=3, sleep_fn=sleeps.append)
        print("settle reads =", len(calls))
        self.assertEqual(len(calls), 3)
        self.assertFalse(result["ok"])
        self.assertIn("84.0", result["reason"])
        self.assertIn("pause", result["remedy"].lower())
        self.assertEqual(len(sleeps), 2)

    def test_raising_reader_does_not_escape(self):
        def reader():
            raise OSError("no pressure file")

        sleeps = []
        result = io_gate.settle(reader, attempts=2, sleep_fn=sleeps.append)
        print("raising reader reason =", result["reason"])
        self.assertFalse(result["ok"])
        self.assertIn("could not be read", result["reason"])
        self.assertEqual(len(sleeps), 1)


if __name__ == "__main__":
    unittest.main()
