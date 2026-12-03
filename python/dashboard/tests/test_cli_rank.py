"""Tests for python/dashboard/cli.py -- the --rank flag.

The CLI makes one HTTP request to GET /api/feature-rank and prints the rank badge
text and rankReason for a given task ID. The tests mock the HTTP request to avoid
needing a running dashboard.

Run: python -m unittest python.dashboard.tests.test_cli_rank -v
"""
import io
import json
import sys
import unittest
from contextlib import redirect_stdout, redirect_stderr
from unittest import mock

sys.path.insert(0, str(__import__("pathlib").Path(__file__).parent.parent))

import cli  # noqa: E402


def _make_response(status_code, body, headers=None):
    """A fake urllib response object."""
    resp = mock.Mock()
    resp.status = status_code
    resp.read.return_value = json.dumps(body).encode("utf-8")
    resp.getheaders.return_value = headers or [("content-type", "application/json")]
    resp.__enter__ = mock.Mock(return_value=resp)
    resp.__exit__ = mock.Mock(return_value=False)
    return resp


def _run_cli(*args, expect_exit=0):
    """Run the CLI with the given args, capture stdout and stderr, return (stdout, stderr, exit_code)."""
    stdout = io.StringIO()
    stderr = io.StringIO()
    with redirect_stdout(stdout), redirect_stderr(stderr):
        try:
            exit_code = cli.main(list(args))
        except SystemExit as exc:
            exit_code = exc.code
    return stdout.getvalue(), stderr.getvalue(), exit_code


class RankFlagTest(unittest.TestCase):
    """Test the --rank flag with mocked HTTP responses."""

    @mock.patch("urllib.request.urlopen")
    def test_rank_set_and_synced_true_prints_rank_n(self, mock_urlopen):
        """When rank is set and synced is true, output contains 'rank N'."""
        mock_response = _make_response(200, {
            "ranks": {
                "task-123": {
                    "rank": 3,
                    "synced": True,
                    "reason": None,
                    "featureSlug": "feature-a",
                    "featureRank": 3,
                    "rankReason": "rank 3 (feature-a)"
                }
            },
            "meta": {},
            "receivedAt": "2026-12-03T00:00:00Z",
            "count": 1,
            "synced": True,
            "reason": None
        })
        mock_urlopen.return_value = mock_response

        stdout, stderr, exit_code = _run_cli("--rank", "task-123")

        self.assertEqual(exit_code, 0)
        self.assertIn("badge: rank 3", stdout)
        self.assertIn("rankReason: rank 3 (feature-a)", stdout)

    @mock.patch("urllib.request.urlopen")
    def test_rank_null_prints_unranked(self, mock_urlopen):
        """When rank is null, output contains 'unranked'."""
        mock_response = _make_response(200, {
            "ranks": {
                "task-456": {
                    "rank": None,
                    "synced": True,
                    "reason": None,
                    "featureSlug": None,
                    "featureRank": None,
                    "rankReason": "unranked"
                }
            },
            "meta": {},
            "receivedAt": "2026-12-03T00:00:00Z",
            "count": 1,
            "synced": True,
            "reason": None
        })
        mock_urlopen.return_value = mock_response

        stdout, stderr, exit_code = _run_cli("--rank", "task-456")

        self.assertEqual(exit_code, 0)
        self.assertIn("badge: unranked", stdout)
        self.assertIn("rankReason: unranked", stdout)

    @mock.patch("urllib.request.urlopen")
    def test_synced_false_prints_rank_not_synced(self, mock_urlopen):
        """When synced is false, output contains 'rank not synced ('."""
        mock_response = _make_response(200, {
            "ranks": {
                "task-789": {
                    "rank": 5,
                    "synced": False,
                    "reason": "map missing",
                    "featureSlug": "feature-b",
                    "featureRank": 5,
                    "rankReason": "rank not synced"
                }
            },
            "meta": {},
            "receivedAt": "2026-12-03T00:00:00Z",
            "count": 1,
            "synced": False,
            "reason": "map missing"
        })
        mock_urlopen.return_value = mock_response

        stdout, stderr, exit_code = _run_cli("--rank", "task-789")

        self.assertEqual(exit_code, 0)
        self.assertIn("badge: rank not synced (map missing)", stdout)
        self.assertIn("rankReason: rank not synced", stdout)

    @mock.patch("urllib.request.urlopen")
    def test_task_not_found_in_ranks(self, mock_urlopen):
        """When the task is not in the ranks map, exit 1 with error."""
        mock_response = _make_response(200, {
            "ranks": {},
            "meta": {},
            "receivedAt": "2026-12-03T00:00:00Z",
            "count": 0,
            "synced": False,
            "reason": "missing"
        })
        mock_urlopen.return_value = mock_response

        stdout, stderr, exit_code = _run_cli("--rank", "nonexistent-task")

        self.assertEqual(exit_code, 1)
        self.assertIn("error: task nonexistent-task not found in rank map", stderr)

    @mock.patch("urllib.request.urlopen")
    def test_http_error(self, mock_urlopen):
        """When the HTTP request fails, exit 1 with error."""
        mock_urlopen.side_effect = mock.Mock(side_effect=Exception("connection refused"))

        stdout, stderr, exit_code = _run_cli("--rank", "task-123")

        self.assertEqual(exit_code, 1)
        self.assertIn("error: feature-rank: connection refused", stderr)

    def test_no_rank_flag_prints_help(self):
        """When --rank is not given, print help and exit 0."""
        stdout, stderr, exit_code = _run_cli()

        self.assertEqual(exit_code, 0)
        self.assertIn("--rank", stdout)


class TooltipTest(unittest.TestCase):
    """Test the --tooltip flag with --rank."""

    @mock.patch("urllib.request.urlopen")
    def test_tooltip_flag_prints_tooltip(self, mock_urlopen):
        """When --tooltip is given with --rank, also print the tooltip."""
        mock_response = _make_response(200, {
            "ranks": {
                "task-123": {
                    "rank": 3,
                    "synced": True,
                    "reason": None,
                    "featureSlug": "feature-a",
                    "featureRank": 3,
                    "rankReason": "rank 3 (feature-a)"
                }
            },
            "meta": {},
            "receivedAt": "2026-12-03T00:00:00Z",
            "count": 1,
            "synced": True,
            "reason": None
        })
        mock_urlopen.return_value = mock_response

        stdout, stderr, exit_code = _run_cli("--rank", "task-123", "--tooltip")

        self.assertEqual(exit_code, 0)
        self.assertIn("tooltip: rank: 3; synced: yes; feature: feature-a; feature rank: 3; rank reason: rank 3 (feature-a)", stdout)


if __name__ == "__main__":
    unittest.main()
