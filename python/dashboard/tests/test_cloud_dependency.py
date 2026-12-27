"""The phone health strip's cloud-dependency line and list: the route summary, the unknown state and the 375px layout.

Run: .venv/bin/python -m unittest python.dashboard.tests.test_cloud_dependency -v   (from the repo root)

Everything read lives in a temp folder: HOME is pointed at it (so the default
$HOME/.local/state/pipeline-ops paths resolve inside it) and the route's call to
cloud_dependency_summary is routed onto fixture files, so no live pipeline-ops data is read.

The route tests exercise step 1's cloud_dependency_summary(ledger_path, promotion_path)
(routes/pipeline_ops_workers.py) and the `cloud_dependency` key of GET /api/pipeline-ops-workers.
Until that step is on this branch they are skipped (not stubbed); the stylesheet test stands alone.
"""
import json
import os
import re
import sys
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent.parent))

REPO = Path(__file__).resolve().parents[3]
CSS = REPO / 'python' / 'dashboard' / 'static' / 'css' / 'cloud-dependency.css'
MAX_PHONE_PX = 375
LINE_RE = re.compile(r'^cloud-dependent: (\d+) call sites \u00b7 (\d+) promoted this week$')
ROW_KEYS = {'what_it_is', 'model', 'uses_this_week', 'size_reduction_task', 'size_reduction_stage',
            'local_trials_passed', 'local_capable'}

try:
    from flask import Flask  # noqa: E402
    from routes import pipeline_ops_workers  # noqa: E402
    HAVE_SUMMARY = callable(getattr(pipeline_ops_workers, 'cloud_dependency_summary', None))
except ImportError:  # flask not installed in this interpreter
    pipeline_ops_workers = None
    HAVE_SUMMARY = False

STEP1_MISSING = 'step 1 (cloud_dependency_summary in routes/pipeline_ops_workers.py) is not on this branch yet'


def _strip_comments(css):
    return re.sub(r'/\*.*?\*/', '', css, flags=re.S)


def _blocks(css):
    """[(selector, body)] for every `selector { body }` rule in the stylesheet."""
    return [(m.group(1).strip(), m.group(2)) for m in re.finditer(r'([^{}]+)\{([^}]*)\}', _strip_comments(css))]


def _decls(body):
    out = {}
    for decl in body.split(';'):
        if ':' in decl:
            prop, value = decl.split(':', 1)
            out[prop.strip().lower()] = value.strip().lower()
    return out


class CloudDependencyStylesheet(unittest.TestCase):
    """Source check of the stylesheet at 375px: one column, no fixed width over 375px, no nowrap on list rows."""

    def setUp(self):
        self.css = CSS.read_text(encoding='utf-8')
        self.blocks = _blocks(self.css)

    def test_all_three_classes_are_defined(self):
        selectors = ' '.join(s for s, _ in self.blocks)
        for cls in ('.cloud-dependency-line', '.cloud-dependency-list', '.cloud-dependency-row'):
            self.assertIn(cls, selectors)

    def test_no_fixed_width_over_375px(self):
        width_props = ('width', 'min-width', 'max-width', 'flex-basis', 'flex')
        for selector, body in self.blocks:
            for prop, value in _decls(body).items():
                if prop not in width_props:
                    continue
                for px in re.findall(r'(\d+(?:\.\d+)?)px', value):
                    self.assertLessEqual(float(px), MAX_PHONE_PX, f'{selector} {prop}: {value}')
        # vw/vh units wider than the viewport would also overflow.
        for vw in re.findall(r'(\d+(?:\.\d+)?)vw', _strip_comments(self.css)):
            self.assertLessEqual(float(vw), 100)

    def test_list_and_rows_are_one_wrapping_column(self):
        seen = 0
        for selector, body in self.blocks:
            if 'cloud-dependency-list' not in selector and 'cloud-dependency-row' not in selector:
                continue
            seen += 1
            d = _decls(body)
            self.assertNotEqual(d.get('white-space'), 'nowrap', selector)
            self.assertNotIn('nowrap', body.lower(), selector)
            self.assertEqual(d.get('display'), 'flex', selector)
            self.assertEqual(d.get('flex-direction'), 'column', selector)
            self.assertEqual(d.get('overflow-wrap'), 'anywhere', selector)
        self.assertGreaterEqual(seen, 2)

    def test_line_is_one_row_that_fits_the_strip(self):
        body = next(b for s, b in self.blocks if s == '.cloud-dependency-line')
        d = _decls(body)
        self.assertEqual(d.get('white-space'), 'nowrap')
        self.assertEqual(d.get('max-width'), '100%')
        self.assertEqual(d.get('overflow'), 'hidden')


