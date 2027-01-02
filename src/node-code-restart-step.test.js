'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { codeRestartStep } = require('./node-code-restart-step');
const { recordApply } = require('./node-code-rollback');

const PREV = 'a'.repeat(40);
const TARGET = 'b'.repeat(40);
const T0 = Date.parse('2026-12-03T12:00:00Z');

function fakes(over = {}) {
  const calls = [];
  const drain = {
    drainStep: (a) => { calls.push('drainStep'); return over.drain || 'none'; },
    finishDrain: (a) => { calls.push('finishDrain'); return over.finish || 'restarted'; },
  };
  const rollback = {
    markRestartDone: () => { calls.push('markRestartDone'); return true; },
    judge: (a) => { calls.push(`judge heartbeatOk=${a.heartbeatOk} reported=${a.reportedSha.slice(0, 1)}`); return { decision: over.judge || 'none' }; },
    restorePrevious: async () => { calls.push('restorePrevious'); return { action: 'restored' }; },
  };
  return { calls, drain, rollback };
}
function setup(over = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'code-restart-step-'));
  const pipelineDir = path.join(dir, 'pipeline');
  fs.mkdirSync(path.join(pipelineDir, 'instances'), { recursive: true });
  const f = fakes(over);
  const opts = { env: { AGENT_MANAGER_CODE_PULL: over.mode || 'on' }, pipelineDir, nodeRepoDir: '/node/repo', heartbeatOk: true, now: () => T0, fs, notify: async () => {}, run: () => `${TARGET}\n`, drain: f.drain, rollback: f.rollback };
  return { dir, pipelineDir, opts, calls: f.calls, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('off, unset, another case, no pipeline dir or no checkout: nothing is called', async () => {
  for (const [mode, drop] of [[undefined], ['off'], ['ON'], ['on', 'pipelineDir'], ['on', 'nodeRepoDir']]) {
    const w = setup();
    const opts = { ...w.opts, env: { AGENT_MANAGER_CODE_PULL: mode } };
    if (drop) delete opts[drop];
    const r = await codeRestartStep(opts);
    assert.deepStrictEqual(w.calls, []);
    assert.strictEqual(r.judge, 'none');
    w.cleanup();
  }
});

test('a drain that is ready finishes the drain and notes the restart on the marker', async () => {
  const w = setup({ drain: 'ready', finish: 'restarted' });
  const r = await codeRestartStep(w.opts);
  assert.deepStrictEqual([r.drain, r.finish], ['ready', 'restarted']);
  assert.ok(w.calls.indexOf('finishDrain') < w.calls.indexOf('markRestartDone'));
  w.cleanup();
});

test('a drain that is waiting, blocked or stuck does not finish and does not mark the restart done while the pending record exists', async () => {
  for (const drain of ['waiting', 'blocked', 'stuck']) {
    const w = setup({ drain });
    fs.writeFileSync(path.join(w.pipelineDir, 'instances', 'code-restart-pending.json'), '{}');
    await codeRestartStep(w.opts);
    assert.ok(!w.calls.includes('finishDrain'));
    assert.ok(!w.calls.includes('markRestartDone'));
    w.cleanup();
  }
});

test('a failed restart leaves the pending record and the marker alone', async () => {
  const w = setup({ drain: 'ready', finish: 'failed' });
  fs.writeFileSync(path.join(w.pipelineDir, 'instances', 'code-restart-pending.json'), '{}');
  const r = await codeRestartStep(w.opts);
  assert.strictEqual(r.finish, 'failed');
  assert.ok(!w.calls.includes('markRestartDone'));
  w.cleanup();
});

test('with no pending restart the marker is marked restart-done, then judged with the heartbeat result and the HEAD sha', async () => {
  const w = setup();
  await codeRestartStep({ ...w.opts, heartbeatOk: false });
  assert.deepStrictEqual(w.calls.slice(-2), ['markRestartDone', 'judge heartbeatOk=false reported=b']);
  w.cleanup();
});

test('a rollback verdict restores the previous sha when on, and only audits the verdict in dry-run', async () => {
  const on = setup({ judge: 'rollback', mode: 'on' });
  assert.strictEqual((await codeRestartStep(on.opts)).restore, 'restored');
  assert.ok(on.calls.includes('restorePrevious'));
  const dry = setup({ judge: 'rollback', mode: 'dry-run' });
  const r = await codeRestartStep(dry.opts);
  assert.strictEqual(r.judge, 'rollback');
  assert.strictEqual(r.restore, 'none');
  assert.ok(!dry.calls.includes('restorePrevious'));
  on.cleanup();
  dry.cleanup();
});

test('an exception is returned as error, never thrown', async () => {
  const w = setup();
  w.opts.run = () => { throw new Error('git exploded'); };
  const r = await codeRestartStep(w.opts);
  assert.strictEqual(r.error, 'git exploded');
  w.cleanup();
});

test('real marker, no restart needed: an update to the target is judged good and the marker is deleted', async () => {
  const w = setup();
  const opts = { ...w.opts };
  delete opts.drain;
  delete opts.rollback;
  recordApply({ pipelineDir: w.pipelineDir, previous: PREV, target: TARGET, now: T0 - 1000 });
  const r = await codeRestartStep(opts);
  assert.strictEqual(r.judge, 'good');
  assert.strictEqual(fs.existsSync(path.join(w.pipelineDir, 'instances', 'code-rollback.json')), false);
  w.cleanup();
});

test('real marker past its deadline and not confirmed: rolled back to the previous sha with the bad sha recorded', async () => {
  const w = setup();
  const opts = { ...w.opts, heartbeatOk: false };
  delete opts.drain;
  delete opts.rollback;
  const gitCalls = [];
  opts.rollbackRun = (cmd, args) => { gitCalls.push(args.join(' ')); return args.includes('status') ? '' : args.includes('rev-parse') ? `${TARGET}\n` : ''; };
  recordApply({ pipelineDir: w.pipelineDir, previous: PREV, target: TARGET, now: T0 - 3600 * 1000 });
  const r = await codeRestartStep(opts);
  assert.strictEqual(r.judge, 'rollback');
  assert.strictEqual(r.restore, 'restored');
  assert.ok(gitCalls.some((c) => c.includes(`reset --hard ${PREV}`)));
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(w.pipelineDir, 'instances', 'code-bad-sha.json'), 'utf8')).target, TARGET);
  w.cleanup();
});

