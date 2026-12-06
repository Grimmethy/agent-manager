'''Performance and equivalence tests for queue_response in queue_project_filter.

Run with: python3 -I python/dashboard/tests/test_queue_project_filter_perf.py
'''
import gc
import importlib.util
import json
import sys
import tempfile
import time
import types
import unittest
from pathlib import Path

_MOD_PATH = Path(__file__).resolve().parents[1] / 'routes' / 'queue_project_filter.py'
_spec = importlib.util.spec_from_file_location('queue_project_filter', _MOD_PATH)
qpf = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(qpf)

N_PROJECTS = 15
PER_PROJECT = 334  # 15 * 334 = 5010 records
ACTIVE_RECORDS = 100
CHAIN = 24
STATES = qpf._STATE_DIRS

# Cycles: (project index, record index) -> replacement dependsOn.
CYCLES = {
    (0, 100): ['p00-t0102'],
    (0, 101): ['p00-t0100'],
    (0, 102): ['p00-t0101'],
    (1, 200): ['p01-t0201'],
    (1, 201): ['p01-t0200'],
}


def _write(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data), encoding='utf-8')


def _build(root):
    '''Write the fixture under root. Returns (registry, active queue dir).'''
    reg = []
    for pi in range(N_PROJECTS):
        label = f'p{pi:02d}'
        pdir = root / label
        reg.append({'label': label, 'repoRoot': str(pdir), 'pipelineDir': str(pdir), 'domainsPath': ''})
        for k in range(PER_PROJECT):
            tid = f'{label}-t{k:04d}'
            deps = []
            if k % CHAIN != 0:
                deps.append(f'{label}-t{k - 1:04d}')
            if k % 7 == 3:
                # cross-project edge into the next project
                deps.append(f'p{(pi + 1) % N_PROJECTS:02d}-t{k - 1:04d}')
            if k % 50 == 49:
                deps.append(f'missing-{label}-{k}')
            if (pi, k) in CYCLES:
                deps = list(CYCLES[(pi, k)])
            _write(pdir / 'queue' / STATES[k % len(STATES)] / f'{tid}.json',
                   {'id': tid, 'title': f'Task {tid}', 'dependsOn': deps})
    adir = root / '_active'
    for k in range(ACTIVE_RECORDS):
        tid = f'act-t{k:04d}'
        if k % 3 == 0:
            deps = [f'p00-t{k:04d}']
        elif k > 0:
            deps = [f'act-t{k - 1:04d}']
        else:
            deps = []
        _write(adir / 'queue' / STATES[k % len(STATES)] / f'{tid}.json',
               {'id': tid, 'title': f'Task {tid}', 'dependsOn': deps})
    return reg, adir / 'queue'


def _read_json_safe(path):
    try:
        return json.loads(Path(path).read_text(encoding='utf-8'))
    except (OSError, ValueError):
        return None


def _fake_app(reg, active_qdir):
    fake = types.ModuleType('app')
    fake.read_project_registry = lambda: reg
    fake.queue_dir = lambda: active_qdir
    fake.read_json_safe = _read_json_safe
    return fake


# ---- Frozen copy of the ORIGINAL logic (oracle) ----

def _frozen_qdir(reg, label):
    for e in reg:
        if e.get('label') == label and e.get('pipelineDir'):
            q = Path(e['pipelineDir']) / 'queue'
            return q if q.is_dir() else None
    return None


def frozen_waiting_counts(full):
    reverse = {}
    for p in full:
        if not isinstance(p, dict):
            continue
        for dep in p.get('dependsOn') or []:
            reverse.setdefault(dep, set()).add(p.get('id'))
    counts = {}
    for p in full:
        if not isinstance(p, dict):
            continue
        tid = p.get('id')
        seen = {tid}
        stack = [tid]
        while stack:
            for dependent in reverse.get(stack.pop(), ()):
                if dependent not in seen:
                    seen.add(dependent)
                    stack.append(dependent)
        counts[tid] = len(seen) - 1
    return counts


def frozen_sort_stuck_rows(rows, counts):
    stuck = ('blocked', 'needs-clarification')
    slots = [i for i, r in enumerate(rows) if r.get('state') in stuck]
    for i in slots:
        rows[i]['waitingCount'] = counts.get(rows[i]['id'], 0)
    ordered = sorted((rows[i] for i in slots), key=lambda r: (-r['waitingCount'], str(r['id'])))
    for i, row in zip(slots, ordered):
        rows[i] = row
    return rows


def frozen_queue_response(reg, active_qdir, project_param):
    full = []
    for e in reg:
        label = e.get('label')
        if not label:
            continue
        full += qpf._pieces_in(_frozen_qdir(reg, label), label)
    seen = {p.get('id') for p in full}
    for p in qpf._pieces_in(active_qdir, qpf.ACTIVE):
        if p.get('id') not in seen:
            seen.add(p.get('id'))
            full.append(p)
    by_id = {p.get('id'): p for p in full if isinstance(p, dict)}
    rows = []
    for piece in full:
        if project_param != qpf.ALL and piece.get('project') != project_param:
            continue
        deps = []
        for dep in piece.get('dependsOn') or []:
            d = by_id.get(dep)
            deps.append({
                'taskId': dep,
                'state': d.get('state') if d else None,
                'project': d.get('project') if d else None,
            })
        rows.append({
            'id': piece.get('id'),
            'title': piece.get('title'),
            'state': piece.get('state'),
            'project': piece.get('project'),
            'dependsOn': deps,
        })
    return frozen_sort_stuck_rows(rows, frozen_waiting_counts(full))


class QueueResponsePerfTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls._tmp = tempfile.TemporaryDirectory()
        cls.reg, cls.active_qdir = _build(Path(cls._tmp.name))
        cls._saved_app = sys.modules.get('app')
        sys.modules['app'] = _fake_app(cls.reg, cls.active_qdir)

    @classmethod
    def tearDownClass(cls):
        if cls._saved_app is None:
            sys.modules.pop('app', None)
        else:
            sys.modules['app'] = cls._saved_app
        cls._tmp.cleanup()

    def _assert_matches_frozen(self, param):
        got = json.dumps(qpf.queue_response(param))
        want = json.dumps(frozen_queue_response(self.reg, self.active_qdir, param))
        self.assertEqual(got, want)

    def test_all_matches_frozen(self):
        self._assert_matches_frozen(qpf.ALL)

    def test_active_matches_frozen(self):
        self._assert_matches_frozen(qpf.ACTIVE)

    def test_slug_matches_frozen(self):
        self._assert_matches_frozen('p03')

    def test_all_under_two_seconds(self):
        gc.collect()
        t0 = time.perf_counter()
        qpf.queue_response(qpf.ALL)
        elapsed = time.perf_counter() - t0
        print(f'\nqueue_response(ALL) wall time: {elapsed:.3f}s')
        self.assertLess(elapsed, 2.0)


if __name__ == '__main__':
    unittest.main()
