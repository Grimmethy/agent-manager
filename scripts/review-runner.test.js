'use strict';
// Tests scripts/review-runner.sh's TERM/INT handling. A stop requested while a review is in flight must still let
// that review's approve/block move happen; the daemon then leaves instead of taking more work.
// The script derives its queue/, instances/ and src/ dirs from its own location, so the test copies scripts/ and src/
// into a fresh temp root and runs the copy there. The review call is a stub review-task.js in that copied src/.
// The only pid signalled is the spawned script's own.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const REPO = path.resolve(__dirname, '..');

// Stub review-task.js: announces that the review started, waits so a TERM lands mid-review, then prints the verdict.
const STUB = `'use strict';
const fs = require('fs');
fs.writeFileSync(process.env.REVIEW_STUB_MARKER, 'started');
setTimeout(() => {
  process.stdout.write(JSON.stringify({ succeeded: true, verdict: process.env.REVIEW_STUB_VERDICT, reasons: ['stub verdict'] }));
}, 1500);
`;

function waitFor(predicate, ms, label) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      if (predicate()) return resolve();
      if (Date.now() - started > ms) return reject(new Error(`timed out waiting for ${label}`));
      setTimeout(tick, 50);
    };
    tick();
  });
}

async function runWithTermDuringReview(verdict) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'review-runner-test-'));
  const queue = path.join(root, 'queue');
  for (const d of ['review', 'blocked', 'approved', 'done']) fs.mkdirSync(path.join(queue, d), { recursive: true });
  const taskId = `stop-during-review-${verdict}`;
  fs.writeFileSync(path.join(queue, 'review', `${taskId}.json`),
    JSON.stringify({ id: taskId, title: 'stop during review', status: 'needs-review', history: [] }));

  fs.cpSync(path.join(REPO, 'scripts'), path.join(root, 'scripts'), { recursive: true });
  fs.cpSync(path.join(REPO, 'src'), path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'review-task.js'), STUB);
  const marker = path.join(root, 'review-started');

  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (k.startsWith('AGENT_MANAGER_') || k === 'QUEUE_DIR' || k === 'PIPELINE_DIR' || k === 'INSTANCES_DIR') delete env[k];
  }
  Object.assign(env, {
    LOG_DIR: root,
    HOME_LOGS: root,
    AGENT_MANAGER_POOL_BORROW: 'false',
    OLLAMA_URL: 'http://127.0.0.1:9',
    MODEL_URL: 'http://127.0.0.1:9',
    ORC_TICK_SECS: '1',
    REVIEW_STUB_MARKER: marker,
    REVIEW_STUB_VERDICT: verdict,
  });
  const script = path.join(root, 'scripts', 'review-runner.sh');
  const child = spawn('bash', [script, `review-stop-test-${verdict}`], { cwd: root, env, stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  try {
    await waitFor(() => fs.existsSync(marker), 30000, 'the stub review to start');
    child.kill('SIGTERM'); // the spawned script only; no other pid is signalled
    const exited = new Promise((resolve) => child.on('exit', resolve));
    const guard = setTimeout(() => child.kill('SIGKILL'), 60000);
    await exited;
    clearTimeout(guard);
    return { root, queue, taskId, stderr };
  } catch (err) {
    child.kill('SIGKILL');
    throw new Error(`${err.message}\nstderr:\n${stderr}`);
  }
}

for (const verdict of ['blocked', 'approved']) {
  test(`a TERM during a stub review still moves the task (verdict ${verdict})`, async () => {
    const { root, queue, taskId, stderr } = await runWithTermDuringReview(verdict);
    try {
      assert.ok(fs.existsSync(path.join(queue, verdict, `${taskId}.json`)),
        `expected ${taskId}.json in ${verdict}/; stderr:\n${stderr}`);
      assert.ok(!fs.existsSync(path.join(queue, 'review', `${taskId}.json`)),
        'the task must not remain in review/');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}
