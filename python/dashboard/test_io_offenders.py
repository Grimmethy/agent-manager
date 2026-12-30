'''Tests for io_offenders.top_io_offenders, run against a fake /proc tree.'''

import importlib
import os
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import io_offenders  # noqa: E402


def _make_proc(root, pid, read_bytes, write_bytes, comm):
    pid_dir = os.path.join(root, str(pid))
    os.makedirs(pid_dir)
    with open(os.path.join(pid_dir, 'io'), 'w', encoding='utf-8') as handle:
        handle.write('rchar: 1\nwchar: 2\nread_bytes: %d\nwrite_bytes: %d\n'
                     % (read_bytes, write_bytes))
    with open(os.path.join(pid_dir, 'comm'), 'w', encoding='utf-8') as handle:
        handle.write(comm + '\n')


class TopIoOffendersTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.root = self._tmp.name
        self._patch = mock.patch.object(io_offenders, 'PROC_ROOT', self.root)
        self._patch.start()

    def tearDown(self):
        self._patch.stop()
        self._tmp.cleanup()

    def test_orders_by_io_bytes_and_caps_at_n(self):
        _make_proc(self.root, 101, 100, 200, 'alpha')   # 300
        _make_proc(self.root, 102, 500, 400, 'beta')    # 900
        _make_proc(self.root, 103, 10, 20, 'gamma')     # 30
        _make_proc(self.root, 104, 300, 200, 'delta')   # 500
        rows = io_offenders.top_io_offenders(n=2)
        self.assertEqual([r['pid'] for r in rows], [102, 104])
        self.assertEqual([r['io_bytes'] for r in rows], [900, 500])
        self.assertEqual(rows[0]['name'], 'beta')

    def test_default_n_is_three(self):
        for pid in (1, 2, 3, 4):
            _make_proc(self.root, pid, pid, 0, 'p%d' % pid)
        self.assertEqual(len(io_offenders.top_io_offenders()), 3)

    def test_rows_are_dicts_with_expected_keys(self):
        _make_proc(self.root, 7, 1, 2, 'seven')
        rows = io_offenders.top_io_offenders()
        self.assertIsInstance(rows, list)
        self.assertEqual(rows, [{'pid': 7, 'name': 'seven', 'io_bytes': 3}])

    def test_unreadable_root_returns_empty_list(self):
        missing = os.path.join(self.root, 'does-not-exist')
        with mock.patch.object(io_offenders, 'PROC_ROOT', missing):
            self.assertEqual(io_offenders.top_io_offenders(), [])

    def test_bad_pids_are_skipped_others_still_returned(self):
        _make_proc(self.root, 204, 20, 30, 'good-a')    # 50
        _make_proc(self.root, 205, 40, 30, 'good-b')    # 70
        # malformed io file
        bad = os.path.join(self.root, '201')
        os.makedirs(bad)
        with open(os.path.join(bad, 'io'), 'w', encoding='utf-8') as handle:
            handle.write('read_bytes: abc\nwrite_bytes: 5\n')
        with open(os.path.join(bad, 'comm'), 'w', encoding='utf-8') as handle:
            handle.write('bad-io\n')
        # io file missing entirely
        no_io = os.path.join(self.root, '202')
        os.makedirs(no_io)
        with open(os.path.join(no_io, 'comm'), 'w', encoding='utf-8') as handle:
            handle.write('no-io\n')
        # comm file missing entirely
        no_comm = os.path.join(self.root, '203')
        os.makedirs(no_comm)
        with open(os.path.join(no_comm, 'io'), 'w', encoding='utf-8') as handle:
            handle.write('read_bytes: 999\nwrite_bytes: 999\n')
        rows = io_offenders.top_io_offenders()
        self.assertEqual([r['pid'] for r in rows], [205, 204])

    def test_non_numeric_entries_are_ignored(self):
        _make_proc(self.root, 'self', 999, 999, 'not-a-pid')
        _make_proc(self.root, 9, 1, 1, 'nine')
        rows = io_offenders.top_io_offenders()
        self.assertEqual([r['pid'] for r in rows], [9])

    def test_import_reads_nothing_from_proc(self):
        with mock.patch('os.listdir') as listdir, mock.patch('builtins.open') as opener:
            importlib.reload(io_offenders)
        listdir.assert_not_called()
        opener.assert_not_called()

    def test_source_has_no_loop_timer_or_sleep(self):
        path = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'io_offenders.py')
        with open(path, encoding='utf-8') as handle:
            text = handle.read()
        self.assertNotIn('while True', text)
        self.assertNotIn('sleep', text)


if __name__ == '__main__':
    unittest.main()
