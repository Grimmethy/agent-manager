'use strict';
// Covers the critical-state path that review-runner.sh hands to review-picker.js.
// The runner resolves the path with critical-state.js _statePath, so the picker reads the same file the writer writes.
// Uses temp dirs only.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const SRC = path.join(__dirname);

function makePipeline() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'review-picker-test-'));
  const pipe = path.join(root, 'pipe');
  const review = path.join(pipe, 'queue', 'review');
  fs.mkdirSync(review, { recursive: true });
  // Two review records: 'aaa-first' is older, 'zzz-critical' is newer and is the critical one.
  fs.writeFileSync(path.join(review, 'aaa-first.json'), JSON.stringify({ id: 'aaa-first' }));
  fs.writeFileSync(path.join(review, 'zzz-critical.json'), JSON.stringify({ id: 'zzz-critical' }));
  const old = new Date(Date.now() - 60000);
  fs.utimesSync(path.join(review, 'aaa-first.json'), old, old);
  return { root, pipe, review };
}

// Same expression review-runner.sh runs to get the slot path.
function resolveSlot(pipe, env) {
  return execFileSync('node', ['-e',
    'process.stdout.write(require(process.argv[1] + "/critical-state.js")._statePath(process.argv[2]))',
    SRC, pipe], { env, encoding: 'utf8' });
}

function runPicker(review, slot) {
  return execFileSync('node', [path.join(SRC, 'review-picker.js'), review, slot, 'proj'],
    { encoding: 'utf8' });
}

function baseEnv() {
  const env = { ...process.env };
  delete env.AGENT_MANAGER_CRITICAL_STATE_DIR;
  return env;
}

function criticalItem(id) {
  return { type: 'task', id, critical: true, setBy: 'operator-ui', setAt: new Date().toISOString() };
}

test('env set to a different folder: picker reads that folder and puts the critical item first', () => {
  const { root, pipe, review } = makePipeline();
  try {
    const shared = path.join(root, 'shared-slot');
    fs.mkdirSync(shared, { recursive: true });
    fs.writeFileSync(path.join(shared, 'critical-state.json'), JSON.stringify({ ...criticalItem('zzz-critical'), items: [criticalItem('zzz-critical')] }));
    // A different, empty instances dir must not be read.
    const instances = path.join(root, 'instances-other');
    fs.mkdirSync(instances, { recursive: true });

    const env = { ...baseEnv(), AGENT_MANAGER_CRITICAL_STATE_DIR: shared, AGENT_MANAGER_INSTANCES_DIR: instances };
    const slot = resolveSlot(pipe, env).trim();
    assert.equal(slot, path.join(shared, 'critical-state.json'));

    const lines = runPicker(review, slot).trim().split('\n');
    assert.equal(lines[0].split('\t')[1], 'zzz-critical.json');
    assert.equal(lines[0].split('\t')[3], 'critical');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('env unset: picker reads the pipeline instances slot', () => {
  const { root, pipe, review } = makePipeline();
  try {
    const instances = path.join(pipe, 'instances');
    fs.mkdirSync(instances, { recursive: true });
    fs.writeFileSync(path.join(instances, 'critical-state.json'), JSON.stringify({ ...criticalItem('zzz-critical'), items: [criticalItem('zzz-critical')] }));

    const slot = resolveSlot(pipe, baseEnv()).trim();
    assert.equal(slot, path.join(instances, 'critical-state.json'));

    const lines = runPicker(review, slot).trim().split('\n');
    assert.equal(lines[0].split('\t')[1], 'zzz-critical.json');
    assert.equal(lines[0].split('\t')[3], 'critical');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// Runs the two real assignment lines from review-runner.sh (slot resolver and picker call)
// under bash, against a temp pipeline. A mutated `||` becomes `&&`, which clears a good
// slot path or a good picker output, so the assertions below catch it.
test('review-runner.sh slot + picker lines keep their output when both commands succeed', () => {
  const runner = fs.readFileSync(path.join(SRC, '..', 'scripts', 'review-runner.sh'), 'utf8').split('\n');
  const slotLine = runner.find((l) => l.trim().startsWith('critical_state_file="$(node'));
  const pickLine = runner.find((l) => l.trim().startsWith('picker_out="$(node'));
  assert.ok(slotLine, 'slot-resolver line not found in review-runner.sh');
  assert.ok(pickLine, 'picker line not found in review-runner.sh');

  const { root, pipe, review } = makePipeline();
  try {
    const instances = path.join(pipe, 'instances');
    fs.mkdirSync(instances, { recursive: true });
    const slotFile = path.join(instances, 'critical-state.json');
    fs.writeFileSync(slotFile, JSON.stringify({ ...criticalItem('zzz-critical'), items: [criticalItem('zzz-critical')] }));

    const script = [
      slotLine.trim(),
      pickLine.trim(),
      'printf "SLOT=%s\\n" "$critical_state_file"',
      'printf "%s" "$picker_out"',
    ].join('\n');
    const out = execFileSync('bash', ['-c', script], {
      env: { ...baseEnv(), PACKAGE_SRC_DIR: SRC, PIPELINE_DIR: pipe, LOG_FILE: path.join(root, 'runner.log'), review_dir: review },
      encoding: 'utf8',
    });

    const [slotOut, ...rest] = out.split('\n');
    assert.equal(slotOut, `SLOT=${slotFile}`);
    const body = rest.join('\n').trim();
    assert.ok(body.length > 0, 'picker output must be kept after a successful run');
    const first = body.split('\n')[0].split('\t');
    assert.equal(first[1], 'zzz-critical.json');
    assert.equal(first[3], 'critical');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
