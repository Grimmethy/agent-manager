import sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parent))

import logging
import tempfile
import unittest

import branch_base_facts
import branch_verdicts

ROOT = '/repo'
MAIN = 'master'


class FakeGit:
    """Stands in for _run_git: counts every call and answers for-each-ref, rev-list and log from fixed data."""

    def __init__(self, table='', counts=None, trailers=None, fail=False):
        self.table = table
        self.counts = counts or {}
        self.trailers = trailers or {}
        self.fail = fail
        self.calls = []

    def __call__(self, args, repo_root, timeout=None):
        self.calls.append(list(args))
        if args[0] == 'for-each-ref':
            if self.fail:
                raise RuntimeError('for-each-ref failed')
            return self.table
        if args[0] == 'rev-list':
            return str(self.counts[args[-1]]) + '\n'
        if args[0] == 'log':
            return self.trailers[args[-1]]
        raise RuntimeError('unexpected git call: ' + ' '.join(args))

    def count(self, command):
        return sum(1 for c in self.calls if c[0] == command)


class DictMemo:
    """Stands in for branch_git_memo.get: remembers values by key and records which kinds were computed."""

    def __init__(self):
        self.store = {}
        self.computed = []

    def __call__(self, root, base_sha, head_sha, kind, compute, final=lambda value: True, extra=''):
        key = (root, base_sha, head_sha, kind, extra)
        if key in self.store:
            return self.store[key]
        self.computed.append(kind)
        value = compute()
        if final(value):
            self.store[key] = value
        return value


def table_of(n):
    return '\n'.join(f'sha{i} {i % 4} {i % 3}' for i in range(n)) + '\n'


class MemoForTests(unittest.TestCase):
    def test_three_branches_need_no_rev_list(self):
        git = FakeGit(table=table_of(3))
        get = branch_base_facts.memo_for(ROOT, MAIN, git, DictMemo())
        for i in range(3):
            get(ROOT, 'base', f'sha{i}', 'ahead', lambda: self.fail('compute called'))
            get(ROOT, 'base', f'sha{i}', 'behind', lambda: self.fail('compute called'))
        self.assertEqual(git.count('rev-list'), 0)

    def test_eight_branches_need_no_rev_list(self):
        git = FakeGit(table=table_of(8))
        get = branch_base_facts.memo_for(ROOT, MAIN, git, DictMemo())
        for i in range(8):
            get(ROOT, 'base', f'sha{i}', 'ahead', lambda: self.fail('compute called'))
            get(ROOT, 'base', f'sha{i}', 'behind', lambda: self.fail('compute called'))
        self.assertEqual(git.count('rev-list'), 0)
        self.assertEqual(git.count('for-each-ref'), 1)

    def test_ahead_and_behind_equal_rev_list_count(self):
        # An open branch (ahead 2, behind 0) and a branch behind the default branch (ahead 1, behind 5).
        table = 'openSha 2 0\nbehindSha 1 5\n'
        counts = {f'origin/{MAIN}..origin/agent/open': 2, f'origin/agent/open..origin/{MAIN}': 0,
                  f'origin/{MAIN}..origin/agent/old': 1, f'origin/agent/old..origin/{MAIN}': 5}
        git = FakeGit(table=table, counts=counts)
        get = branch_base_facts.memo_for(ROOT, MAIN, git, DictMemo())
        ahead_open = get(ROOT, 'base', 'openSha', 'ahead', lambda: int(git(['rev-list', '--count', f'origin/{MAIN}..origin/agent/open'], ROOT)))
        behind_open = get(ROOT, 'base', 'openSha', 'behind', lambda: int(git(['rev-list', '--count', f'origin/agent/open..origin/{MAIN}'], ROOT)))
        ahead_old = get(ROOT, 'base', 'behindSha', 'ahead', lambda: int(git(['rev-list', '--count', f'origin/{MAIN}..origin/agent/old'], ROOT)))
        behind_old = get(ROOT, 'base', 'behindSha', 'behind', lambda: int(git(['rev-list', '--count', f'origin/agent/old..origin/{MAIN}'], ROOT)))
        self.assertEqual((ahead_open, behind_open), (2, 0))
        self.assertEqual((ahead_old, behind_old), (1, 5))

    def test_unrelated_default_commit_keeps_trailers_without_log(self):
        git = FakeGit(table='head 2 0\n', trailers={'origin/master..head': 'T1\nT2'})
        memo = DictMemo()
        get = branch_base_facts.memo_for(ROOT, MAIN, git, memo)
        first = get(ROOT, 'base1', 'head', 'trailers', lambda: git(['log', 'origin/master..head'], ROOT))
        logs_before = git.count('log')
        second = get(ROOT, 'base2', 'head', 'trailers', lambda: self.fail('compute called'))
        self.assertEqual(first, second)
        self.assertEqual(git.count('log'), logs_before)

    def test_branch_commit_landing_on_default_asks_trailers_again(self):
        git = FakeGit(table='head 2 0\n', trailers={'origin/master..head': 'T1\nT2'})
        memo = DictMemo()
        get = branch_base_facts.memo_for(ROOT, MAIN, git, memo)
        get(ROOT, 'base1', 'head', 'trailers', lambda: git(['log', 'origin/master..head'], ROOT))
        # One of the branch's commits lands on the default branch: the ahead count drops to 1.
        git.table = 'head 1 0\n'
        git.trailers = {'origin/master..head': 'T2'}
        computed = []
        get2 = branch_base_facts.memo_for(ROOT, MAIN, git, memo)
        value = get2(ROOT, 'base2', 'head', 'trailers', lambda: computed.append(1) or git(['log', 'origin/master..head'], ROOT))
        self.assertEqual(computed, [1])
        self.assertEqual(value, 'T2')

    def test_failed_combined_command_gives_per_branch_values(self):
        counts = {f'origin/{MAIN}..origin/agent/a': 3}
        git = FakeGit(counts=counts, fail=True)
        plain = DictMemo()
        with self.assertLogs(level=logging.WARNING) as logs:
            get = branch_base_facts.memo_for(ROOT, MAIN, git, DictMemo())
            value = get(ROOT, 'base', 'headA', 'ahead', lambda: int(git(['rev-list', '--count', f'origin/{MAIN}..origin/agent/a'], ROOT)))
        expected = plain(ROOT, 'base', 'headA', 'ahead', lambda: int(git(['rev-list', '--count', f'origin/{MAIN}..origin/agent/a'], ROOT)))
        self.assertEqual(value, expected)
        self.assertEqual(len([m for m in logs.output if 'combined for-each-ref failed' in m]), 1)

    def test_unreadable_line_is_left_out_with_one_warning(self):
        git = FakeGit(table='good 1 2\nbroken line\n')
        with self.assertLogs(level=logging.WARNING) as logs:
            get = branch_base_facts.memo_for(ROOT, MAIN, git, DictMemo())
        self.assertEqual(len(logs.output), 1)
        self.assertEqual(get(ROOT, 'base', 'good', 'ahead', lambda: 99), 1)
        self.assertEqual(get(ROOT, 'base', 'broken', 'ahead', lambda: 99), 99)


