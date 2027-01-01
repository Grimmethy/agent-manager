"""Tests for python/dashboard/tailnet_journal.py (pure parser, text in, dict out).

Fixture is synthetic: node, login and IP values are invented. No system log is read.
"""
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from tailnet_journal import parse_conn_lines  # noqa: E402

# Oldest first, as the journal emits them.
FIXTURE = "\n".join([
    'conn node-a alice 100.64.0.1:5555 -> :7430 in 10 out 20 ms 5 closed by client',
    'conn node-a alice 100.64.0.1:5556 -> :7430 in 0 out 0 ms 2 upstream refused',
    'conn node-b bob 100.64.0.2:6000 -> :8080 in 1 out 2 ms 3 closed by upstream',
    'conn garbage',
    'conn node-a alice 100.64.0.1:5557 -> :7430 in 30 out 40 ms 9 upstream reset (ECONNRESET)',
])


def _port(result, number):
    for entry in result['ports']:
        if entry['port'] == number:
            return entry
    raise AssertionError('port %d missing from %r' % (number, result))


class ParseConnLinesTest(unittest.TestCase):
    def test_rows_are_newest_first_per_port(self):
        result = parse_conn_lines(FIXTURE)
        endings = [row['ending'] for row in _port(result, 7430)['rows']]
        self.assertEqual(endings, ['plugin reset (ECONNRESET)', 'plugin not running', 'client closed'])
        self.assertEqual(len(_port(result, 8080)['rows']), 1)

    def test_upstream_refused_is_plugin_not_running(self):
        result = parse_conn_lines(FIXTURE)
        refused = [r for r in _port(result, 7430)['rows'] if r['peer'] == '100.64.0.1:5556']
        self.assertEqual(len(refused), 1)
        self.assertEqual(refused[0]['ending'], 'plugin not running')

    def test_malformed_line_counts_as_skipped_and_is_absent(self):
        result = parse_conn_lines(FIXTURE)
        self.assertEqual(result['skipped'], 1)
        for entry in result['ports']:
            for row in entry['rows']:
                self.assertNotIn('garbage', str(row))

    def test_per_port_cap_keeps_newest(self):
        result = parse_conn_lines(FIXTURE, per_port=2)
        rows = _port(result, 7430)['rows']
        self.assertEqual(len(rows), 2)
        self.assertEqual(rows[0]['ending'], 'plugin reset (ECONNRESET)')
        self.assertEqual(rows[1]['ending'], 'plugin not running')


if __name__ == '__main__':
    unittest.main()
