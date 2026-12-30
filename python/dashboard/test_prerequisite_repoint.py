import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import prerequisite_repoint as pr  # noqa: E402

OLD_LINE = "Prerequisite: src/a.js exports run"


def write_record(root, state, task_id, prereq_line):
    folder = root / "queue" / state
    folder.mkdir(parents=True, exist_ok=True)
    path = folder / f"{task_id}.json"
    record = {
        "id": task_id,
        "promptContext": {"rawText": f"Do the thing.\nFiles: src/x.js\n\nPrerequisites:\n{prereq_line}"},
        "history": [],
    }
    path.write_text(json.dumps(record), encoding="utf-8")
    return path


class MovedFilesTest(unittest.TestCase):
    def test_maps_removed_path_to_added_path(self):
        self.assertEqual(
            pr.moved_files("Files: src/a.js, src/b.js", "Files: src/x/a.js, src/b.js"),
            {"src/a.js": "src/x/a.js"},
        )

    def test_unchanged_files_map_to_nothing(self):
        self.assertEqual(pr.moved_files("Files: src/a.js", "Files: src/a.js"), {})


class RepointDependentsTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        self.moved = {"src/a.js": "src/x/a.js"}

    def tearDown(self):
        self._tmp.cleanup()

    def test_unstarted_dependent_is_rewritten_with_history_keeping_old_line(self):
        path = write_record(self.root, "pending", "t-a", OLD_LINE)
        result = pr.repoint_dependents(self.root, "amended-1", self.moved)
        self.assertEqual(result["rewritten"], ["t-a"])
        record = json.loads(path.read_text(encoding="utf-8"))
        self.assertIn("Prerequisite: src/x/a.js exports run", record["promptContext"]["rawText"])
        event = record["history"][-1]
        self.assertEqual(event["stage"], "prerequisite-repointed")
        self.assertEqual(event["oldPrerequisiteLine"], OLD_LINE)
        self.assertEqual(event["amendedTaskId"], "amended-1")

    def test_claimed_and_finished_records_are_left_unchanged(self):
        path = self.root / "queue" / "pending" / "t-b.json"
        write_record(self.root, "pending", "t-b", OLD_LINE)
        record = json.loads(path.read_text(encoding="utf-8"))
        record["claimedBy"] = "lane-1"
        path.write_text(json.dumps(record), encoding="utf-8")
        before = path.read_text(encoding="utf-8")
        result = pr.repoint_dependents(self.root, "amended-1", self.moved)
        self.assertEqual(result["skipped"], ["t-b"])
        self.assertEqual(path.read_text(encoding="utf-8"), before)

    def test_unmatched_format_gets_unmatched_event_and_keeps_line(self):
        path = write_record(self.root, "adhoc", "t-c", "Prerequisite: src/a.js")
        result = pr.repoint_dependents(self.root, "amended-1", self.moved)
        self.assertEqual(result["unmatched"], ["t-c"])
        record = json.loads(path.read_text(encoding="utf-8"))
        self.assertIn("Prerequisite: src/a.js\n", record["promptContext"]["rawText"] + "\n")
        self.assertEqual(record["history"][-1]["stage"], "prerequisite-unmatched")

    def test_exception_on_one_dependent_goes_to_failed_and_others_still_run(self):
        folder = self.root / "queue" / "pending"
        folder.mkdir(parents=True, exist_ok=True)
        (folder / "t-d.json").write_text("{not json", encoding="utf-8")
        write_record(self.root, "pending", "t-e", OLD_LINE)
        result = pr.repoint_dependents(self.root, "amended-1", self.moved)
        self.assertEqual(result["failed"], ["t-d"])
        self.assertEqual(result["rewritten"], ["t-e"])


if __name__ == "__main__":
    unittest.main()