class CandidatesKindTests(unittest.TestCase):
    def test_candidates_is_kept_under_the_ahead_count_like_trailers(self):
        git = FakeGit(table='head 2 0\n')
        memo = DictMemo()
        get = branch_base_facts.memo_for(ROOT, MAIN, git, memo)
        first = get(ROOT, 'base1', 'head', 'candidates', lambda: 5)
        second = get(ROOT, 'base2', 'head', 'candidates', lambda: self.fail('compute called'))
        self.assertEqual((first, second), (5, 5))
        self.assertEqual(memo.computed, ['candidates'])
        self.assertEqual(get(ROOT, 'base1', 'unknown', 'candidates', lambda: 7), 7)


class EnrichRevParseTests(unittest.TestCase):
    def _run(self, branches, listing):
        calls = []

        def run_git(args, repo_root, timeout=None):
            calls.append(list(args))
            if args[0] == 'for-each-ref':
                return listing
            if args[0] == 'rev-parse':
                return 'fresh' + args[-1].replace('/', '') + '\n'
            raise RuntimeError('no git in this test: ' + ' '.join(args))

        with tempfile.TemporaryDirectory() as qdir:
            branch_verdicts.enrich_branches_with_verdicts(qdir, ROOT, branches, run_git)
        return calls

    def test_rev_parse_skipped_for_listed_and_used_for_unlisted(self):
        listing = ('refs/remotes/origin/agent/a listedSha1\n'
                   'refs/remotes/origin/agent/b listedSha2\n')
        branches = [{'branch': 'agent/a', 'mainBranch': MAIN}, {'branch': 'agent/b', 'mainBranch': MAIN},
                    {'branch': 'agent/zzz', 'mainBranch': MAIN}]
        calls = self._run(branches, listing)
        rev_parses = [c[-1] for c in calls if c[0] == 'rev-parse']
        self.assertEqual(rev_parses, ['origin/agent/zzz'])
        self.assertEqual(branches[0]['headSha'], 'listedSha1')
        self.assertEqual(branches[1]['headSha'], 'listedSha2')
        self.assertEqual(branches[2]['headSha'], 'freshoriginagentzzz')


if __name__ == '__main__':
    unittest.main()
