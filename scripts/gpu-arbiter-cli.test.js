'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const CLI = path.join(__dirname, 'gpu-arbiter-cli.js');

function runCli(args, pipelineDir) {
  return spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      AGENT_MANAGER_REPO_ROOT: pipelineDir,
      AGENT_MANAGER_PIPELINE_DIR: pipelineDir,
      LOCAL_MODEL: 'test-model',
    },
  });
}

function tmpPipeline() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'arb-cli-'));
  fs.mkdirSync(path.join(d, 'instances'), { recursive: true });
  return d;
}

function writeTicket(pipelineDir, model, name, obj) {
  const dir = path.join(pipelineDir, 'instances', '.gpu-tickets.' + model.replace(/[^A-Za-z0-9._-]+/g, '_'));
  fs.mkdirSync(dir, { recursive: true });
  const fp = path.join(dir, name);
  fs.writeFileSync(fp, JSON.stringify(obj));
  return fp;
}

test('cancel-below marks a lower-class ticket cancelRequested', () => {
  const pd = tmpPipeline();
  // a live-pid draft ticket (this test process, so pidAlive() is true and it won't be swept)
  const fp = writeTicket(pd, 'test-model', '0000000000000001.' + process.pid + '.a.json',
    { pid: process.pid, cls: 'draft', taskId: 't1', holding: false });

  const r = runCli(['cancel-below', '--cls', 'interactive'], pd);
  assert.equal(r.status, 0, r.stderr);
  const rows = JSON.parse(r.stdout);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].cls, 'draft');
  assert.equal(rows[0].action, 'cancel-marked');
  assert.equal(JSON.parse(fs.readFileSync(fp, 'utf8')).cancelRequested, true);
});

test('cancel-below leaves an equal/higher class alone', () => {
  const pd = tmpPipeline();
  writeTicket(pd, 'test-model', '0000000000000001.' + process.pid + '.b.json',
    { pid: process.pid, cls: 'interactive', taskId: 'chat', holding: false });
  const r = runCli(['cancel-below', '--cls', 'interactive'], pd);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), []);
});

test('status reports the holder and waiters', () => {
  const pd = tmpPipeline();
  writeTicket(pd, 'test-model', '0000000000000001.' + process.pid + '.h.json',
    { pid: process.pid, cls: 'review', taskId: 'rv', holding: true });
  writeTicket(pd, 'test-model', '0000000000000002.' + process.pid + '.w.json',
    { pid: process.pid, cls: 'draft', taskId: 'w1', holding: false });
  const r = runCli(['status'], pd);
  assert.equal(r.status, 0, r.stderr);
  const st = JSON.parse(r.stdout);
  assert.equal(st.holder.cls, 'review');
  assert.ok(st.waiting.some((w) => w.cls === 'draft' && w.taskId === 'w1'));
});

test('unknown subcommand exits non-zero with a usage line', () => {
  const pd = tmpPipeline();
  const r = runCli(['frobnicate'], pd);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /usage:/);
});

// --- hold (2026-10-18, brain-dump 1902) ----------------------------------------------------
// A long-lived reservation for non-Node callers: a place ticket held on behalf of --pid.

const { spawn } = require('child_process');

const HOLD_KEY = 'ollama-test-host-11434';

function holdTicketsDir(pd, key = HOLD_KEY) {
  return path.join(pd, 'instances', '.gpu-tickets.' + key.replace(/[^A-Za-z0-9._-]+/g, '_'));
}

function cliEnv(pd, extra = {}) {
  return { ...process.env, AGENT_MANAGER_REPO_ROOT: pd, AGENT_MANAGER_PIPELINE_DIR: pd, LOCAL_MODEL: 'test-model', ...extra };
}

