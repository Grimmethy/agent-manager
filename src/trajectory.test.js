'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// Tests for trajectory.js (brain-dump 1892 part 1): build/cap, best-effort write and its off
// switch, age-based prune with its hourly marker, and the list/read/CLI side.

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const path = require('path');
const fs = require('fs');
const zlib = require('zlib');
const { execFileSync } = require('child_process');
const tj = require('./trajectory.js');

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function withEnv(name, value, fn) {
  const prev = process.env[name];
  if (value === undefined) delete process.env[name]; else process.env[name] = value;
  try { return fn(); } finally { if (prev === undefined) delete process.env[name]; else process.env[name] = prev; }
}

const sample = () => tj.buildTrajectory({
  meta: { taskId: 'task/one', stage: 'agentic-write', source: 'manual', lane: 'worker-3090', model: 'm', startedMs: Date.parse('2026-10-18T10:00:00Z'), endedMs: Date.parse('2026-10-18T10:01:30Z') },
  messages: [
    { role: 'system', content: 'you are an agent' },
    { role: 'assistant', content: '', thinking: 'hmm', tool_calls: [{ function: { name: 'edit_file', arguments: { path: 'a.txt', find: 'x', replace: 'y' } } }] },
    { role: 'tool', content: JSON.stringify({ path: 'a.txt', edited: true }) },
    { role: 'assistant', content: 'done' },
  ],
  turns: [{ turn: 0, endClass: 'tool-calls' }, { turn: 1, endClass: 'stop' }],
  result: { response: 'done', turnsUsed: 2, prompt_eval_count: 120, eval_count: 9 },
});

test('buildTrajectory keeps meta, turns, tool-call arguments and the result summary', () => {
  const t = sample();
  assert.equal(t.version, 1);
  assert.equal(t.taskId, 'task/one');
  assert.equal(t.durationMs, 90000);
  assert.equal(t.turns.length, 2);
  assert.equal(t.messages[1].tool_calls[0].name, 'edit_file');
  assert.deepEqual(JSON.parse(t.messages[1].tool_calls[0].arguments), { path: 'a.txt', find: 'x', replace: 'y' });
  assert.equal(t.messages[1].thinkingChars, 3);
  assert.equal(t.messages.length, 4, 'the final reply is already the last message: not appended twice');
  assert.deepEqual(t.result, { responseChars: 4, turnsUsed: 2, forcedSummary: false, forcedSummaryReason: null, toolsDisabled: false, promptEvalCount: 120, evalCount: 9 });
});

test('over-long message content and tool-call arguments are cut with a marker', () => {
  const big = 'z'.repeat(tj.MAX_MESSAGE_CHARS + 500);
  const m = tj.capMessage({ role: 'tool', content: big });
  assert.equal(m.content.length < big.length, true);
  assert.match(m.content, /\[trajectory: truncated 500 more chars\]$/);
  const c = tj.capMessage({ role: 'assistant', content: '', tool_calls: [{ function: { name: 'write_file', arguments: { content: big } } }] });
  assert.match(c.tool_calls[0].arguments, /\[trajectory: truncated \d+ more chars\]$/);
  assert.equal(tj.capMessage({ role: 'user', content: 'short' }).content, 'short');
});

