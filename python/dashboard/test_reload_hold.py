"""Unit tests for python/dashboard/reload_hold.py."""
import threading
import unittest
from pathlib import Path
from unittest import mock

import flask

from python.dashboard import reload_hold

try:
    from werkzeug._reloader import ReloaderLoop
except ImportError:  # pragma: no cover
    ReloaderLoop = None


class _FakeLoop:
    """Stands in for ReloaderLoop; records the thread, never exits."""
    records = []

    def trigger_reload(self, filename):
        _FakeLoop.records.append(threading.get_ident())


class _NoMethodLoop:
    pass


def _hold_count():
    with reload_hold._lock:
        return reload_hold._count


class ReloadHoldTests(unittest.TestCase):
    def setUp(self):
        reload_hold.uninstall_gate()
        with reload_hold._lock:
            reload_hold._count = 0
        _FakeLoop.records = []

    def tearDown(self):
        reload_hold.uninstall_gate()
        with reload_hold._lock:
            reload_hold._count = 0

    def test_no_hold_runs_trigger_at_once_on_caller_thread(self):
        self.assertTrue(reload_hold.install_gate(_FakeLoop))
        _FakeLoop().trigger_reload("x.py")
        self.assertEqual(_FakeLoop.records, [threading.get_ident()])

    def test_held_trigger_waits_for_last_hold_then_runs_once_on_same_thread(self):
        self.assertTrue(reload_hold.install_gate(_FakeLoop))
        started = threading.Event()
        finished = threading.Event()

        def worker():
            started.set()
            _FakeLoop().trigger_reload("x.py")
            finished.set()

        reload_hold._take()
        reload_hold._take()
        t = threading.Thread(target=worker)
        t.start()
        self.assertTrue(started.wait(5))
        reload_hold.release()
        self.assertEqual(_FakeLoop.records, [])
        self.assertFalse(finished.is_set())
        reload_hold.release()
        t.join(5)
        self.assertFalse(t.is_alive())
        self.assertEqual(_FakeLoop.records, [t.ident])

    def test_missing_method_returns_false_and_raises_nothing(self):
        with self.assertLogs(reload_hold.log, level="WARNING"):
            self.assertFalse(reload_hold.install_gate(_NoMethodLoop))
        self.assertIsNone(reload_hold._installed)

    def test_install_twice_wraps_once(self):
        with mock.patch.object(reload_hold, "wait_until_free") as waiter:
            self.assertTrue(reload_hold.install_gate(_FakeLoop))
            self.assertTrue(reload_hold.install_gate(_FakeLoop))
            _FakeLoop().trigger_reload("x.py")
        self.assertEqual(waiter.call_count, 1)
        self.assertEqual(_FakeLoop.records, [threading.get_ident()])

    @unittest.skipIf(ReloaderLoop is None, "werkzeug reloader not importable")
    def test_real_reloader_loop_gated_and_restored(self):
        original = ReloaderLoop.__dict__["trigger_reload"]
        try:
            self.assertTrue(reload_hold.install_gate())
            self.assertIsNot(ReloaderLoop.__dict__["trigger_reload"], original)
        finally:
            reload_hold.uninstall_gate()
        self.assertIs(ReloaderLoop.__dict__["trigger_reload"], original)

    def test_held_until_sent_keeps_hold_until_response_closed(self):
        app = flask.Flask(__name__)

        def view():
            self.assertEqual(_hold_count(), 1)
            return "ok"

        wrapped = reload_hold.held_until_sent(view)
        with app.test_request_context():
            response = wrapped()
            self.assertEqual(_hold_count(), 1)
            response.close()
            self.assertEqual(_hold_count(), 0)

    def test_held_until_sent_releases_once_when_view_raises(self):
        app = flask.Flask(__name__)

        def view():
            # One extra hold taken by the test: after the raise, exactly one
            # release must have happened for the wrapper's hold.
            raise RuntimeError("boom")

        wrapped = reload_hold.held_until_sent(view)
        reload_hold._take()
        with app.test_request_context():
            with self.assertRaises(RuntimeError):
                wrapped()
        self.assertEqual(_hold_count(), 1)
        reload_hold.release()
        self.assertEqual(_hold_count(), 0)

    def test_install_gate_called_once_in_main_before_app_run(self):
        src = (Path(__file__).resolve().parent / "app.py").read_text(encoding="utf-8")
        main_index = src.index('if __name__ == "__main__":')
        install_index = src.index("install_gate()", main_index)
        run_index = src.index("\n    app.run(", main_index)
        self.assertLess(main_index, install_index)
        self.assertLess(install_index, run_index)
        self.assertEqual(src.count("install_gate()"), 1)


if __name__ == "__main__":
    unittest.main()
