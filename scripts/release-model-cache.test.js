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

test('launch.sh calls the release helper exactly once, after the pre-warm success printf and before the next else', () => {
  const fs = require('node:fs');
  const lines = fs.readFileSync(path.join(__dirname, 'launch.sh'), 'utf8').split('\n');
  const okIdx = lines.findIndex((l) => l.includes('pre-warm succeeded'));
  assert.ok(okIdx >= 0, 'pre-warm succeeded printf not found');
  const helperIdxs = [];
  lines.forEach((l, i) => { if (l.includes('release-model-cache.py')) helperIdxs.push(i); });
  assert.equal(helperIdxs.length, 1, 'release helper must be called exactly once, got ' + helperIdxs.length);
  const elseIdx = lines.findIndex((l, i) => i > okIdx && /^\s*else\s*$/.test(l));
  assert.ok(elseIdx > okIdx, 'no else after the pre-warm success printf');
  assert.ok(helperIdxs[0] > okIdx && helperIdxs[0] < elseIdx, 'release helper call must sit between the success printf and the next else');
});

test('launch.sh fallback: the release helper line uses || so a failed release still lets the start go on', () => {
  const fs = require('node:fs');
  const lines = fs.readFileSync(path.join(__dirname, 'launch.sh'), 'utf8').split('\n');
  const helper = lines.filter((l) => l.includes('release-model-cache.py'));
  assert.equal(helper.length, 1, 'expected one release helper line, got ' + helper.length);
  assert.match(helper[0], /release-model-cache\.py"\s*\|\|\s*printf\s+'\[launch\] model file cache release did not finish/, 'release helper must fall back with || to the did-not-finish printf: ' + helper[0]);
});
