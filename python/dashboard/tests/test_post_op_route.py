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

    def test_stall_minutes_rendered_without_trailing_zero(self):
        self.write([json.dumps(row('2026-01-01T10:00:00Z', 'feat-minutes'))])
        page = self.page()
        self.assertIn('2 min, stepped in: ceo', page)
        self.assertNotIn('2.0 min', page)

    def test_newest_result_wins_on_equal_timestamp(self):
        self.write([json.dumps(row('2026-01-01T10:00:00Z', 'feat-equal'))])
        store = {'items': [],
                 'results': [
                     {'featureId': 'feat-equal', 'verdict': 'not connected',
                      'unmetSentence': 'old unmet', 'proof': {'kind': 'screen', 'text': 'old'},
                      'at': '2026-01-05T10:00:00Z'},
                     {'featureId': 'feat-equal', 'verdict': 'works',
                      'unmetSentence': '', 'proof': {'kind': 'screen', 'text': 'new'},
                      'at': '2026-01-05T10:00:00Z'}],
                 'repairs': []}
        self.write_goal(store)
        page = self.page()
        self.assertIn('works', page)
        self.assertIn('new', page)
        self.assertNotIn('Request not met: old unmet', page)
        self.assertNotIn('Proof: old', page)

    def test_failed_answer_has_error_class(self):
        failed = row('2026-03-01T10:00:00Z', 'bad-answer', answers={'ceo': {'status': 'failed', 'error': 'timeout'}})
        self.write([json.dumps(failed)])
        page = self.page()
        self.assertIn("class='error'", page)
        self.assertIn('ceo: no answer: timeout', page)

    def test_ok_answer_does_not_have_error_class(self):
        ok = row('2026-03-01T10:00:00Z', 'ok-answer', answers={'ceo': {'status': 'sent', 'answer': 'ok'}})
        self.write([json.dumps(ok)])
        page = self.page()
        self.assertNotIn("class='error'", page)
        self.assertIn('ceo: ok', page)

    def test_proof_shown_when_present(self):
        self.write([json.dumps(row('2026-01-01T10:00:00Z', 'feat-proof'))])
        store = {'items': [],
                 'results': [{'featureId': 'feat-proof', 'verdict': 'works',
                              'unmetSentence': '', 'proof': {'kind': 'screen', 'text': 'screenshot.png'},
                              'at': '2026-01-05T10:00:00Z'}],
                 'repairs': []}
        self.write_goal(store)
        page = self.page()
        self.assertIn('Proof: screenshot.png', page)

    def test_proof_hidden_when_absent(self):
        self.write([json.dumps(row('2026-01-01T10:00:00Z', 'feat-no-proof'))])
        store = {'items': [],
                 'results': [{'featureId': 'feat-no-proof', 'verdict': 'works',
                              'unmetSentence': '', 'proof': None,
                              'at': '2026-01-05T10:00:00Z'}],
                 'repairs': []}
        self.write_goal(store)
        page = self.page()
        self.assertNotIn('Proof:', page)

    def test_repairs_shown_with_proof_suffix(self):
        self.write([json.dumps(row('2026-01-01T10:00:00Z', 'feat-repair'))])
        store = {'items': [],
                 'results': [{'featureId': 'feat-repair', 'verdict': 'not connected',
                              'unmetSentence': 'broken', 'proof': None,
                              'at': '2026-01-05T10:00:00Z'}],
                 'repairs': [{'featureId': 'feat-repair', 'verdict': 'partly works', 'unmetSentence': 'still broken',
                              'proof': {'kind': 'screen', 'text': 'fix.png'}}]}
        self.write_goal(store)
        page = self.page()
        self.assertIn('partly works: still broken (proof: fix.png)', page)

    def test_repairs_none_when_empty(self):
        self.write([json.dumps(row('2026-01-01T10:00:00Z', 'feat-no-repair'))])
        store = {'items': [],
                 'results': [{'featureId': 'feat-no-repair', 'verdict': 'works',
                              'unmetSentence': '', 'proof': None,
                              'at': '2026-01-05T10:00:00Z'}],
                 'repairs': []}
        self.write_goal(store)
        page = self.page()
        self.assertIn('none', page)

    def test_non_object_goal_store_shows_notice(self):
        self.write([json.dumps(row('2026-01-01T10:00:00Z', 'feat-list'))])
        self.write_goal('[]')
        page = self.page()
        self.assertIn('The goal-check results cannot be read.', page)
        self.assertIn('feat-list', page)

    def test_missing_goal_store_no_error(self):
        self.write([json.dumps(row('2026-01-01T10:00:00Z', 'feat-missing'))])
        page = self.page()
        self.assertNotIn('cannot be read', page)
        self.assertIn('Goal check: 0 of 1 finished features checked', page)
        self.assertIn('not checked yet', page)

    def test_result_matched_by_item_id_fallback(self):
        self.write([json.dumps(row('2026-01-01T10:00:00Z', 'feat-fallback'))])
        store = {'items': [{'id': 'item-1', 'featureId': 'feat-fallback'}],
                 'results': [{'itemId': 'item-1', 'verdict': 'works',
                              'unmetSentence': '', 'proof': None,
                              'at': '2026-01-05T10:00:00Z'}],
                 'repairs': []}
        self.write_goal(store)
        page = self.page()
        self.assertIn('works', page)

    def test_pipeline_dir_unset_shows_empty(self):
        del os.environ['AGENT_MANAGER_PIPELINE_DIR']
        resp = self.client.get('/post-op')
        self.assertEqual(resp.status_code, 200)
        self.assertIn('No finished feature has been looked at yet.', resp.get_data(as_text=True))

    def test_stall_with_fractional_minutes(self):
        row_data = row('2026-01-01T10:00:00Z', 'feat-fraction')
        row_data['record']['stalls'] = [{'durationMs': 90000, 'actor': 'ceo'}]
        self.write([json.dumps(row_data)])
        page = self.page()
        self.assertIn('1.5 min, stepped in: ceo', page)

    def test_stall_with_non_numeric_duration(self):
        row_data = row('2026-01-01T10:00:00Z', 'feat-bad-stall')
        row_data['record']['stalls'] = [{'durationMs': 'not a number', 'actor': 'ceo'}]
        self.write([json.dumps(row_data)])
        page = self.page()
        self.assertIn('? min, stepped in: ceo', page)

    def test_stall_with_bool_duration(self):
        row_data = row('2026-01-01T10:00:00Z', 'feat-bool-stall')
        row_data['record']['stalls'] = [{'durationMs': True, 'actor': 'ceo'}]
        self.write([json.dumps(row_data)])
        page = self.page()
        self.assertIn('? min, stepped in: ceo', page)

    def test_count_with_bool_in_tries(self):
        row_data = row('2026-01-01T10:00:00Z', 'feat-bool-tries')
        row_data['record']['triesPerPiece'] = {'p1': True, 'p2': 2}
        self.write([json.dumps(row_data)])
        page = self.page()
        self.assertIn('tries: 2', page)


if __name__ == '__main__':
    unittest.main()
