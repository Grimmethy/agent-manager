"""The Workers tab's card order: every name in the WORKERS tuple (routes/pipeline_ops_workers.py) is listed in poWorkerOrder (static/js/pipeline-ops-workers-panel.js),
shepherd comes before yield, and shepherd has its own label entry (so its card does not show the raw name).

Run: python3 -m unittest python.dashboard.test_pipeline_ops_workers_order -v   (from the repo root)
"""
import os
import re
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
ROUTE = os.path.join(HERE, "routes", "pipeline_ops_workers.py")
PANEL = os.path.join(HERE, "static", "js", "pipeline-ops-workers-panel.js")


def _read(path):
    with open(path, encoding="utf-8") as f:
        return f.read()


def _workers():
    m = re.search(r"^WORKERS = \((.*?)\)", _read(ROUTE), re.M | re.S)
    return re.findall(r'"([^"]+)"', m.group(1))


def _order():
    m = re.search(r"const poWorkerOrder = \[(.*?)\];", _read(PANEL), re.S)
    return re.findall(r"'([^']+)'", m.group(1))


class PoWorkerOrderTest(unittest.TestCase):
    def test_every_worker_is_listed_in_panel_order(self):
        missing = [n for n in _workers() if n not in _order()]
        self.assertEqual(missing, [])

    def test_shepherd_comes_before_yield(self):
        order = _order()
        self.assertLess(order.index("shepherd"), order.index("yield"))

    def test_shepherd_has_a_label(self):
        self.assertRegex(_read(PANEL), r"  shepherd: \{ label: '[^']+'")


if __name__ == "__main__":
    unittest.main()
