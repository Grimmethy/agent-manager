"""Tests for python/dashboard/cloud_cost.py and routes/cloud_cost.py (feature cloud-agent-pool FF-5/5a). Fake meters, a fake rate ring and temp price files; nothing touches a gateway.

Run: .venv/bin/python -m unittest python.dashboard.test_cloud_cost -v
"""
import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))

import cloud_cost  # noqa: E402

PRICES = {"claude-haiku-5-5": {"inPerMTok": 0.10, "outPerMTok": 0.50}}


def meter(model="claude-haiku-5-5", today=(0, 0), month=(0, 0), calls=1):
    return {"model": model, "today": {"calls": calls, "inputTokens": today[0], "outputTokens": today[1]},
            "monthToDate": {"calls": calls, "inputTokens": month[0], "outputTokens": month[1]}}


class Ring:
    def __init__(self, tph):
        self.tph = tph

    def rates(self, now=None):
        return {"callsPerHour": None, "tokensPerHour": self.tph, "windowS": None}


class ArithmeticTest(unittest.TestCase):
    def test_plain_tokens_times_price(self):
        # 2M in x $0.10 + 1M out x $0.50 = 0.20 + 0.50
        self.assertEqual(cloud_cost.tokens_cost(2_000_000, 1_000_000, PRICES["claude-haiku-5-5"]), 0.70)

    def test_blocks_sum_over_gateways(self):
        meters = [meter(today=(1_000_000, 0), month=(10_000_000, 2_000_000)), meter(today=(0, 1_000_000), month=(0, 2_000_000))]
        today = cloud_cost.block_cost(meters, "today", PRICES)
        self.assertEqual((today["usd"], today["inputTokens"], today["outputTokens"]), (0.60, 1_000_000, 1_000_000))
        self.assertEqual(cloud_cost.block_cost(meters, "monthToDate", PRICES)["usd"], 3.00)

    def test_per_hour_splits_the_rate_by_todays_share(self):
        # today 3:1 input:output; 4M tokens/hour -> 3M in ($0.30) + 1M out ($0.50)
        meters = [meter(today=(3_000_000, 1_000_000))]
        self.assertEqual(cloud_cost.per_hour(4_000_000, meters, PRICES), 0.80)

    def test_per_hour_is_null_when_two_models_share_the_rate(self):
        prices = dict(PRICES, **{"claude-sonnet-5-5": {"inPerMTok": 1.0, "outPerMTok": 5.0}})
        meters = [meter(today=(1_000_000, 0)), meter(model="claude-sonnet-5-5", today=(1_000_000, 0))]
        self.assertIsNone(cloud_cost.per_hour(1_000_000, meters, prices))

    def test_per_hour_is_null_without_a_rate_or_tokens(self):
        self.assertIsNone(cloud_cost.per_hour(None, [meter(today=(1, 1))], PRICES))
        self.assertIsNone(cloud_cost.per_hour(1000, [meter(today=(0, 0))], PRICES))


class MissingModelTest(unittest.TestCase):
    def test_model_without_a_price_gives_null_cost_and_names_it(self):
        meters = [meter(model="claude-unknown", today=(5, 5), month=(5, 5))]
        out = cloud_cost.estimate(meters, 1000, PRICES)
        self.assertIsNone(out["today"]["usd"])
        self.assertIsNone(out["monthToDate"]["usd"])
        self.assertIsNone(out["perHour"])
        self.assertEqual(out["today"]["unpricedModels"], ["claude-unknown"])

    def test_one_unpriced_gateway_makes_the_total_null(self):
        meters = [meter(today=(1_000_000, 0)), meter(model="claude-unknown", today=(1, 1))]
        self.assertIsNone(cloud_cost.block_cost(meters, "today", PRICES)["usd"])


class PriceFileTest(unittest.TestCase):
    def write(self, text):
        d = tempfile.mkdtemp()
        p = Path(d) / "cloud-prices.json"
        p.write_text(text)
        return p

    def test_good_file(self):
        prices, error = cloud_cost.load_prices(self.write(json.dumps({"models": PRICES})))
        self.assertIsNone(error)
        self.assertEqual(prices["claude-haiku-5-5"]["outPerMTok"], 0.50)

    def test_malformed_file_gives_null_costs_and_a_reason_never_an_exception(self):
        for text in ("{not json", "[]", json.dumps({"models": []})):
            prices, error = cloud_cost.load_prices(self.write(text))
            self.assertEqual(prices, {})
            self.assertTrue(error)
            out = cloud_cost.estimate([meter(today=(1, 1), month=(1, 1))], 100, prices, error)
            self.assertIsNone(out["today"]["usd"])
            self.assertEqual(out["pricesError"], error)

    def test_missing_file(self):
        prices, error = cloud_cost.load_prices(Path(tempfile.mkdtemp()) / "nope.json")
        self.assertEqual(prices, {})
        self.assertIn("missing", error)

    def test_entry_without_prices_is_dropped(self):
        prices, error = cloud_cost.load_prices(self.write(json.dumps({"models": {"m": {"inPerMTok": "x", "outPerMTok": 1}}})))
        self.assertEqual(prices, {})
        self.assertIsNone(error)

    def test_shipped_price_file_loads(self):
        prices, error = cloud_cost.load_prices()
        self.assertIsNone(error)
        self.assertIn("claude-haiku-5-5", prices)


class NoteTest(unittest.TestCase):
    def test_estimate_flag_and_note_are_present(self):
        out = cloud_cost.estimate([], None, PRICES)
        self.assertIs(out["estimate"], True)
        self.assertEqual(out["note"], "API-equivalent estimate, not billed; plain input/output tokens x price, no cache discount or long-prompt multiplier")
        self.assertEqual(out["prices"], PRICES)


class RouteTest(unittest.TestCase):
    def test_build_payload_reads_meters_through_the_shared_reader(self):
        from routes import cloud_cost as route
        lanes = [{"id": "worker-cloud2", "cloud": True, "env": {"OLLAMA_URL": "http://127.0.0.1:7480/"}},
                 {"id": "worker-cloud3", "cloud": True, "env": {"OLLAMA_URL": "http://127.0.0.1:7481/"}}]
        fake = {"http://127.0.0.1:7480/meter": meter(today=(1_000_000, 0), month=(1_000_000, 0), calls=3)}

        def fetch(url, timeout):
            if url not in fake:
                raise OSError("down")
            return fake[url]

        d = tempfile.mkdtemp()
        p = Path(d) / "cloud-prices.json"
        p.write_text(json.dumps({"models": PRICES}))
        out = route.build_payload(lanes, fetch, Ring(1_000_000), 0, prices_path=p)
        self.assertEqual(out["today"]["usd"], 0.10)
        self.assertEqual(out["perHour"], 0.10)
        self.assertEqual(out["unavailable"], ["worker-cloud3"])
        self.assertTrue(out["estimate"])


if __name__ == "__main__":
    unittest.main()