// --- finishing an attempted restart when the drain answers none ---
const { PENDING_FILE } = require('./node-code-restart');

function attemptedRecord(w, extra = {}) {
  fs.writeFileSync(path.join(w.pipelineDir, 'instances', PENDING_FILE), JSON.stringify({ restartAttempted: true, newSha: TARGET, ...extra }));
}

test('an attempted record the drain answers none for is finished once with the checked-out sha when on', async () => {
  const w = setup({ drain: 'none' });
  attemptedRecord(w);
  const seen = [];
  w.opts.drain = { ...w.opts.drain, finishDrain: (a) => { seen.push(a); return 'restarted'; } };
  const r = await codeRestartStep(w.opts);
  assert.strictEqual(seen.length, 1);
  assert.strictEqual(seen[0].checkedOutSha, TARGET);
  assert.strictEqual(r.finish, 'restarted');
  w.cleanup();
});

test('in dry-run an attempted record the drain answers none for is not finished', async () => {
  const w = setup({ drain: 'none', mode: 'dry-run' });
  attemptedRecord(w);
  await codeRestartStep(w.opts);
  assert.ok(!w.calls.includes('finishDrain'));
  w.cleanup();
});

test('none with a record that is not attempted, or with no record, is not finished', async () => {
  const w = setup({ drain: 'none' });
  await codeRestartStep(w.opts);
  fs.writeFileSync(path.join(w.pipelineDir, 'instances', PENDING_FILE), JSON.stringify({ restartAttempted: false, newSha: TARGET }));
  await codeRestartStep(w.opts);
  assert.ok(!w.calls.includes('finishDrain'));
  w.cleanup();
});

test('a finish that fails on none does not mark the restart done', async () => {
  const w = setup({ drain: 'none', finish: 'failed' });
  attemptedRecord(w);
  const r = await codeRestartStep(w.opts);
  assert.strictEqual(r.finish, 'failed');
  assert.ok(!w.calls.includes('markRestartDone'));
  w.cleanup();
});

test('real drain module: an attempted record with no lanes left is finished by one restart call and the pending file is gone', async () => {
  const w = setup();
  delete w.opts.drain;
  const record = { restartAttempted: true, lanesLeft: [], newSha: TARGET, oldSha: PREV, units: true, pipeline: true, matched: { units: [], pipeline: [] }, since: new Date(T0 - 60000).toISOString(), alerted: false };
  fs.writeFileSync(path.join(w.pipelineDir, 'instances', PENDING_FILE), JSON.stringify(record));
  const finishCalls = [];
  w.opts.finishRun = (cmd, args) => { finishCalls.push([cmd, ...args]); return ''; };
  w.opts.env = { AGENT_MANAGER_CODE_PULL: 'on', AGENT_MANAGER_REPO_ROOT: w.dir };
  const r = await codeRestartStep(w.opts);
  assert.strictEqual(r.finish, 'restarted');
  assert.strictEqual(finishCalls.length, 1);
  assert.ok(finishCalls[0][0].endsWith('launch.sh'), finishCalls[0][0]);
  assert.strictEqual(fs.existsSync(path.join(w.pipelineDir, 'instances', PENDING_FILE)), false);
  w.cleanup();
});

test('the source runs only git rev-parse itself and starts no timer', () => {
  const src = fs.readFileSync(path.join(__dirname, 'node-code-restart-step.js'), 'utf8');
  const gitCalls = src.split('\n').filter((line) => /'git'/.test(line) && !/^\s*\/\//.test(line));
  assert.ok(gitCalls.length >= 1);
  for (const line of gitCalls) assert.match(line, /rev-parse/);
  assert.doesNotMatch(src, /setInterval|setTimeout\(|systemctl|--force|reset --hard/);
});
