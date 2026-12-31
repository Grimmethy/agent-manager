import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import branch_replaced as br  # noqa: E402


def write(qdir, state, tid, **fields):
    d = qdir / state
    d.mkdir(parents=True, exist_ok=True)
    rec = {"id": tid, "title": fields.pop("title", tid)}
    rec.update(fields)
    (d / f"{tid}.json").write_text(json.dumps(rec), encoding="utf-8")


def hold(tid):
    return {"branch": f"agent/{tid}", "taskId": tid, "verdict": {"verdict": "hold", "reasons": []}}


MERGED = "2026-12-30T00:00:00Z"


class TestBranchReplaced(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.qdir = Path(self.tmp.name) / "queue"
        self.qdir.mkdir()

    def run_mark(self, rows):
        br.mark_replaced_holds(self.qdir, rows)
        return rows

    def test_merged_replacement_by_links_is_marked(self):
        write(self.qdir, "done", "old", links=[{"kind": "replaced-by", "taskId": "new"}])
        write(self.qdir, "done", "new", mergedAt=MERGED, links=[{"kind": "replaces", "taskId": "old"}])
        rows = self.run_mark([hold("old")])
        self.assertEqual(rows[0]["replacedBy"], ["new"])

    def test_merged_replacement_by_replaces_field_is_marked(self):
        write(self.qdir, "done", "old", links=[{"kind": "replaced-by", "taskId": "new"}])
        write(self.qdir, "done", "new", mergedAt=MERGED, replaces=["old"])
        rows = self.run_mark([hold("old")])
        self.assertEqual(rows[0]["replacedBy"], ["new"])

    def test_unmerged_replacement_is_not_marked(self):
        write(self.qdir, "done", "old", links=[{"kind": "replaced-by", "taskId": "new"}])
        write(self.qdir, "pending", "new", replaces=["old"])
        rows = self.run_mark([hold("old")])
        self.assertNotIn("replacedBy", rows[0])

    def test_one_of_two_replacements_unmerged_is_not_marked(self):
        write(self.qdir, "done", "old", links=[{"kind": "replaced-by", "taskId": "n1"}, {"kind": "replaced-by", "taskId": "n2"}])
        write(self.qdir, "done", "n1", mergedAt=MERGED, replaces=["old"])
        write(self.qdir, "pending", "n2", replaces=["old"])
        rows = self.run_mark([hold("old")])
        self.assertNotIn("replacedBy", rows[0])

    def test_chain_ending_merged_is_marked_with_the_end(self):
        write(self.qdir, "done", "old", links=[{"kind": "replaced-by", "taskId": "mid"}])
        write(self.qdir, "done", "mid", replaces=["old"], links=[{"kind": "replaced-by", "taskId": "end"}])
        write(self.qdir, "done", "end", mergedAt=MERGED, replaces=["mid"])
        rows = self.run_mark([hold("old")])
        self.assertEqual(rows[0]["replacedBy"], ["end"])

    def test_chain_whose_end_is_not_merged_is_not_marked(self):
        write(self.qdir, "done", "old", links=[{"kind": "replaced-by", "taskId": "mid"}])
        write(self.qdir, "done", "mid", replaces=["old"], links=[{"kind": "replaced-by", "taskId": "end"}])
        write(self.qdir, "review", "end", replaces=["mid"])
        rows = self.run_mark([hold("old")])
        self.assertNotIn("replacedBy", rows[0])

    def test_cycle_is_not_marked(self):
        write(self.qdir, "done", "old", links=[{"kind": "replaced-by", "taskId": "a"}])
        write(self.qdir, "done", "a", mergedAt=MERGED, replaces=["old"], links=[{"kind": "replaced-by", "taskId": "old"}])
        rows = self.run_mark([hold("old")])
        self.assertNotIn("replacedBy", rows[0])

    def test_unreadable_record_leaves_row_unchanged(self):
        write(self.qdir, "done", "old", links=[{"kind": "replaced-by", "taskId": "new"}])
        (self.qdir / "done" / "new.json").write_text("{not json", encoding="utf-8")
        rows = self.run_mark([hold("old")])
        self.assertNotIn("replacedBy", rows[0])

    def test_matching_title_alone_is_not_marked(self):
        write(self.qdir, "done", "old", title="Same title")
        write(self.qdir, "done", "new", title="Same title", mergedAt=MERGED)
        rows = self.run_mark([hold("old")])
        self.assertNotIn("replacedBy", rows[0])

    def test_only_hold_rows_are_marked(self):
        write(self.qdir, "done", "old", links=[{"kind": "replaced-by", "taskId": "new"}])
        write(self.qdir, "done", "new", mergedAt=MERGED, replaces=["old"])
        merge_row = {"branch": "agent/old", "taskId": "old", "verdict": {"verdict": "merge"}}
        rows = self.run_mark([merge_row])
        self.assertNotIn("replacedBy", rows[0])

    def test_no_row_removed_and_no_file_changes(self):
        write(self.qdir, "done", "old", links=[{"kind": "replaced-by", "taskId": "new"}])
        write(self.qdir, "done", "new", mergedAt=MERGED, replaces=["old"])
        write(self.qdir, "pending", "other")
        verdicts = self.qdir / "branch-verdicts.json"
        verdicts.write_text("{}", encoding="utf-8")
        files = sorted(self.qdir.rglob("*.json"))
        before = {p: p.read_bytes() for p in files}
        rows = [hold("old"), hold("other"), {"branch": "agent/plain", "taskId": "plain", "verdict": None}]
        self.run_mark(rows)
        self.assertEqual(len(rows), 3)
        self.assertEqual({p: p.read_bytes() for p in files}, before)

    def test_lookup_reads_only_the_records_it_follows(self):
        for i in range(200):
            write(self.qdir, "done", f"unrelated-{i}", mergedAt=MERGED)
        write(self.qdir, "done", "old", links=[{"kind": "replaced-by", "taskId": "new"}])
        write(self.qdir, "done", "new", mergedAt=MERGED, replaces=["old"])
        with mock.patch.object(br, "_read_record", wraps=br._read_record) as reads:
            rows = self.run_mark([hold("old")])
        self.assertEqual(rows[0]["replacedBy"], ["new"])
        self.assertEqual(reads.call_count, 2)

    def test_app_calls_the_marker_after_the_verdicts(self):
        src = (Path(__file__).parent / "app.py").read_text(encoding="utf-8")
        enrich = src.index("branch_verdicts.enrich_branches_with_verdicts(qdir, repo_root, branches, _run_git", src.index("def _build_unmerged_branch_list"))
        self.assertGreater(src.index("branch_replaced.mark_replaced_holds(qdir, branches)"), enrich)


if __name__ == "__main__":
    unittest.main()
