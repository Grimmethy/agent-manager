import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from flask import Flask  # noqa: E402

from routes.post_op import post_op_bp  # noqa: E402

TEMPLATES = str(Path(__file__).resolve().parents[1] / 'templates')


def row(at, feature, **extra):
    base = {
        'at': at,
        'featureId': feature,
        'record': {'featureId': feature, 'triesPerPiece': {'p1': 2, 'p2': 1}, 'firstTryPasses': 1,
                   'stalls': [{'durationMs': 120000, 'actor': 'ceo'}], 'tokensByModel': {'haiku': 900}, 'earlierFixes': []},
        'answers': {'developer': {'status': 'sent', 'answer': 'Shipped it.'}},
    }
    base.update(extra)
    return base


class PostOpRouteTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.saved = dict(os.environ)
        os.environ['AGENT_MANAGER_PIPELINE_DIR'] = self.tmp.name
        app = Flask(__name__, template_folder=TEMPLATES)
        app.register_blueprint(post_op_bp)
        self.client = app.test_client()

    def tearDown(self):
        os.environ.clear()
        os.environ.update(self.saved)
        self.tmp.cleanup()

    def write(self, lines):
        folder = Path(self.tmp.name) / 'instances'
        folder.mkdir(parents=True, exist_ok=True)
        (folder / 'post-op.jsonl').write_text(''.join(line + '\n' for line in lines), encoding='utf-8')

    def page(self):
        return self.client.get('/post-op').get_data(as_text=True)

    def test_newest_first_with_tries_and_answers(self):
        self.write([json.dumps(row('2026-01-01T10:00:00Z', 'old-feature')),
                    json.dumps(row('2026-02-01T10:00:00Z', 'new-feature'))])
        page = self.page()
        self.assertLess(page.index('new-feature'), page.index('old-feature'))
        self.assertIn('tries: 3', page)
        self.assertIn('Shipped it.', page)

    def test_failed_answer_and_broken_line(self):
        failed = row('2026-03-01T10:00:00Z', 'bad-answer', answers={'ceo': {'status': 'failed', 'error': 'timeout after 30s'}})
        self.write(['{not json', json.dumps(failed), json.dumps(['a', 'list']), json.dumps(row('2026-02-01T10:00:00Z', 'good-one'))])
        page = self.page()
        self.assertIn('no answer: timeout after 30s', page)
        self.assertIn('bad-answer', page)
        self.assertIn('good-one', page)

    def test_missing_file_shows_empty_message(self):
        resp = self.client.get('/post-op')
        self.assertEqual(resp.status_code, 200)
        self.assertIn('No finished feature has been looked at yet.', resp.get_data(as_text=True))

    def test_html_in_feature_name_is_escaped(self):
        self.write([json.dumps(row('2026-01-01T10:00:00Z', '<script>alert(1)</script>'))])
        page = self.page()
        self.assertNotIn('<script>alert(1)</script>', page)
        self.assertIn('&lt;script&gt;alert(1)&lt;/script&gt;', page)

    def test_layout_and_links(self):
        page = self.page()
        self.assertIn("name='viewport' content='width=device-width, initial-scale=1'", page)
        self.assertIn('.post-op-panel', page)
        self.assertIn('max-width: 375px', page)
        self.assertIn("href='/concerns'", page)
        concerns = Path(TEMPLATES, 'concerns.html').read_text(encoding='utf-8')
        self.assertIn("href='/post-op'", concerns)

    def write_goal(self, obj):
        folder = Path(self.tmp.name) / 'instances'
        folder.mkdir(parents=True, exist_ok=True)
        text = obj if isinstance(obj, str) else json.dumps(obj)
        (folder / 'ceo-goal-checks.json').write_text(text, encoding='utf-8')

    def test_newest_check_shown_and_store_unchanged(self):
        self.write([json.dumps(row('2026-02-01T10:00:00Z', 'feat-a'))])
        store = {'items': [{'id': 'goal-check-feat-a-1', 'featureId': 'feat-a'}],
                 'results': [
                     {'itemId': 'goal-check-feat-a-1', 'featureId': 'feat-a', 'verdict': 'not connected',
                      'unmetSentence': 'the button does nothing', 'proof': {'kind': 'screen', 'text': 'old proof'},
                      'at': '2026-02-02T10:00:00Z'},
                     {'itemId': 'goal-check-feat-a-1', 'featureId': 'feat-a', 'verdict': 'works',
                      'unmetSentence': '', 'proof': {'kind': 'screen', 'text': 'new proof'},
                      'at': '2026-02-05T10:00:00Z'}],
                 'repairs': []}
        self.write_goal(store)
        before = (Path(self.tmp.name) / 'instances' / 'ceo-goal-checks.json').read_text(encoding='utf-8')
        page = self.page()
        self.assertIn('Proof: new proof', page)
        self.assertIn('works', page)
        self.assertNotIn('Proof: old proof', page)
        self.assertNotIn('the button does nothing', page)
        after = (Path(self.tmp.name) / 'instances' / 'ceo-goal-checks.json').read_text(encoding='utf-8')
        self.assertEqual(before, after)

    def test_unreadable_goal_store_still_lists_features(self):
        self.write([json.dumps(row('2026-02-01T10:00:00Z', 'feat-b'))])
        self.write_goal('{not json')
        resp = self.client.get('/post-op')
        page = resp.get_data(as_text=True)
        self.assertEqual(resp.status_code, 200)
        self.assertIn('The goal-check results cannot be read.', page)
        self.assertIn('feat-b', page)

    def test_count_strip_reports_one_of_three(self):
        self.write([json.dumps(row('2026-01-01T10:00:00Z', 'f1')),
                    json.dumps(row('2026-01-02T10:00:00Z', 'f2')),
                    json.dumps(row('2026-01-03T10:00:00Z', 'f3'))])
        self.write_goal({'items': [{'id': 'i1', 'featureId': 'f1'}],
                         'results': [{'itemId': 'i1', 'featureId': 'f1', 'verdict': 'works', 'unmetSentence': '',
                                      'proof': {'kind': 'screen', 'text': 'ok'}, 'at': '2026-01-05T10:00:00Z'}],
                         'repairs': []})
        page = self.page()
        self.assertIn('Goal check: 1 of 3 finished features checked', page)
        self.assertIn('works: 1', page)
        self.assertIn('not checked yet', page)

    def test_layout_keeps_375px_single_column(self):
        page = self.page()
        self.assertIn('max-width: 375px', page)
        self.assertNotIn('<table', page)


if __name__ == '__main__':
    unittest.main()
