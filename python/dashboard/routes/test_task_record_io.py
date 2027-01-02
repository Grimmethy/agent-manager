import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import task_record_io as tri  # noqa: E402


class TaskRecordIOTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self._tmp.name)
        self.path = self.dir / 'task.json'

    def tearDown(self):
        self._tmp.cleanup()

    def _record_temps(self):
        return [p for p in self.dir.iterdir() if p.name.startswith('.record-')]

    def test_read_returns_exact_bytes_for_non_utf8_content(self):
        data = b'\xff\xfe\x00\x81binary\x80'
        self.path.write_bytes(data)
        self.assertEqual(tri.read_record_bytes(self.path), data)

    def test_successful_write_replaces_content(self):
        self.path.write_bytes(b'old')
        tri.write_record_atomic(self.path, b'new content')
        self.assertEqual(self.path.read_bytes(), b'new content')
        self.assertEqual(self._record_temps(), [])

    def test_failed_replace_keeps_original_bytes_and_removes_temp_file(self):
        self.path.write_bytes(b'original')
        with mock.patch('task_record_io.os.replace', side_effect=OSError('boom')):
            with self.assertRaises(OSError):
                tri.write_record_atomic(self.path, b'replacement')
        self.assertEqual(self.path.read_bytes(), b'original')
        self.assertEqual(self._record_temps(), [])

    def test_transaction_body_raise_restores_original_and_reraises_same_exception(self):
        self.path.write_bytes(b'before')
        err = RuntimeError('body failed')
        with self.assertRaises(RuntimeError) as ctx:
            with tri.record_transaction(self.path) as write:
                write(b'partial')
                raise err
        self.assertIs(ctx.exception, err)
        self.assertEqual(self.path.read_bytes(), b'before')
        self.assertEqual(self._record_temps(), [])

    def test_transaction_success_keeps_new_bytes(self):
        self.path.write_bytes(b'before')
        with tri.record_transaction(self.path) as write:
            write(b'after')
        self.assertEqual(self.path.read_bytes(), b'after')


if __name__ == '__main__':
    unittest.main()
