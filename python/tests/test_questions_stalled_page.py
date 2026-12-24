import json
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
JS_FILE = REPO / 'src' / 'question.js'

# The record, root and answer flag arrive as argv, never interpolated into the script.
NODE_SCRIPT = (
    "const [js, root, record, has] = process.argv.slice(1);"
    "const { outcomeFor } = require(js);"
    "process.stdout.write(outcomeFor(JSON.parse(record), root, has === 'true'));"
)

MERGED_AT = '2026-12-20T10:00:00.000Z'


@unittest.skipUnless(shutil.which('node'), 'node is not on PATH')
class QuestionsStalledOutcomeTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name) / 'queue'
        self.root.mkdir()

    def tearDown(self):
        self.tmp.cleanup()

    def write(self, rel, content):
        path = self.root / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        text = content if isinstance(content, str) else json.dumps(content)
        path.write_text(text, encoding='utf8')

    def outcome(self, task_id, has_answer=False):
        result = subprocess.run(
            ['node', '-e', NODE_SCRIPT, str(JS_FILE), str(self.root), json.dumps({'id': task_id}), 'true' if has_answer else 'false'],
            capture_output=True,
            text=True,
            check=True,
        )
        return result.stdout

    def test_done_record_with_merged_at_is_merged(self):
        self.write('done/task-merged-1.json', {'id': 'task-merged-1', 'status': 'done', 'mergedAt': MERGED_AT})
        self.assertEqual(self.outcome('task-merged-1'), 'merged')

    def test_task_in_drafting_lane_is_moved(self):
        self.write('drafting/lane-a/task-moved-1.json', {'id': 'task-moved-1', 'status': 'drafting'})
        self.assertEqual(self.outcome('task-moved-1'), 'moved')

    def test_same_named_decoys_in_worklogs_and_node_packages_are_never_read(self):
        self.write('worklogs/task-decoy-1.json', {'id': 'task-decoy-1', 'status': 'done', 'mergedAt': MERGED_AT})
        self.write('node-packages/task-decoy-1.json', '{not json')
        self.write('drafting/lane-b/task-decoy-1.json', {'id': 'task-decoy-1', 'status': 'drafting'})
        self.assertEqual(self.outcome('task-decoy-1'), 'moved')

    def test_only_decoys_present_gives_no_outcome(self):
        self.write('worklogs/task-decoy-2.json', {'id': 'task-decoy-2', 'status': 'done', 'mergedAt': MERGED_AT})
        self.write('node-packages/task-decoy-2.json', {'id': 'task-decoy-2', 'status': 'done', 'mergedAt': MERGED_AT})
        self.assertEqual(self.outcome('task-decoy-2'), 'no outcome yet')


if __name__ == '__main__':
    unittest.main()
