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


def _order(text=None):
    if text is None:
        text = _read(PANEL)
    m = re.search(r"const poWorkerOrder = \[(.*?)\];", text, re.S)
    return re.findall(r"'([^']+)'", m.group(1))


def _has_label(text):
    return re.search(r"  shepherd: \{ label: '[^']+'", text) is not None


def _problems(text):
    """The order and label checks applied to panel text. An empty list means the text passes."""
    problems = []
    order = _order(text)
    for name in ("shepherd", "yield"):
        if name not in order:
            problems.append(name + " is not in poWorkerOrder")
    if order.count("shepherd") > 1:
        problems.append("shepherd is listed more than once in poWorkerOrder")
    if order.count("shepherd") == 1 and order.count("yield") == 1 and order.index("shepherd") > order.index("yield"):
        problems.append("shepherd comes after yield in poWorkerOrder")
    if not _has_label(text):
        problems.append("shepherd has no label entry in poWorkerInfo")
    return problems


def _mutant(old, new, text=None):
    """One edit of the panel text. `old` must occur exactly once, so the edit is the one the test means."""
    if text is None:
        text = _read(PANEL)
    count = text.count(old)
    if count != 1:
        raise AssertionError("edit target matches %d times, need exactly 1: %r" % (count, old))
    return text.replace(old, new, 1)


MUTANTS = (
    ("remove shepherd from the order", "'shepherd', ", ""),
    ("swap shepherd and yield", "'shepherd', 'yield'", "'yield', 'shepherd'"),
    ("break the shepherd label key", "  shepherd: { label: ", "  shepherdx: { label: "),
    ("list shepherd twice", "'shepherd', 'yield'", "'shepherd', 'shepherd', 'yield'"),
)


class PoWorkerOrderTest(unittest.TestCase):
    def test_every_worker_is_listed_in_panel_order(self):
        missing = [n for n in _workers() if n not in _order()]
        self.assertEqual(missing, [])

    def test_shepherd_comes_before_yield(self):
        order = _order()
        self.assertIn("shepherd", order)
        self.assertIn("yield", order)
        self.assertLess(order.index("shepherd"), order.index("yield"))

    def test_shepherd_has_a_label(self):
        self.assertRegex(_read(PANEL), r"  shepherd: \{ label: '[^']+'")

    def test_unmutated_panel_passes_the_order_checks(self):
        self.assertEqual(_problems(_read(PANEL)), [])

    def test_each_mutant_is_caught(self):
        for name, old, new in MUTANTS:
            with self.subTest(edit=name):
                copy = _mutant(old, new)
                self.assertNotEqual(copy, _read(PANEL))
                self.assertTrue(_problems(copy), "no check rejected: " + name)

    def test_edit_helper_refuses_zero_and_two_matches(self):
        with self.assertRaises(AssertionError):
            _mutant("x", "y", text="abc")
        with self.assertRaises(AssertionError):
            _mutant("x", "y", text="x x")


if __name__ == "__main__":
    unittest.main()