// Spawns `hold`; resolves lines as they arrive and the exit code.
function startHold(args, pd) { return startCmd('hold', args, pd, 'ignore'); }
// Spawns `lease` with a stdin pipe the test holds open (closing it is how the caller says the call is over).
function startLease(args, pd, env = {}) { return startCmd('lease', args, pd, 'pipe', env); }
function startCmd(cmd, args, pd, stdin, env = {}) {
  const cp = spawn(process.execPath, [CLI, cmd, ...args], { env: cliEnv(pd, env), stdio: [stdin, 'pipe', 'pipe'] });
  const lines = [];
  let buf = '';
  let err = '';
  const waiters = [];
  cp.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) !== -1) {
      const line = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      lines.push(line);
      for (const w of waiters.splice(0)) w();
    }
  });
  cp.stderr.on('data', (d) => { err += d; });
  const exited = new Promise((res) => cp.on('exit', (code, sig) => res({ code, sig, err })));
  const waitFor = (event, ms = 10000) => new Promise((res, rej) => {
    const deadline = setTimeout(() => rej(new Error(`no '${event}' line within ${ms}ms; got ${JSON.stringify(lines)} stderr=${err}`)), ms);
    const check = () => {
      const hit = lines.find((l) => l.event === event);
      if (hit) { clearTimeout(deadline); res(hit); } else waiters.push(check);
    };
    check();
  });
  return { cp, lines, waitFor, exited };
}

function sleeper() {
  return spawn('sleep', ['60'], { stdio: 'ignore' });
}

function historyLines(pd) {
  const p = path.join(pd, 'instances', 'pipeline-history.log');
  if (!fs.existsSync(p)) return [];
  return fs.readFileSync(p, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

test('hold: takes a review place ticket for --pid, shows in status reserved, releases owner-exited when that pid exits, logs gpu-hold start/release', async () => {
  const pd = tmpPipeline();
  const owner = sleeper();
  const h = startHold(['--key', HOLD_KEY, '--pid', String(owner.pid), '--task', 'job-1'], pd);
  try {
    const held = await h.waitFor('held');
    assert.equal(held.cls, 'review');
    assert.equal(held.ownerPid, owner.pid);
    assert.equal(held.taskId, 'job-1');
    const files = fs.readdirSync(holdTicketsDir(pd)).filter((n) => n.endsWith('.json'));
    assert.equal(files.length, 1);
    const ticket = JSON.parse(fs.readFileSync(path.join(holdTicketsDir(pd), files[0]), 'utf8'));
    assert.equal(ticket.place, true);
    assert.equal(ticket.cls, 'review');
    assert.equal(ticket.ownerPid, owner.pid);
    assert.equal(ticket.pid, h.cp.pid, 'the hold process itself owns the ticket');

    const st = runCli(['status', '--key', HOLD_KEY], pd);
    assert.equal(st.status, 0, st.stderr);
    const parsed = JSON.parse(st.stdout);
    assert.equal(parsed.holder, null);
    assert.deepEqual(parsed.waiting, []);
    assert.equal(parsed.reserved.length, 1);
    assert.equal(parsed.reserved[0].ownerPid, owner.pid);
    assert.equal(parsed.reserved[0].taskId, 'job-1');

    owner.kill('SIGKILL');
    const released = await h.waitFor('released');
    assert.equal(released.reason, 'owner-exited');
    assert.ok(released.heldMs >= 0);
    const ex = await h.exited;
    assert.equal(ex.code, 0, ex.err);
    assert.deepEqual(fs.readdirSync(holdTicketsDir(pd)).filter((n) => n.endsWith('.json')), [], 'ticket removed on release');

    const events = historyLines(pd).filter((e) => e.type === 'gpu-hold');
    assert.deepEqual(events.map((e) => e.event), ['start', 'release']);
    assert.equal(events[1].reason, 'owner-exited');
    assert.equal(events[1].key, HOLD_KEY);
    assert.equal(events[1].ownerPid, owner.pid);
    assert.equal(events[1].taskId, 'job-1');
    assert.equal(typeof events[1].heldMs, 'number');
  } finally {
    owner.kill('SIGKILL');
    h.cp.kill('SIGKILL');
  }
});

test('hold: SIGTERM to the hold process releases with reason signal:SIGTERM', async () => {
  const pd = tmpPipeline();
  const owner = sleeper();
  const h = startHold(['--key', HOLD_KEY, '--pid', String(owner.pid)], pd);
  try {
    await h.waitFor('held');
    h.cp.kill('SIGTERM');
    const released = await h.waitFor('released');
    assert.equal(released.reason, 'signal:SIGTERM');
    assert.equal((await h.exited).code, 0);
    assert.deepEqual(fs.readdirSync(holdTicketsDir(pd)).filter((n) => n.endsWith('.json')), []);
  } finally {
    owner.kill('SIGKILL');
    h.cp.kill('SIGKILL');
  }
});

test('hold: a higher class cancel-below marks the hold and it releases with reason cancelled', async () => {
  const pd = tmpPipeline();
  const owner = sleeper();
  const h = startHold(['--key', HOLD_KEY, '--pid', String(owner.pid)], pd);
  try {
    await h.waitFor('held');
    const r = runCli(['cancel-below', '--key', HOLD_KEY, '--cls', 'interactive'], pd);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout)[0].action, 'cancel-marked');
    const released = await h.waitFor('released');
    assert.equal(released.reason, 'cancelled');
    assert.equal((await h.exited).code, 0);
  } finally {
    owner.kill('SIGKILL');
    h.cp.kill('SIGKILL');
  }
});

