"""Unit tests for python/dashboard/reload_hold.py."""
import unittest

from python.dashboard import reload_hold


class _Stub:
    def __init__(self):
        self.calls = 0

    def __call__(self):
        self.calls += 1


class ReloadHoldTests(unittest.TestCase):
    def setUp(self):
        reload_hold._count = 0
        reload_hold._pending = None

    def test_no_hold_runs_trigger_now(self):
        stub = _Stub()
        self.assertTrue(reload_hold.request_reload(stub, "x.py"))
        self.assertEqual(stub.calls, 1)

    def test_hold_defers_and_does_not_call_stub(self):
        stub = _Stub()
        with reload_hold.hold():
            self.assertFalse(reload_hold.request_reload(stub, "x.py"))
            self.assertEqual(stub.calls, 0)
        self.assertEqual(stub.calls, 1)

    def test_release_runs_pending_trigger_once(self):
        stub = _Stub()
        with reload_hold.hold():
            reload_hold.request_reload(stub, "x.py")
        self.assertEqual(stub.calls, 1)
        reload_hold.release()
        self.assertEqual(stub.calls, 1)

    def test_exception_inside_hold_still_releases(self):
        stub = _Stub()
        with self.assertRaises(RuntimeError):
            with reload_hold.hold():
                raise RuntimeError("boom")
        self.assertEqual(reload_hold._count, 0)
        self.assertTrue(reload_hold.request_reload(stub, "x.py"))
        self.assertEqual(stub.calls, 1)


if __name__ == "__main__":
    unittest.main()
