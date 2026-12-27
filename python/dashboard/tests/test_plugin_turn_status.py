import json
import os
import socket
import sys
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from plugin_turn_status import plugin_turn_status  # noqa: E402


def _serve(status=200, body=b"", delay=0.0):
    """Start a local server. Returns (server, state). state['count'] is the
    number of requests received; state['event'] is set when the first one arrives."""
    state = {"count": 0, "event": threading.Event(), "lock": threading.Lock()}

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            with state["lock"]:
                state["count"] += 1
            state["event"].set()
            if delay:
                time.sleep(delay)
            try:
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
            except OSError:
                pass

        def log_message(self, *args):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    server.daemon_threads = True
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server, state


class PluginTurnStatusTest(unittest.TestCase):
    def _probe(self, status=200, body=b"", timeout=1.0, delay=0.0):
        server, state = _serve(status, body, delay)
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        entry = {
            "url": "http://127.0.0.1:%d" % server.server_address[1],
            "turnStatusPath": "/turn",
        }
        result = plugin_turn_status(entry, timeout=timeout)
        self.assertTrue(state["event"].wait(2.0), "server never received the request")
        return result, state["count"]

    def _json(self, payload):
        return json.dumps(payload).encode("utf-8")

    def test_running_with_reason(self):
        result, count = self._probe(body=self._json({"running": True, "text": "Chat turn in progress"}))
        self.assertEqual(result, ("running", "Chat turn in progress"))
        self.assertEqual(count, 1)

    def test_idle(self):
        result, count = self._probe(body=self._json({"running": False}))
        self.assertEqual(result, ("idle", None))
        self.assertEqual(count, 1)

    def test_running_without_text_is_unknown(self):
        result, count = self._probe(body=self._json({"running": True}))
        self.assertEqual(result[0], "unknown")
        self.assertTrue(result[1])
        self.assertEqual(count, 1)

    def test_running_with_empty_text_is_unknown(self):
        result, count = self._probe(body=self._json({"running": True, "text": ""}))
        self.assertEqual(result[0], "unknown")
        self.assertTrue(result[1])
        self.assertEqual(count, 1)

    def test_running_with_whitespace_text_is_unknown(self):
        result, count = self._probe(body=self._json({"running": True, "text": "   "}))
        self.assertEqual(result[0], "unknown")
        self.assertTrue(result[1])
        self.assertEqual(count, 1)

    def test_running_as_string_is_unknown(self):
        result, count = self._probe(body=self._json({"running": "true", "text": "x"}))
        self.assertEqual(result[0], "unknown")
        self.assertEqual(count, 1)

    def test_running_as_int_is_unknown(self):
        result, count = self._probe(body=self._json({"running": 1, "text": "x"}))
        self.assertEqual(result[0], "unknown")
        self.assertEqual(count, 1)

    def test_missing_running_is_unknown(self):
        result, count = self._probe(body=self._json({"text": "x"}))
        self.assertEqual(result[0], "unknown")
        self.assertEqual(count, 1)

    def test_non_200_status_is_unknown(self):
        result, count = self._probe(status=500, body=self._json({"running": False}))
        self.assertEqual(result[0], "unknown")
        self.assertTrue(result[1])
        self.assertEqual(count, 1)

    def test_non_json_body_is_unknown(self):
        result, count = self._probe(body=b"<html>not json</html>")
        self.assertEqual(result[0], "unknown")
        self.assertEqual(count, 1)

    def test_non_object_json_is_unknown(self):
        result, count = self._probe(body=self._json([True]))
        self.assertEqual(result[0], "unknown")
        self.assertEqual(count, 1)

    def test_missing_turn_status_path_makes_no_request(self):
        server, state = _serve(body=self._json({"running": False}))
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        entry = {"url": "http://127.0.0.1:%d" % server.server_address[1]}
        result = plugin_turn_status(entry, timeout=1.0)
        self.assertEqual(result[0], "unknown")
        self.assertTrue(result[1])
        time.sleep(0.1)
        self.assertEqual(state["count"], 0)

    def test_connection_refused_is_unknown(self):
        sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
        sock.close()
        result = plugin_turn_status({"url": "http://127.0.0.1:%d" % port, "turnStatusPath": "/turn"}, timeout=1.0)
        self.assertEqual(result[0], "unknown")
        self.assertTrue(result[1])

    def test_slow_server_times_out_as_unknown(self):
        start = time.monotonic()
        result, count = self._probe(body=self._json({"running": False}), timeout=0.2, delay=1.0)
        elapsed = time.monotonic() - start
        self.assertEqual(result[0], "unknown")
        self.assertTrue(result[1])
        self.assertLess(elapsed, 0.2 + 0.5)
        self.assertEqual(count, 1)


if __name__ == "__main__":
    unittest.main()
