"""The restart route lets the chat plugin finish first (routes/plugins.py api_plugin_restart)."""
import io
import json
import socket
import os
import sys
import unittest
import urllib.error
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import app as dashboard
from routes import plugins

ENTRY = {"name": "chat", "slot": "chat-sidebar", "url": "http://localhost:1", "process": {"command": "x"}}


class Answer(io.BytesIO):
    def __init__(self, status, body):
        super().__init__(json.dumps(body).encode())
        self.status = status


def refused(code, body=None):
    return urllib.error.HTTPError("u", code, "no", {}, io.BytesIO(json.dumps(body or {}).encode()))


class RestartWhenQuietTest(unittest.TestCase):
    def post(self, plugin=None, query="", entry=ENTRY, healthy=(True,)):
        """plugin: what the plugin's url gives, an Answer or an exception."""
        manager = mock.Mock()
        manager.stop_entry.return_value = {"stopped": True, "pids": []}
        manager.start.return_value = True
        manager.current_pid.return_value = 1
        manager.PluginProcessManager.return_value.behind_checkout.return_value = {}
        with mock.patch.object(dashboard, "_read_plugins_manifest", return_value=[entry]), \
                mock.patch.object(dashboard, "_wait_for_plugin_health", side_effect=list(healthy)), \
                mock.patch.object(plugins.urllib.request, "urlopen", side_effect=[plugin]) as asked, \
                mock.patch.object(plugins, "plugin_process_manager", manager):
            answer = dashboard.app.test_client().post("/api/plugins/chat/restart" + query)
        return answer, asked, manager

    def test_the_chat_plugin_is_asked_to_wait_and_is_not_stopped(self):
        answer, _, manager = self.post(Answer(202, {"working": ["a"]}))
        self.assertEqual((answer.status_code, answer.get_json()["waiting"], answer.get_json()["working"]), (202, True, ["a"]))
        manager.stop_entry.assert_not_called()

    def test_a_slow_or_wrong_answer_restarts_nothing_and_says_so(self):
        for plugin in (socket.timeout("slow"), urllib.error.URLError(socket.timeout("slow")), refused(500), Answer(200, {})):
            answer, _, manager = self.post(plugin)
            self.assertEqual((answer.status_code, answer.get_json()["error"]), (503, "not-asked"), plugin)
            self.assertIn("nothing was restarted", answer.get_json()["description"])
            manager.stop_entry.assert_not_called()

    def test_a_plugin_that_is_off_or_has_no_such_route_is_restarted(self):
        for plugin in (refused(404), refused(405), urllib.error.URLError(ConnectionRefusedError())):
            answer, _, manager = self.post(plugin)
            self.assertEqual(answer.status_code, 200)
            manager.stop_entry.assert_called_once()

    def test_the_call_back_stops_only_after_a_yes_for_its_token(self):
        answer, asked, manager = self.post(Answer(200, {"go": True}), "?quiet_token=t1")
        self.assertEqual(json.loads(asked.call_args[0][0].data), {"token": "t1"})
        self.assertTrue(asked.call_args[0][0].full_url.endswith("/api/chat/restart-when-quiet/confirm"))
        manager.stop_entry.assert_called_once()
        for plugin, busy in ((refused(409, {"busy": True}), True), (refused(409, {"busy": False}), False),
                             (socket.timeout("slow"), False), (Answer(200, {"go": False}), False)):
            answer, _, manager = self.post(plugin, "?quiet_token=t1")
            self.assertEqual((answer.status_code, answer.get_json()["busy"]), (409, busy))
            manager.stop_entry.assert_not_called()

    def test_force_and_other_plugins_restart_without_asking(self):
        for query, entry in (("?force=true", ENTRY), ("", dict(ENTRY, slot="other"))):
            _, asked, manager = self.post(None, query, entry=entry)
            asked.assert_not_called()
            manager.stop_entry.assert_called_once()

    def test_a_plugin_that_does_not_come_up_is_started_once_more_and_it_is_told(self):
        answer, _, manager = self.post(None, "?force=true", healthy=(False, True))
        self.assertEqual((manager.start.call_count, answer.get_json()["health"], answer.get_json()["startRetried"]), (2, True, True))
        answer, _, manager = self.post(None, "?force=true", healthy=(False, False))
        self.assertEqual((manager.start.call_count, answer.get_json()["health"]), (2, False))


if __name__ == "__main__":
    unittest.main()