test('writeTrajectory writes a gzip JSON under instances/trajectories/<taskId>/, readable back; list and CLI see it', () => {
  const pd = tmpDir('traj-write-');
  const fp = withEnv('AGENT_MANAGER_TRAJECTORY', undefined, () => tj.writeTrajectory(pd, sample()));
  assert.ok(fp && fp.endsWith('.json.gz'));
  assert.equal(path.dirname(fp), path.join(pd, 'instances', 'trajectories', 'task_one'));
  assert.equal(JSON.parse(zlib.gunzipSync(fs.readFileSync(fp)).toString()).stage, 'agentic-write');
  assert.equal(tj.readTrajectory(fp).messages.length, 4);
  const rows = tj.listTrajectories(pd, 'task/one');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].stage, 'agentic-write');
  assert.equal(rows[0].startedAt, '20261018T100000Z');
  const env = { ...process.env, AGENT_MANAGER_PIPELINE_DIR: pd };
  const list = JSON.parse(execFileSync(process.execPath, [path.join(__dirname, 'trajectory.js'), 'list', 'task/one', '--json'], { env, encoding: 'utf8' }));
  assert.equal(list[0].file, fp);
  const shown = execFileSync(process.execPath, [path.join(__dirname, 'trajectory.js'), 'show', fp], { env, encoding: 'utf8' });
  assert.match(shown, /task\/one agentic-write worker-3090/);
  assert.match(shown, /-> edit_file/);
});

test('AGENT_MANAGER_TRAJECTORY=off (or 0/false) writes nothing', () => {
  for (const v of ['off', 'OFF', '0', 'false']) {
    const pd = tmpDir('traj-off-');
    assert.equal(withEnv('AGENT_MANAGER_TRAJECTORY', v, () => tj.writeTrajectory(pd, sample())), null, v);
    assert.equal(fs.existsSync(path.join(pd, 'instances', 'trajectories')), false, v);
  }
});

test('writeTrajectory never throws on an unwritable pipeline dir or a missing one', () => {
  const pd = tmpDir('traj-bad-');
  fs.writeFileSync(path.join(pd, 'blocker'), 'file');
  assert.equal(tj.writeTrajectory(path.join(pd, 'blocker', 'x'), sample()), null);
  assert.equal(tj.writeTrajectory(null, sample()), null);
});

test('pruneTrajectories removes files past retention and empty task dirs; maybePrune runs at most once per interval', () => {
  const pd = tmpDir('traj-prune-');
  const newFp = tj.writeTrajectory(pd, { ...sample(), taskId: 'new-task' });
  const now = Date.now();
  const oldDir = path.join(pd, 'instances', 'trajectories', 'old-task');
  fs.mkdirSync(oldDir, { recursive: true });
  const oldFp = path.join(oldDir, `${stampAt(now - (tj.DEFAULT_RETENTION_DAYS + 1) * 86400000)}-agentic-write-1.json.gz`);
  fs.writeFileSync(oldFp, zlib.gzipSync(Buffer.from('{}')));
  assert.equal(tj.pruneTrajectories(pd, { now }), 1);
  assert.equal(fs.existsSync(oldFp), false);
  assert.equal(fs.existsSync(path.dirname(oldFp)), false, 'empty task dir removed');
  assert.equal(fs.existsSync(newFp), true);

  // The first writes above already pruned once and touched the marker: within the interval it does not run again.
  assert.equal(tj.maybePrune(pd, now), false);
  assert.equal(tj.maybePrune(pd, now + tj.PRUNE_INTERVAL_MS + 1000), true);
});

