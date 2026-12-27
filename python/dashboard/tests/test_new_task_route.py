'''Run: python3 -m unittest discover -s python/dashboard/tests -p test_new_task_route.py'''
import json
import subprocess
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent.parent))

from flask import Flask  # noqa: E402

from routes.new_task import new_task_bp  # noqa: E402

REPO_ROOT = Path(__file__).resolve().parents[3]
ROUTE_SOURCE = Path(__file__).resolve().parents[1] / 'routes' / 'new_task.py'


class NewTaskRoute(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        base = Path(self.tmp.name)
        self.active_repo = base / 'active-repo'
        self.other_repo = base / 'other-repo'
        self.active_pipe = base / 'active-pipeline'
        self.other_pipe = base / 'other-pipeline'
        for d in (self.active_repo, self.other_repo, self.active_pipe, self.other_pipe):
            d.mkdir()
        for pipe in (self.active_pipe, self.other_pipe):
            (pipe / 'task-domains.json').write_text(json.dumps({'adhoc': {}}), encoding='utf-8')
        self.registry = [
            self._entry(self.active_repo, self.active_pipe, 'active-repo'),
            self._entry(self.other_repo, self.other_pipe, 'other-repo'),
        ]
        self.calls = []
        fake_app = types.ModuleType('app')
        fake_app.PACKAGE_ROOT = REPO_ROOT
        fake_app.read_project_registry = lambda: self.registry
        fake_app.get_active_repo_root = lambda: str(self.active_repo)
        self._app_patch = mock.patch.dict(sys.modules, {'app': fake_app})
        self._app_patch.start()
        self._run_patch = mock.patch.object(subprocess, 'run', new=self._fake_run)
        self._run_patch.start()
        self.client = self._client_for(new_task_bp)

    def tearDown(self):
        self._run_patch.stop()
        self._app_patch.stop()
        self.tmp.cleanup()

    @staticmethod
    def _entry(repo, pipe, label):
        return {'repoRoot': str(repo), 'pipelineDir': str(pipe),
                'domainsPath': str(pipe / 'task-domains.json'), 'label': label}

    @staticmethod
    def _client_for(blueprint):
        app = Flask(__name__)
        app.register_blueprint(blueprint)
        return app.test_client()

    def _fake_run(self, argv, **kwargs):
        # Stand-in for subprocess.run: records the submit payload and writes nothing.
        self.calls.append(json.loads(argv[-1]))
        out = json.dumps({'id': 'adhoc-stub-1', 'filePath': '/stub/queue/adhoc/adhoc-stub-1.json'})
        return subprocess.CompletedProcess(argv, 0, stdout=out, stderr='')

    def _post(self, client, **fields):
        return client.post('/api/new-task', json=fields)

    # ---- shared behaviour checks: used by the real tests and by the mutant tests ----

    def check_valid_post_files_into_non_active_project(self, client):
        self.calls.clear()
        resp = self._post(client, title='  Fix the thing  ', text='  details here ', repo='other-repo',
                          premium=True, raisedFrom='brain-dump-7')
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(len(self.calls), 1)
        payload = self.calls[0]
        self.assertEqual(payload['pipelineDir'], str(self.other_pipe))
        self.assertEqual(payload['title'], 'Fix the thing')
        self.assertIs(payload['premium'], True)
        self.assertEqual(payload['raisedFrom'], 'brain-dump-7')
        self.assertEqual(payload['promptContext']['text'], 'details here')
        self.assertEqual(resp.get_json()['id'], 'adhoc-stub-1')

    def check_active_refused(self, client):
        self.calls.clear()
        resp = self._post(client, title='t', text='x', repo='active-repo')
        self.assertEqual(resp.status_code, 400)
        self.assertEqual(self.calls, [])
        ok = self._post(client, title='t', text='x', repo='other-repo')
        self.assertEqual(ok.status_code, 200)
        self.assertEqual([c['pipelineDir'] for c in self.calls], [str(self.other_pipe)])

    def check_ambiguous_label_lists_both_roots(self, client):
        self.registry = [
            self._entry(self.active_repo, self.active_pipe, 'shared-label'),
            self._entry(self.other_repo, self.other_pipe, 'shared-label'),
        ]
        self.calls.clear()
        resp = self._post(client, title='t', text='x', repo='shared-label')
        self.assertEqual(resp.status_code, 400)
        msg = (resp.get_json() or {}).get('message', '')
        self.assertIn(str(self.active_repo), msg)
        self.assertIn(str(self.other_repo), msg)
        self.assertEqual(self.calls, [])

    def check_repo_root_before_label(self, client):
        self.registry = [
            self._entry(self.active_repo, self.active_pipe, str(self.other_repo)),
            self._entry(self.other_repo, self.other_pipe, 'other-label'),
        ]
        self.calls.clear()
        resp = self._post(client, title='t', text='x', repo=str(self.other_repo))
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(len(self.calls), 1)
        self.assertEqual(self.calls[0]['pipelineDir'], str(self.other_pipe))

    def check_raised_from_only_when_non_empty(self, client):
        self.calls.clear()
        self.assertEqual(self._post(client, title='t', text='x', repo='other-repo').status_code, 200)
        self.assertEqual(self._post(client, title='t', text='x', repo='other-repo',
                                    raisedFrom='   ').status_code, 200)
        self.assertEqual(self._post(client, title='t', text='x', repo='other-repo',
                                    raisedFrom='brain-dump-7').status_code, 200)
        self.assertNotIn('raisedFrom', self.calls[0])
        self.assertNotIn('raisedFrom', self.calls[1])
        self.assertEqual(self.calls[2]['raisedFrom'], 'brain-dump-7')

    def check_replaces_validation(self, client):
        self.calls.clear()
        for bad in ('task-a', [1], ['task-a', None], {'id': 'x'}):
            resp = self._post(client, title='t', text='x', repo='other-repo', replaces=bad)
            self.assertEqual(resp.status_code, 400, bad)
        self.assertEqual(self.calls, [])
        resp = self._post(client, title='t', text='x', repo='other-repo', replaces=['task-a'])
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(self.calls[0]['replaces'], ['task-a'])

    def check_premium_only_when_exactly_true(self, client):
        self.calls.clear()
        cases = ((True, True), ('true', False), (1, False), (None, False))
        for value, _ in cases:
            resp = self._post(client, title='t', text='x', repo='other-repo', premium=value)
            self.assertEqual(resp.status_code, 200, value)
        self.assertEqual(len(self.calls), len(cases))
        for payload, (value, expected) in zip(self.calls, cases):
            self.assertIs(payload['premium'], expected, value)

    # ---- real behaviour tests against the unmodified route ----

    def test_valid_post_files_into_non_active_project(self):
        self.check_valid_post_files_into_non_active_project(self.client)

    def test_empty_title_is_400_and_creates_nothing(self):
        self.calls.clear()
        resp = self._post(self.client, title='   ', text='x', repo='other-repo')
        self.assertEqual(resp.status_code, 400)
        self.assertEqual(self.calls, [])

    def test_empty_text_is_400_and_creates_nothing(self):
        self.calls.clear()
        resp = self._post(self.client, title='t', text='', repo='other-repo')
        self.assertEqual(resp.status_code, 400)
        self.assertEqual(self.calls, [])

    def test_unknown_repo_is_400_and_creates_nothing(self):
        self.calls.clear()
        resp = self._post(self.client, title='t', text='x', repo='no-such-project')
        self.assertEqual(resp.status_code, 400)
        self.assertEqual(self.calls, [])

    def test_active_project_is_refused_and_untouched(self):
        self.check_active_refused(self.client)

    def test_title_is_echoed_escaped(self):
        self.calls.clear()
        resp = self._post(self.client, title='<script>alert(1)</script>', text='x', repo='other-repo')
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.get_json()['title'], '&lt;script&gt;alert(1)&lt;/script&gt;')
        self.assertNotIn('<script>', resp.get_data(as_text=True))

    def test_repo_root_match_works(self):
        '''A full repoRoot succeeds even when the label is ambiguous.'''
        self.registry = [
            self._entry(self.active_repo, self.active_pipe, 'other-repo'),
            self._entry(self.other_repo, self.other_pipe, 'other-repo'),
        ]
        self.calls.clear()
        resp = self._post(self.client, title='t', text='x', repo=str(self.other_repo))
        self.assertEqual(resp.status_code, 200)
        self.assertEqual([c['pipelineDir'] for c in self.calls], [str(self.other_pipe)])

    def test_repo_root_is_tried_before_label(self):
        self.check_repo_root_before_label(self.client)

    def test_duplicate_label_returns_400_with_both_reporoots(self):
        self.check_ambiguous_label_lists_both_roots(self.client)

    def test_description_alias_files_a_task(self):
        self.calls.clear()
        resp = self._post(self.client, title='Fix the thing', description='  via description field ',
                          repo='other-repo', raisedFrom='new-task-form')
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(len(self.calls), 1)
        self.assertEqual(self.calls[0]['promptContext']['text'], 'via description field')
        self.assertEqual(self.calls[0]['raisedFrom'], 'new-task-form')

    def test_missing_title_or_description_is_400_with_message(self):
        self.calls.clear()
        for fields in ({'text': 'x', 'repo': 'other-repo'}, {'title': 't', 'repo': 'other-repo'}):
            resp = self._post(self.client, **fields)
            self.assertEqual(resp.status_code, 400, fields)
            self.assertIn('title and text are required', resp.get_data(as_text=True), fields)
        self.assertEqual(self.calls, [])

    def test_raised_from_forwarded_only_when_non_empty(self):
        self.check_raised_from_only_when_non_empty(self.client)

    def test_replaces_validation(self):
        self.check_replaces_validation(self.client)

    def test_premium_only_when_exactly_true(self):
        self.check_premium_only_when_exactly_true(self.client)

    # ---- mutant tests: each guard line neutered in memory; the behaviour check must fail ----

    def _mutant_client(self, target, replacement):
        source = ROUTE_SOURCE.read_text(encoding='utf-8')
        self.assertIn(target, source)
        mutated = source.replace(target, replacement, 1)
        self.assertNotEqual(mutated, source)
        module = types.ModuleType('routes_new_task_mutant')
        module.__file__ = str(ROUTE_SOURCE)
        exec(compile(mutated, str(ROUTE_SOURCE), 'exec'), module.__dict__)
        return self._client_for(module.new_task_bp)

    def test_mutant_active_refusal_is_caught(self):
        client = self._mutant_client('if _same_dir(entry["repoRoot"], get_active_repo_root()):', 'if False:')
        with self.assertRaises(AssertionError):
            self.check_active_refused(client)

    def test_mutant_ambiguous_label_is_caught(self):
        client = self._mutant_client('elif len(matches_by_label) > 1:', 'elif False:')
        with self.assertRaises(AssertionError):
            self.check_ambiguous_label_lists_both_roots(client)

    def test_mutant_repo_root_first_is_caught(self):
        client = self._mutant_client('if len(matches_by_root) == 1:', 'if False:')
        with self.assertRaises(AssertionError):
            self.check_repo_root_before_label(client)

    def test_mutant_raised_from_always_forwarded_is_caught(self):
        client = self._mutant_client('if raised_from:', 'if True:')
        with self.assertRaises(AssertionError):
            self.check_raised_from_only_when_non_empty(client)

    def test_mutant_replaces_validation_is_caught(self):
        client = self._mutant_client(
            'elif isinstance(replaces_in, list) and all(isinstance(x, str) for x in replaces_in):',
            'elif replaces_in is not None:')
        with self.assertRaises(AssertionError):
            self.check_replaces_validation(client)

    def test_mutant_premium_truthy_is_caught(self):
        client = self._mutant_client('premium = body.get("premium") is True', 'premium = bool(body.get("premium"))')
        with self.assertRaises(AssertionError):
            self.check_premium_only_when_exactly_true(client)


if __name__ == '__main__':
    unittest.main()
