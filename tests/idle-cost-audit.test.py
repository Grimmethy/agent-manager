"""Attribution test for scripts/idle-cost-audit.py using a fake /proc tree (--proc-root).

A child process whose ancestor cmdline names 'local-worker.sh worker-cloud10' must be
reported under the origin 'local-worker.sh worker-cloud10'. Everything happens under a
temporary directory; HOME is pointed at an empty temp directory and must stay empty.
"""
import json
import os
import subprocess
import sys
import tempfile
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(HERE, '..', 'scripts', 'idle-cost-audit.py')
ORIGIN = 'local-worker.sh worker-cloud10'


def make_proc(root, pid, ppid, argv):
    """Write a fake /proc/<pid>. cmdline is written before stat, because the audit treats a
    process as present only once its stat file exists."""
    d = os.path.join(root, str(pid))
    os.makedirs(d, exist_ok=True)
    with open(os.path.join(d, 'cmdline'), 'wb') as f:
        f.write(b''.join(a.encode() + b'\0' for a in argv))
    with open(os.path.join(d, 'stat'), 'w') as f:
        f.write('%d (proc) S %d ' % (pid, ppid) + ' '.join(['0'] * 20) + '\n')


class LocalWorkerAttributionTest(unittest.TestCase):
    def test_child_of_local_worker_is_reported_under_origin(self):
        with tempfile.TemporaryDirectory() as tmp:
            proc = os.path.join(tmp, 'proc')
            home = os.path.join(tmp, 'home')
            out = os.path.join(tmp, 'result.json')
            os.makedirs(proc)
            os.makedirs(home)
            env = dict(os.environ, HOME=home)
            child = subprocess.Popen(
                [sys.executable, '-I', SCRIPT, '--duration', '1.5', '--interval', '0.05',
                 '--disk', 'nodisk', '--proc-root', proc, '--out', out],
                stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env)
            # Processes present at start are not counted as launches, so the fake tree is
            # populated after the sampler has started.
            time.sleep(0.5)
            make_proc(proc, 2000, 1, ['bash', 'local-worker.sh', 'worker-cloud10'])
            make_proc(proc, 2001, 2000, ['node', 'pool-projects.js'])
            _, stderr = child.communicate(timeout=30)
            self.assertEqual(child.returncode, 0, stderr.decode('utf8', 'replace'))
            with open(out) as f:
                result = json.load(f)
            self.assertIn(ORIGIN, result['launches_per_min_by_origin'])
            self.assertIn('node pool-projects.js',
                          result['launches_per_min_by_script'][ORIGIN])
            self.assertEqual(os.listdir(home), [])


if __name__ == '__main__':
    unittest.main()
