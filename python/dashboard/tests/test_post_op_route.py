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


if __name__ == '__main__':
    unittest.main()
