'''FF-1/1c: the pipeline-intent writer (python/dashboard/pipeline_intent.py) and the forge-mode hooks (forge_mode.run_then_record).

Run: python3 -B -m unittest python.dashboard.test_pipeline_intent -v (from the repo root)
Nothing real runs: HOME and the state dir are temp dirs, and forge_mode.run_script is mocked.
'''
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent))

import forge_mode  # noqa: E402
import pipeline_intent  # noqa: E402

FIELDS = {'state', 'path', 'includeApply', 'skipPush', 'at'}


class Writer(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = Path(tmp.name)
        self.path = self.dir / 'state' / 'pipeline-intent.json'

    def read(self):
        return json.loads(self.path.read_text(encoding='utf-8'))

    def test_start_writes_running_with_the_fields(self):
        self.assertTrue(pipeline_intent.write_intent('running', '/repos/x', True, False, path=self.path))
        d = self.read()
        self.assertEqual(set(d), FIELDS)
        self.assertEqual((d['state'], d['path'], d['includeApply'], d['skipPush']), ('running', '/repos/x', True, False))
        self.assertTrue(d['at'])

    def test_stop_overwrites_with_stopped(self):
        pipeline_intent.write_intent('running', '/repos/x', True, False, path=self.path)
        self.assertTrue(pipeline_intent.write_intent('stopped', '/repos/x', True, False, path=self.path))
        self.assertEqual(self.read()['state'], 'stopped')

    def test_pause_then_resume_keep_the_fields(self):
        pipeline_intent.write_intent('running', '/r', False, True, path=self.path)
        self.assertTrue(pipeline_intent.transition('running', 'paused', '/r', False, True, path=self.path))
        self.assertEqual(self.read()['state'], 'paused')
        self.assertTrue(pipeline_intent.transition('paused', 'running', '/r', False, True, path=self.path))
        d = self.read()
        self.assertEqual((d['state'], d['path'], d['includeApply'], d['skipPush']), ('running', '/r', False, True))

    def test_a_stopped_pipeline_is_not_flipped_by_pause_or_resume(self):
        pipeline_intent.write_intent('stopped', '/r', False, True, path=self.path)
        self.assertFalse(pipeline_intent.transition('paused', 'running', '/r', False, True, path=self.path))
        self.assertFalse(pipeline_intent.transition('running', 'paused', '/r', False, True, path=self.path))
        self.assertEqual(self.read()['state'], 'stopped')

    def test_no_temp_file_is_left_behind(self):
        pipeline_intent.write_intent('running', '/r', False, True, path=self.path)
        self.assertEqual([p.name for p in self.path.parent.iterdir()], ['pipeline-intent.json'])

    def test_unwritable_directory_logs_one_line_and_returns_false(self):
        blocker = self.dir / 'blocker'
        blocker.write_text('a file where a directory should be')
        with self.assertLogs('pipeline_intent', level='WARNING') as logs:
            self.assertFalse(pipeline_intent.write_intent('running', '/r', False, True, path=blocker / 'pipeline-intent.json'))
        self.assertEqual(len(logs.output), 1)

    def test_intent_path_is_under_home(self):
        with mock.patch.dict(os.environ, {'HOME': str(self.dir)}):
            self.assertEqual(pipeline_intent.intent_path(), self.dir / '.local/state/agent-manager/pipeline-intent.json')


class ForgeHooks(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = Path(tmp.name)
        self.path = self.dir / '.local/state/agent-manager/pipeline-intent.json'
        env = {'HOME': str(self.dir), 'AGENT_MANAGER_REPO_ROOT': '/r', 'AGENT_MANAGER_INCLUDE_APPLY': 'true', 'AGENT_MANAGER_APPLY_SKIP_PUSH': 'false'}
        patcher = mock.patch.dict(os.environ, env)
        patcher.start()
        self.addCleanup(patcher.stop)
        pipeline_intent.write_from_env('running')

    def state(self):
        return json.loads(self.path.read_text(encoding='utf-8'))

    def test_forge_pause_writes_paused_and_resume_writes_running(self):
        with mock.patch.object(forge_mode, 'run_script', return_value=(0, '')):
            forge_mode.run_then_record(['on', '--vm', 'keep'])
            self.assertEqual(self.state()['state'], 'paused')
            forge_mode.run_then_record(['off'])
        d = self.state()
        self.assertEqual((d['state'], d['path'], d['includeApply'], d['skipPush']), ('running', '/r', True, False))

    def test_a_failed_forge_run_records_nothing(self):
        with mock.patch.object(forge_mode, 'run_script', return_value=(1, 'refused')):
            forge_mode.run_then_record(['on', '--vm', 'keep'])
        self.assertEqual(self.state()['state'], 'running')

    def test_forge_pause_does_not_touch_a_stopped_pipeline(self):
        pipeline_intent.write_from_env('stopped')
        with mock.patch.object(forge_mode, 'run_script', return_value=(0, '')):
            forge_mode.run_then_record(['on', '--vm', 'keep'])
        self.assertEqual(self.state()['state'], 'stopped')

    def test_stop_writer_does_not_raise_when_the_directory_is_unwritable(self):
        blocker = self.dir / 'blocker'
        blocker.write_text('x')
        with mock.patch.dict(os.environ, {'HOME': str(blocker)}):
            self.assertFalse(pipeline_intent.write_from_env('stopped'))


if __name__ == '__main__':
    unittest.main()
