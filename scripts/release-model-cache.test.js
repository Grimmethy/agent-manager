'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SCRIPT = path.join(__dirname, 'release-model-cache.py');

// Loads the module from the path in argv[1], injects processes and a recording release_fn (plus a fixed
// meminfo_fn), runs main, and reports main's stdout on stdout and the recorded release calls on stderr as JSON.
// Nothing here spawns a server, reads a real model, or fadvises a real file.
const CODE = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location('rmc', sys.argv[1])
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
case = json.loads(sys.argv[2])
calls = []
def rel(p):
    calls.append(p)
    if case.get('raise'):
        raise OSError(case['raise'])
rc = m.main(processes=case['processes'], release_fn=rel, meminfo_fn=lambda: 1000 if not calls else 900)
sys.stderr.write(json.dumps(calls))
sys.exit(rc)
`;

function run(processes, extra = {}) {
  const r = spawnSync('python3', ['-I', '-c', CODE, SCRIPT, JSON.stringify({ processes, ...extra })], { encoding: 'utf8' });
  return { status: r.status, stdout: r.stdout, calls: JSON.parse(r.stderr || '[]') };
}

function oneLine(stdout) {
  const lines = stdout.trim().split('\n');
  assert.equal(lines.length, 1, 'expected exactly one output line, got: ' + JSON.stringify(stdout));
  return lines[0];
}

test('llama-server --model path: release called once with that path', () => {
  const r = run([['llama-server', '--model', '/some/path.gguf']]);
  assert.equal(r.status, 0);
  assert.deepEqual(r.calls, ['/some/path.gguf']);
  oneLine(r.stdout);
  assert.ok(!r.stdout.includes('llama-server'), 'stdout must not echo argv');
});

test('no llama-server process: no release call, exit 0, one line, no argv printed', () => {
  const r = run([['node', 'daemon.js', '--flag']]);
  assert.equal(r.status, 0);
  assert.deepEqual(r.calls, []);
  oneLine(r.stdout);
  assert.ok(!r.stdout.includes('daemon.js'), 'stdout must not echo argv');
});

test('release raising OSError: exit 0, one line containing the reason', () => {
  const r = run([['llama-server', '--model', '/some/path.gguf']], { raise: 'boom' });
  assert.equal(r.status, 0);
  const line = oneLine(r.stdout);
  assert.ok(line.includes('boom'), 'line should carry the reason: ' + line);
});