test('hold: refuses an unknown --cls, a dead or missing --pid, and no --key/--local -- non-zero exit, no ticket written', () => {
  const pd = tmpPipeline();
  const cases = [
    ['--key', HOLD_KEY, '--pid', String(process.pid), '--cls', 'bogus'],
    ['--key', HOLD_KEY, '--pid', '999999999'],
    ['--key', HOLD_KEY],
    ['--pid', String(process.pid)],
  ];
  for (const args of cases) {
    const r = spawnSync(process.execPath, [CLI, 'hold', ...args], { encoding: 'utf8', env: cliEnv(pd), timeout: 10000 });
    assert.notEqual(r.status, 0, `${args.join(' ')} should be refused`);
    assert.match(r.stderr, /gpu-arbiter-cli hold:/);
  }
  assert.equal(fs.existsSync(holdTicketsDir(pd)), false, 'no ticket dir for the named key');
  assert.deepEqual(fs.readdirSync(path.join(pd, 'instances')).filter((n) => n.startsWith('.gpu-tickets')), [], 'no ticket dir at all');
});

test('hold: a draft-class acquire on the held key times out while the hold is live and succeeds once it is released', async () => {
  const pd = tmpPipeline();
  const owner = sleeper();
  const h = startHold(['--key', HOLD_KEY, '--pid', String(owner.pid)], pd);
  const arbPath = path.join(__dirname, '..', 'src', 'gpu-arbiter.js');
  const inst = path.join(pd, 'instances');
  const tryDraft = () => spawnSync(process.execPath, ['-e', `
    const arb = require(${JSON.stringify(arbPath)});
    try { const g = arb.acquire(${JSON.stringify(inst)}, { cls: 'draft', model: 'm', lockKey: ${JSON.stringify(HOLD_KEY)}, taskId: 'lane-draft' }); g.release(); process.stdout.write('acquired'); }
    catch (e) { process.stdout.write('error:' + e.message); }
  `], { encoding: 'utf8', env: { ...process.env, SINGLE_FLIGHT_LOCK_TIMEOUT_SECS: '1' }, timeout: 15000 });
  try {
    await h.waitFor('held');
    const blocked = tryDraft();
    assert.match(blocked.stdout, /^error:.*timed out waiting to reach the head of the queue/, blocked.stdout + blocked.stderr);
    owner.kill('SIGKILL');
    await h.waitFor('released');
    await h.exited;
    const free = tryDraft();
    assert.equal(free.stdout, 'acquired', free.stdout + free.stderr);
  } finally {
    owner.kill('SIGKILL');
    h.cp.kill('SIGKILL');
  }
});

// --- direct class (FF-1/1a) ---------------------------------------------------------------
// `direct` is rank 4, the lowest priority. Used by the proxy to safely call the arbiter
// without freezing streams or killing the proxy via cancelBelow().

