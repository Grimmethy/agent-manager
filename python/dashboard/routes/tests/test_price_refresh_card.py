"""Unit tests for python/dashboard/routes/price_refresh_card.py."""
from __future__ import annotations

import json
import os
import shutil
import tempfile
import unittest
from pathlib import Path

# Avoid importing from app.py / flask at test time -- the builder is pure.
from python.dashboard.routes.price_refresh_card import (
    PRICE_REFRESH_DATA_DIR,
    _find_latest_run_file,
    _read_run_results,
    _summarise_results,
    build_refresh_card,
)


SAMPLE_RESULTS = [
    {"url": "https://example.com/1", "outcome": "ok", "price": 10},
    {"url": "https://example.com/2", "outcome": "ok", "price": 20},
    {"url": "https://example.com/3", "outcome": "ok"},  # ok but no price
    {"url": "https://example.com/4", "outcome": "page_failed"},
    {"url": "https://example.com/5", "outcome": "challenge_stop"},
    {"url": "https://example.com/6", "outcome": "not_connected"},
    {"url": "https://example.com/7", "outcome": "cap_reached"},
]


class TestSummariseResults(unittest.TestCase):
    def test_counts_everything_correctly(self):
        summary = _summarise_results(SAMPLE_RESULTS)
        self.assertEqual(summary["pagesRead"], 3)
        self.assertEqual(summary["itemsChanged"], 2)
        self.assertEqual(summary["deadLinks"], 1)

    def test_empty_list(self):
        self.assertEqual(_summarise_results([]), {"pagesRead": 0, "itemsChanged": 0, "deadLinks": 0})

    def test_ignores_non_dict_items(self):
        self.assertEqual(
            _summarise_results(["not a dict", None, 42]),
            {"pagesRead": 0, "itemsChanged": 0, "deadLinks": 0},
        )


class TestReadRunResults(unittest.TestCase):
    def test_reads_valid_file(self):
        with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as fh:
            json.dump({"results": SAMPLE_RESULTS}, fh)
            fh.flush()
            path = Path(fh.name)
        try:
            self.assertEqual(_read_run_results(path), SAMPLE_RESULTS)
        finally:
            path.unlink()

    def test_malformed_json_returns_empty(self):
        with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as fh:
            fh.write("{not json")
            fh.flush()
            path = Path(fh.name)
        try:
            self.assertEqual(_read_run_results(path), [])
        finally:
            path.unlink()

    def test_missing_key_returns_empty(self):
        with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as fh:
            json.dump({"somethingElse": []}, fh)
            fh.flush()
            path = Path(fh.name)
        try:
            self.assertEqual(_read_run_results(path), [])
        finally:
            path.unlink()


class TestFindLatestRunFile(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        # Temporarily point PRICE_REFRESH_DATA_DIR at the temp dir.
        self._orig = PRICE_REFRESH_DATA_DIR
        # _find_latest_run_file reads the module-level constant; patch via
        # the module's globals so the test is self-contained.
        import python.dashboard.routes.price_refresh_card as mod
        mod.PRICE_REFRESH_DATA_DIR = Path(self.tmp)

    def tearDown(self):
        import python.dashboard.routes.price_refresh_card as mod
        mod.PRICE_REFRESH_DATA_DIR = self._orig
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_empty_dir_returns_none(self):
        self.assertIsNone(_find_latest_run_file())

    def test_returns_newest_json(self):
        old = Path(self.tmp) / "old.json"
        new = Path(self.tmp) / "new.json"
        old.write_text("{}", encoding="utf-8")
        # Touch old first, then new, so mtime ordering is clear.
        import time
        time.sleep(0.05)
        new.write_text("{}", encoding="utf-8")
        self.assertEqual(_find_latest_run_file(), new)


class TestBuildRefreshCard(unittest.TestCase):
    def test_no_last_run(self):
        payload = build_refresh_card(None, None)
        self.assertEqual(payload["lastRun"], None)
        self.assertEqual(payload["pagesRead"], 0)
        self.assertEqual(payload["itemsChanged"], 0)
        self.assertEqual(payload["deadLinks"], 0)
        self.assertEqual(payload["linkStatus"], "open item")
        self.assertNotIn("link", payload)

    def test_with_last_run_and_diff_route(self):
        with tempfile.TemporaryDirectory() as tmp:
            run_file = Path(tmp) / "run-1.json"
            run_file.write_text(json.dumps({"results": SAMPLE_RESULTS}), encoding="utf-8")
            last_run = {"runId": "run-1", "resultsFile": str(run_file)}
            payload = build_refresh_card(last_run, "/trade/diff/run-1")
            self.assertEqual(payload["lastRun"]["runId"], "run-1")
            self.assertEqual(payload["pagesRead"], 3)
            self.assertEqual(payload["itemsChanged"], 2)
            self.assertEqual(payload["deadLinks"], 1)
            self.assertEqual(payload["link"], "/trade/diff/run-1")
            self.assertEqual(payload["linkStatus"], "available")

    def test_with_last_run_no_diff_route_omits_link(self):
        with tempfile.TemporaryDirectory() as tmp:
            run_file = Path(tmp) / "run-2.json"
            run_file.write_text(json.dumps({"results": SAMPLE_RESULTS}), encoding="utf-8")
            last_run = {"runId": "run-2", "resultsFile": str(run_file)}
            payload = build_refresh_card(last_run, None)
            self.assertNotIn("link", payload)
            self.assertEqual(payload["linkStatus"], "open item")

    def test_missing_results_file_falls_back_to_latest(self):
        """When last_run.resultsFile points at a file that no longer exists,
        the builder falls back to the newest JSON on disk so the card still
        shows something rather than zeros."""
        with tempfile.TemporaryDirectory() as tmp:
            fallback = Path(tmp) / "latest.json"
            fallback.write_text(json.dumps({"results": SAMPLE_RESULTS}), encoding="utf-8")
            last_run = {"runId": "run-x", "resultsFile": "/nonexistent/run-x.json"}
            # Patch the module-level DATA_DIR so the fallback lookup lands here.
            import python.dashboard.routes.price_refresh_card as mod
            mod.PRICE_REFRESH_DATA_DIR = Path(tmp)
            try:
                payload = build_refresh_card(last_run, None)
            finally:
                mod.PRICE_REFRESH_DATA_DIR = PRICE_REFRESH_DATA_DIR
            self.assertEqual(payload["pagesRead"], 3)
            self.assertEqual(payload["linkStatus"], "open item")


if __name__ == "__main__":  # pragma: no cover - invoked by `python -m unittest`
    unittest.main()