@unittest.skipUnless(HAVE_SUMMARY, STEP1_MISSING)
class CloudDependencyRoute(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        env = mock.patch.dict(os.environ, {'HOME': str(self.root)})
        env.start()
        self.addCleanup(env.stop)
        self.ledger = self.root / 'cloud-ledger.jsonl'
        self.promotion = self.root / 'promotions.jsonl'
        app = Flask(__name__)
        app.register_blueprint(pipeline_ops_workers.pipeline_ops_workers_bp)
        self.client = app.test_client()

    def _route_onto(self, ledger, promotion):
        """Run the REAL summary, but on the fixture files, whatever config key the route resolves its paths from."""
        real = pipeline_ops_workers.cloud_dependency_summary
        p = mock.patch.object(pipeline_ops_workers, 'cloud_dependency_summary',
                              side_effect=lambda *_a, **_k: real(str(ledger), str(promotion)))
        p.start()
        self.addCleanup(p.stop)

    def _get(self):
        resp = self.client.get('/api/pipeline-ops-workers')
        self.assertEqual(resp.status_code, 200)
        return resp.get_json()['cloud_dependency']

    def test_route_line_contains_both_counts(self):
        now = datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')
        rows = [{'at': now, 'what_it_is': f'site-{i}', 'call_site': f'src/site-{i}.js', 'model': 'cloud-model',
                 'uses_this_week': i + 1, 'size_reduction_task': None, 'size_reduction_stage': None,
                 'local_trials_passed': 0, 'local_capable': False} for i in range(3)]
        self.ledger.write_text(''.join(json.dumps(r) + '\n' for r in rows), encoding='utf-8')
        self.promotion.write_text(json.dumps({'at': now, 'call_site': 'src/site-0.js', 'promoted': True}) + '\n',
                                  encoding='utf-8')
        self._route_onto(self.ledger, self.promotion)
        cd = self._get()
        self.assertIs(cd['unknown'], False)
        m = LINE_RE.match(cd['line'])
        self.assertIsNotNone(m, cd['line'])
        self.assertEqual(int(m.group(1)), cd['call_sites'])
        self.assertEqual(int(m.group(2)), cd['promoted_this_week'])
        self.assertEqual(cd['line'], f"cloud-dependent: {cd['call_sites']} call sites \u00b7 {cd['promoted_this_week']} promoted this week")
        for row in cd['rows']:
            self.assertEqual(set(row), ROW_KEYS)

    def test_unreadable_ledger_is_unknown_and_logs_once(self):
        unreadable = self.root / 'ledger-is-a-dir'   # a directory: unreadable as a file even when run as root
        unreadable.mkdir()
        self._route_onto(unreadable, self.promotion)
        with self.assertLogs(level='DEBUG') as logs:
            cd = self._get()
        self.assertIs(cd['unknown'], True)
        # The server sends the flag; the visible 'cloud-dependent: unknown' text is rendered from it by
        # cloudDependencyLine(summary) (static/js/cloud-dependency-line.js). If the server also sends a line, it must say so.
        if 'line' in cd:
            self.assertEqual(cd['line'], 'cloud-dependent: unknown')
        ours = [r for r in logs.records if r.getMessage().startswith('cloud-dependency:')]
        self.assertEqual(len(ours), 1, [r.getMessage() for r in logs.records])


if __name__ == '__main__':
    unittest.main()