test('cancel-below(audit) marks a direct ticket cancelRequested', () => {
  const pd = tmpPipeline();
  const fp = writeTicket(pd, 'test-model', '0000000000000001.' + process.pid + '.d.json',
    { pid: process.pid, cls: 'direct', taskId: 't-direct', holding: false });

  const r = runCli(['cancel-below', '--cls', 'audit'], pd);
  assert.equal(r.status, 0, r.stderr);
  const rows = JSON.parse(r.stdout);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].cls, 'direct');
  assert.equal(rows[0].action, 'cancel-marked');
  assert.equal(JSON.parse(fs.readFileSync(fp, 'utf8')).cancelRequested, true);
});

test('cancel-below(audit) leaves an audit ticket alone (direct is below audit)', () => {
  const pd = tmpPipeline();
  writeTicket(pd, 'test-model', '0000000000000001.' + process.pid + '.e.json',
    { pid: process.pid, cls: 'audit', taskId: 't-audit', holding: false });
  const r = runCli(['cancel-below', '--cls', 'audit'], pd);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), []);
});

test('status lists a direct ticket in waiting when it is not holding', () => {
  const pd = tmpPipeline();
  writeTicket(pd, 'test-model', '0000000000000001.' + process.pid + '.f.json',
    { pid: process.pid, cls: 'audit', taskId: 't-audit', holding: true });
  writeTicket(pd, 'test-model', '0000000000000002.' + process.pid + '.g.json',
    { pid: process.pid, cls: 'direct', taskId: 't-direct', holding: false });
  const r = runCli(['status'], pd);
  assert.equal(r.status, 0, r.stderr);
  const st = JSON.parse(r.stdout);
  assert.equal(st.holder.cls, 'audit');
  assert.ok(st.waiting.some((w) => w.cls === 'direct' && w.taskId === 't-direct'));
});

test('hold --cls direct is accepted', async () => {
  const pd = tmpPipeline();
  const owner = sleeper();
  const h = startHold(['--key', HOLD_KEY, '--pid', String(owner.pid), '--cls', 'direct'], pd);
  try {
    const held = await h.waitFor('held');
    assert.equal(held.cls, 'direct');
    assert.equal(held.ownerPid, owner.pid);
    const files = fs.readdirSync(holdTicketsDir(pd)).filter((n) => n.endsWith('.json'));
    assert.equal(files.length, 1);
    const ticket = JSON.parse(fs.readFileSync(path.join(holdTicketsDir(pd), files[0]), 'utf8'));
    assert.equal(ticket.cls, 'direct');
    owner.kill('SIGKILL');
    await h.waitFor('released');
    h.cp.kill('SIGKILL');
  } finally {
    owner.kill('SIGKILL');
    h.cp.kill('SIGKILL');
  }
});

test('direct ticket yields to every other class', async () => {
  const pd = tmpPipeline();
  const arbPath = path.join(__dirname, '..', 'src', 'gpu-arbiter.js');
  const inst = path.join(pd, 'instances');
  // Hold an audit-class lock so a direct ticket must wait
  const owner = sleeper();
  const h = startHold(['--key', HOLD_KEY, '--pid', String(owner.pid), '--cls', 'audit'], pd);
  try {
    await h.waitFor('held');
    // Now try to acquire a direct ticket - it should block and time out
    const blocked = spawnSync(process.execPath, ['-e', `
      const arb = require(${JSON.stringify(arbPath)});
      try { const g = arb.acquire(${JSON.stringify(inst)}, { cls: 'direct', model: 'm', lockKey: ${JSON.stringify(HOLD_KEY)}, taskId: 'direct-waiter' }); g.release(); process.stdout.write('acquired'); }
      catch (e) { process.stdout.write('error:' + e.message); }
    `], { encoding: 'utf8', env: { ...process.env, SINGLE_FLIGHT_LOCK_TIMEOUT_SECS: '1' }, timeout: 15000 });
    assert.match(blocked.stdout, /^error:.*timed out waiting to reach the head of the queue/, blocked.stdout + blocked.stderr);
  } finally {
    owner.kill('SIGKILL');
    h.cp.kill('SIGKILL');
  }
});