test('maybePrune runs at most once a day: a call within 24 hours returns false and removes nothing', () => {
  const pd = tmpDir('traj-throttle-');
  const now = Date.now();
  const dir = path.join(pd, 'instances', 'trajectories', 'task-t');
  fs.mkdirSync(dir, { recursive: true });
  assert.equal(tj.maybePrune(pd, now), true, 'first call runs and writes the marker');
  const old = path.join(dir, `${stampAt(now - 400 * 86400000)}-agentic-write-4.json.gz`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(old, 'x');
  assert.equal(tj.maybePrune(pd, now + 23 * 3600000), false, 'within 24 hours: no run');
  assert.equal(fs.existsSync(old), true, 'nothing removed within 24 hours');
  assert.equal(tj.maybePrune(pd, now + 25 * 3600000), true, 'after 24 hours: runs');
  assert.equal(fs.existsSync(old), false, 'expired file removed after the interval');
});

test('buildTrajectory appends the final response when the loop returned it without pushing it onto messages', () => {
  const t = tj.buildTrajectory({ messages: [{ role: 'system', content: 's' }, { role: 'tool', content: '{}' }], result: { response: 'final answer' } });
  assert.deepEqual(t.messages[t.messages.length - 1], { role: 'assistant', final: true, content: 'final answer' });
});

const stampAt = (ms) => new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');

test('pruning judges by the name date: keeps a 364-day-old file and removes a 366-day-old one, ignoring file mtime', () => {
  const pd = tmpDir('traj-name-');
  const now = Date.parse('2026-12-28T00:00:00Z');
  const dir = path.join(pd, 'instances', 'trajectories', 'task-n');
  fs.mkdirSync(dir, { recursive: true });
  const keep = path.join(dir, `${stampAt(now - 364 * 86400000)}-agentic-write-1.json.gz`);
  const drop = path.join(dir, `${stampAt(now - 366 * 86400000)}-agentic-write-2.json.gz`);
  for (const f of [keep, drop]) { fs.writeFileSync(f, 'x'); fs.utimesSync(f, new Date(now), new Date(now)); }
  withEnv('AGENT_MANAGER_TRAJECTORY_RETENTION_DAYS', undefined, () => tj.pruneTrajectories(pd, { now }));
  assert.equal(fs.existsSync(keep), true);
  assert.equal(fs.existsSync(drop), false);
});

test('AGENT_MANAGER_TRAJECTORY_RETENTION_DAYS overrides the default in both directions', () => {
  const pd = tmpDir('traj-env-');
  const now = Date.parse('2026-12-28T00:00:00Z');
  const dir = path.join(pd, 'instances', 'trajectories', 'task-e');
  fs.mkdirSync(dir, { recursive: true });
  const at = (d) => path.join(dir, `${stampAt(now - d * 86400000)}-agentic-write-${d}.json.gz`);
  const f20 = at(20);
  const f40 = at(40);
  fs.writeFileSync(f20, 'x');
  fs.writeFileSync(f40, 'x');
  withEnv('AGENT_MANAGER_TRAJECTORY_RETENTION_DAYS', '30', () => tj.pruneTrajectories(pd, { now }));
  assert.equal(fs.existsSync(f20), true, '20 days old kept under a 30-day window');
  assert.equal(fs.existsSync(f40), false, '40 days old removed under a 30-day window');
  fs.writeFileSync(f40, 'x');
  withEnv('AGENT_MANAGER_TRAJECTORY_RETENTION_DAYS', '60', () => tj.pruneTrajectories(pd, { now }));
  assert.equal(fs.existsSync(f40), true, '40 days old kept under a 60-day window');
});

test('pruning makes no fs.statSync call for a dated file, and judges an undated file by its own mtime without throwing', () => {
  const pd = tmpDir('traj-stat-');
  const now = Date.parse('2026-12-28T00:00:00Z');
  const dir = path.join(pd, 'instances', 'trajectories', 'task-s');
  fs.mkdirSync(dir, { recursive: true });
  const dated = path.join(dir, `${stampAt(now - 10 * 86400000)}-agentic-write-3.json.gz`);
  const undated = path.join(dir, 'undated-run.json.gz');
  fs.writeFileSync(dated, 'x');
  fs.writeFileSync(undated, 'x');
  const old = new Date(now - 400 * 86400000);
  fs.utimesSync(undated, old, old);
  const orig = fs.statSync;
  const seen = [];
  fs.statSync = function (p, ...rest) { seen.push(String(p)); return orig.call(fs, p, ...rest); };
  let removed;
  try { removed = tj.pruneTrajectories(pd, { now }); } finally { fs.statSync = orig; }
  assert.equal(seen.includes(dated), false, 'dated file: no statSync call');
  assert.equal(seen.includes(undated), true, 'undated file: statSync used');
  assert.equal(removed, 1);
  assert.equal(fs.existsSync(undated), false);
  assert.equal(fs.existsSync(dated), true);
});