// ---- lease: one ticket per proxied call, in its own process ----
const leaseTickets = (pd) => { try { return fs.readdirSync(holdTicketsDir(pd)).filter((n) => n.endsWith('.json')); } catch { return []; } };
const leaseEvents = (pd) => historyLines(pd).filter((l) => l.type === 'gpu-lease' || l.event_type === 'gpu-lease' || l.kind === 'gpu-lease' || JSON.stringify(l).includes('gpu-lease'));

test('lease: prints the granted line with waitedMs, holds the model, and closing its stdin releases with reason released and removes the ticket', async () => {
  const pd = tmpPipeline();
  const h = startLease(['--key', HOLD_KEY, '--cls', 'direct', '--model', 'm1', '--task', 'call-1', '--phase', 'chat'], pd);
  try {
    const granted = await h.waitFor('granted');
    assert.deepEqual([granted.key, granted.cls, granted.taskId, granted.phase, granted.pid], [HOLD_KEY, 'direct', 'call-1', 'chat', h.cp.pid]);
    assert.ok(Number.isInteger(granted.waitedMs) && granted.waitedMs >= 0);
    const names = leaseTickets(pd);
    assert.equal(names.length, 1);
    const ticket = JSON.parse(fs.readFileSync(path.join(holdTicketsDir(pd), names[0]), 'utf8'));
    assert.deepEqual([ticket.pid, ticket.cls, ticket.holding, ticket.model, ticket.taskId], [h.cp.pid, 'direct', true, 'm1', 'call-1']);
    const st = JSON.parse(runCli(['status', '--key', HOLD_KEY], pd).stdout);
    assert.equal(st.holder && st.holder.pid, h.cp.pid);
    h.cp.stdin.end();
    const released = await h.waitFor('released');
    assert.equal(released.reason, 'released');
    assert.ok(released.heldMs >= 0);
    assert.equal((await h.exited).code, 0);
    assert.deepEqual(leaseTickets(pd), [], 'ticket removed on release');
    assert.deepEqual(leaseEvents(pd).map((e) => e.event), ['start', 'release']);
  } finally { h.cp.kill('SIGKILL'); }
});

test('lease: --max-hold-ms releases with reason max-hold while stdin is still open', async () => {
  const pd = tmpPipeline();
  const h = startLease(['--key', HOLD_KEY, '--max-hold-ms', '300'], pd);
  try {
    await h.waitFor('granted');
    const released = await h.waitFor('released');
    assert.equal(released.reason, 'max-hold');
    assert.ok(released.heldMs >= 250, `held ${released.heldMs}ms`);
    assert.equal((await h.exited).code, 0);
    assert.deepEqual(leaseTickets(pd), []);
  } finally { h.cp.kill('SIGKILL'); }
});

test('lease: SIGTERM releases with reason signal:SIGTERM and removes the ticket', async () => {
  const pd = tmpPipeline();
  const h = startLease(['--key', HOLD_KEY], pd);
  try {
    await h.waitFor('granted');
    h.cp.kill('SIGTERM');
    assert.equal((await h.waitFor('released')).reason, 'signal:SIGTERM');
    assert.equal((await h.exited).code, 0);
    assert.deepEqual(leaseTickets(pd), []);
  } finally { h.cp.kill('SIGKILL'); }
});

test('lease: a cancel-below from a higher class ends the helper by itself within the grace (reason cancelled, not killed) and the ticket is gone', async () => {
  const pd = tmpPipeline();
  const h = startLease(['--key', HOLD_KEY, '--cls', 'direct'], pd);
  try {
    await h.waitFor('granted');
    // Not spawnSync: this test process is the helper's parent and must stay free to reap it, or the exited helper is a zombie that still counts as alive.
    const r = await new Promise((res) => {
      const cp = spawn(process.execPath, [CLI, 'cancel-below', '--key', HOLD_KEY, '--cls', 'interactive'], { env: cliEnv(pd), stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = ''; cp.stdout.on('data', (d) => { stdout += d; });
      cp.on('exit', (status) => res({ status, stdout }));
    });
    assert.equal(r.status, 0);
    const rows = JSON.parse(r.stdout);
    assert.deepEqual(rows.map((x) => [x.pid, x.cls, x.action]), [[h.cp.pid, 'direct', 'exited']]);   // it let go before the SIGKILL
    assert.equal((await h.waitFor('released')).reason, 'cancelled');
    const ex = await h.exited;
    assert.deepEqual([ex.code, ex.sig], [0, null]);
    assert.deepEqual(leaseTickets(pd), [], 'ticket removed');
  } finally { h.cp.kill('SIGKILL'); }
});

test('lease: a helper killed outright leaves a ticket the next reader sweeps, and a second lease is then granted', async () => {
  const pd = tmpPipeline();
  const h = startLease(['--key', HOLD_KEY], pd);
  await h.waitFor('granted');
  h.cp.kill('SIGKILL');
  await h.exited;
  assert.equal(leaseTickets(pd).length, 1, 'the killed helper could not remove its ticket');
  const h2 = startLease(['--key', HOLD_KEY], pd);
  try {
    await h2.waitFor('granted');
    assert.equal(leaseTickets(pd).length, 1, 'only the new ticket is left');
    h2.cp.stdin.end();
    await h2.exited;
    assert.deepEqual(leaseTickets(pd), []);
  } finally { h2.cp.kill('SIGKILL'); }
});

test('lease: a second lease waits for the first and is granted when the first releases; cancelled while waiting it prints not-granted and exits 3', async () => {
  const pd = tmpPipeline();
  const first = startLease(['--key', HOLD_KEY, '--cls', 'direct', '--task', 'first'], pd);
  let second = null; let third = null;
  try {
    await first.waitFor('granted');
    second = startLease(['--key', HOLD_KEY, '--cls', 'direct', '--task', 'second'], pd);
    await new Promise((r) => setTimeout(r, 700));
    assert.equal(second.lines.length, 0, 'the second helper is still waiting');
    first.cp.stdin.end();
    await first.exited;
    const g = await second.waitFor('granted');
    assert.ok(g.waitedMs >= 500, `waited ${g.waitedMs}ms`);
    third = startLease(['--key', HOLD_KEY, '--cls', 'direct', '--task', 'third'], pd);
    await new Promise((r) => setTimeout(r, 700));
    assert.equal(third.lines.length, 0);
    const waiting = leaseTickets(pd).map((n) => path.join(holdTicketsDir(pd), n)).find((fp) => JSON.parse(fs.readFileSync(fp, 'utf8')).taskId === 'third');
    fs.writeFileSync(waiting, JSON.stringify({ ...JSON.parse(fs.readFileSync(waiting, 'utf8')), cancelRequested: true }));
    const ng = await third.waitFor('not-granted');
    assert.equal(ng.reason, 'cancelled');
    assert.equal((await third.exited).code, 3);
    assert.equal(leaseTickets(pd).length, 1, 'only the holder is left');
  } finally { first.cp.kill('SIGKILL'); if (second) second.cp.kill('SIGKILL'); if (third) third.cp.kill('SIGKILL'); }
});

test('lease: refuses an unknown --cls, a missing --key and a bad --max-hold-ms -- exit 1, no ticket written', () => {
  const pd = tmpPipeline();
  const cases = [
    ['--key', HOLD_KEY, '--cls', 'bogus'],
    ['--cls', 'direct'],
    ['--local'],
    ['--key', HOLD_KEY, '--max-hold-ms', 'soon'],
    ['--key', HOLD_KEY, '--max-hold-ms', '0'],
    ['--key', HOLD_KEY, '--max-hold-ms', '1.5'],
  ];
  for (const args of cases) {
    const r = spawnSync(process.execPath, [CLI, 'lease', ...args], { encoding: 'utf8', env: cliEnv(pd), timeout: 10000, input: '' });
    assert.equal(r.status, 1, `${args.join(' ')} should be refused, got ${r.status} ${r.stdout}`);
    assert.match(r.stderr, /gpu-arbiter-cli lease:/);
    assert.equal(r.stdout, '');
  }
  assert.deepEqual(fs.readdirSync(path.join(pd, 'instances')).filter((n) => n.startsWith('.gpu-tickets')), [], 'no ticket dir at all');
});
