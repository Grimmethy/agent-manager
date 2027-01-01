'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// Tests for trajectory.js (brain-dump 1892 part 1): build/capture, best-effort write and its off
// switch, age-based prune with its hourly marker, and the list/read/CLI side.

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const path = require('path');
const fs = require('fs');
const zlib = require('zlib');
const { execFileSync, spawnSync } = require('child_process');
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
    { role: 'assistant', content: '', thinking: 'hmm', tool_calls: [{ id: 'call_1', function: { name: 'edit_file', arguments: { path: 'a.txt', find: 'x', replace: 'y' } } }] },
    { role: 'tool', content: JSON.stringify({ path: 'a.txt', edited: true }) },
    { role: 'assistant', content: 'done' },
  ],
  turns: [{ turn: 0, endClass: 'tool-calls' }, { turn: 1, endClass: 'stop' }],
  result: { response: 'done', turnsUsed: 2, prompt_eval_count: 120, eval_count: 9 },
});

test('buildTrajectory keeps meta, turns, tool-call arguments and the result summary', () => {
  const t = sample();
  assert.equal(t.version, 2);
  assert.equal(t.taskId, 'task/one');
  assert.equal(t.durationMs, 90000);
  assert.equal(t.turns.length, 2);
  assert.equal(t.messages[1].tool_calls[0].name, 'edit_file');
  assert.deepEqual(JSON.parse(t.messages[1].tool_calls[0].arguments), { path: 'a.txt', find: 'x', replace: 'y' });
  assert.equal(t.messages[1].thinkingChars, 3);
  assert.equal(t.messages[1].thinking, 'hmm', 'reasoning text is kept, not only its length');
  assert.equal(t.messages[1].tool_calls[0].id, 'call_1', 'tool-call id is kept');
  assert.equal(t.messages.length, 4, 'the final reply is already the last message: not appended twice');
  assert.deepEqual(t.result, { responseChars: 4, turnsUsed: 2, forcedSummary: false, forcedSummaryReason: null, toolsDisabled: false, promptEvalCount: 120, evalCount: 9 });
});

test('a 50,000-character message and tool-call arguments are stored and read back whole', () => {
  const pd = tmpDir('traj-whole-');
  const big = 'q'.repeat(50000);
  const built = tj.buildTrajectory({
    meta: { taskId: 'task-big', stage: 'agentic-write', startedMs: Date.parse('2026-12-28T10:00:00Z'), endedMs: Date.parse('2026-12-28T10:00:01Z') },
    messages: [
      { role: 'user', content: big },
      { role: 'assistant', content: '', tool_calls: [{ id: 'call_big', function: { name: 'write_file', arguments: { path: 'b.txt', content: big } } }] },
    ],
  });
  const fp = withEnv('AGENT_MANAGER_TRAJECTORY', undefined, () => tj.writeTrajectory(pd, built));
  assert.ok(fp);
  const t = tj.readTrajectory(fp);
  assert.equal(t.messages[0].content, big);
  assert.equal(t.messages[0].content.length, 50000);
  assert.equal(JSON.parse(t.messages[1].tool_calls[0].arguments).content, big);
  assert.equal(t.messages[1].tool_calls[0].id, 'call_big');
  assert.equal(tj.capMessage({ role: 'tool', content: big }).content, big);
});

test('a tool list given in meta.tools is stored with complete true; without one tools is null and complete false', () => {
  const pd = tmpDir('traj-tools-');
  const tools = [{ type: 'function', function: { name: 'edit_file' } }];
  const withTools = tj.buildTrajectory({
    meta: { taskId: 'task-tools', stage: 'with', tools },
    messages: [{ role: 'user', content: 'hi' }],
  });
  const r1 = tj.readTrajectory(withEnv('AGENT_MANAGER_TRAJECTORY', undefined, () => tj.writeTrajectory(pd, withTools)));
  assert.deepEqual(r1.tools, tools);
  assert.equal(r1.complete, true);

  const noTools = tj.buildTrajectory({
    meta: { taskId: 'task-tools', stage: 'without' },
    messages: [{ role: 'user', content: 'hi' }],
  });
  const r2 = tj.readTrajectory(withEnv('AGENT_MANAGER_TRAJECTORY', undefined, () => tj.writeTrajectory(pd, noTools)));
  assert.equal(r2.tools, null);
  assert.equal(r2.complete, false);
});

test('a tool call with no id, or a null id, is built with no id key; a real id is kept; a null tool-call entry does not throw', () => {
  const t = tj.buildTrajectory({
    meta: { taskId: 'task-noid', stage: 'agentic-write' },
    messages: [
      { role: 'assistant', content: '', tool_calls: [
        { function: { name: 'edit_file', arguments: { path: 'a.txt' } } },
        { id: null, function: { name: 'read_file', arguments: { path: 'b.txt' } } },
        { id: 'call_real', function: { name: 'list_directory', arguments: {} } },
      ] },
      { role: 'assistant', content: '', tool_calls: [null] },
    ],
  });
  const [noId, nullId, real] = t.messages[0].tool_calls;
  assert.deepStrictEqual(noId, { name: 'edit_file', arguments: '{"path":"a.txt"}' });
  assert.equal('id' in noId, false, 'missing id: no id key at all');
  assert.deepStrictEqual(nullId, { name: 'read_file', arguments: '{"path":"b.txt"}' });
  assert.equal('id' in nullId, false, 'null id: no id key at all');
  assert.deepStrictEqual(real, { id: 'call_real', name: 'list_directory', arguments: '{}' });
  assert.deepStrictEqual(t.messages[1].tool_calls[0], { name: 'unknown', arguments: '{}' });
});

test('a version-1 recording (no tools, complete or thinking fields) still loads with its messages intact', () => {
  const pd = tmpDir('traj-v1-');
  const dir = path.join(pd, 'instances', 'trajectories', 'task-v1');
  fs.mkdirSync(dir, { recursive: true });
  const legacy = {
    version: 1, taskId: 'task-v1', stage: 'agentic-write', startedAt: '2026-10-18T10:00:00.000Z',
    turns: [], result: {},
    messages: [{ role: 'assistant', content: 'old text', thinkingChars: 3, tool_calls: [{ name: 'edit_file', arguments: '{}' }] }],
  };
  const fp = path.join(dir, '20261018T100000Z-agentic-write-1.json.gz');
  fs.writeFileSync(fp, zlib.gzipSync(Buffer.from(JSON.stringify(legacy))));
  const t = tj.readTrajectory(fp);
  assert.equal(t.version, 1);
  assert.equal(t.messages[0].content, 'old text');
  assert.equal(t.messages[0].tool_calls[0].name, 'edit_file');
  assert.equal(t.messages[0].thinking, undefined);
  assert.equal(t.complete, undefined);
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

test('listTrajectories falls back to the _no-task folder for an empty, null or undefined task id', () => {
  const pd = tmpDir('traj-fallback-seg-');
  const dir = path.join(pd, 'instances', 'trajectories', '_no-task');
  fs.mkdirSync(dir, { recursive: true });
  const fp = path.join(dir, `${stampAt(Date.parse('2026-12-28T00:00:00Z'))}-agentic-write-1.json.gz`);
  fs.writeFileSync(fp, 'x');
  for (const id of ['', null, undefined]) {
    const rows = tj.listTrajectories(pd, id);
    assert.equal(rows.length, 1, String(id));
    assert.equal(rows[0].file, fp, String(id));
  }
});

// retentionDays() is not exported, so these check the window through pruneTrajectories' observable effect.
test('a positive AGENT_MANAGER_TRAJECTORY_RETENTION_DAYS sets the exact window: 30 keeps 29 days and removes 31; 1 removes 2 days', () => {
  const now = Date.parse('2026-12-28T00:00:00Z');
  const pd = tmpDir('traj-window-');
  const dir = path.join(pd, 'instances', 'trajectories', 'task-w');
  fs.mkdirSync(dir, { recursive: true });
  const at = (d) => path.join(dir, `${stampAt(now - d * 86400000)}-agentic-write-${d}.json.gz`);
  const f29 = at(29);
  const f31 = at(31);
  fs.writeFileSync(f29, 'x');
  fs.writeFileSync(f31, 'x');
  withEnv('AGENT_MANAGER_TRAJECTORY_RETENTION_DAYS', '30', () => tj.pruneTrajectories(pd, { now }));
  assert.equal(fs.existsSync(f29), true, '29 days old kept under a 30-day window');
  assert.equal(fs.existsSync(f31), false, '31 days old removed under a 30-day window');

  const pd2 = tmpDir('traj-window1-');
  const dir2 = path.join(pd2, 'instances', 'trajectories', 'task-w1');
  fs.mkdirSync(dir2, { recursive: true });
  const two = path.join(dir2, `${stampAt(now - 2 * 86400000)}-agentic-write-2.json.gz`);
  fs.writeFileSync(two, 'x');
  withEnv('AGENT_MANAGER_TRAJECTORY_RETENTION_DAYS', '1', () => tj.pruneTrajectories(pd2, { now }));
  assert.equal(fs.existsSync(two), false, '2 days old removed under a 1-day window');
});

test('an unset, zero, negative or non-numeric retention value falls back to 365 days', () => {
  const now = Date.parse('2026-12-28T00:00:00Z');
  for (const v of [undefined, '0', '-5', 'abc']) {
    const pd = tmpDir('traj-fallback-');
    const dir = path.join(pd, 'instances', 'trajectories', 'task-f');
    fs.mkdirSync(dir, { recursive: true });
    const keep = path.join(dir, `${stampAt(now - 364 * 86400000)}-agentic-write-1.json.gz`);
    const drop = path.join(dir, `${stampAt(now - 366 * 86400000)}-agentic-write-2.json.gz`);
    fs.writeFileSync(keep, 'x');
    fs.writeFileSync(drop, 'x');
    withEnv('AGENT_MANAGER_TRAJECTORY_RETENTION_DAYS', v, () => tj.pruneTrajectories(pd, { now }));
    assert.equal(fs.existsSync(keep), true, `364 days kept with ${v}`);
    assert.equal(fs.existsSync(drop), false, `366 days removed with ${v}`);
  }
});

test('isTrajectoryEnabled: unset, on, yes and 1 enable; off, OFF, 0, false, FALSE and padded 0 disable', () => {
  for (const v of [undefined, 'on', 'yes', '1']) {
    assert.equal(withEnv('AGENT_MANAGER_TRAJECTORY', v, () => tj.isTrajectoryEnabled()), true, String(v));
  }
  for (const v of ['off', 'OFF', '0', 'false', 'FALSE', ' 0 ']) {
    assert.equal(withEnv('AGENT_MANAGER_TRAJECTORY', v, () => tj.isTrajectoryEnabled()), false, JSON.stringify(v));
  }
});

test('safeSegment (seen via the task directory name): unsafe characters become underscores and a 200-character id is cut to 160', () => {
  const pd = tmpDir('traj-seg-');
  const fpA = withEnv('AGENT_MANAGER_TRAJECTORY', undefined, () => tj.writeTrajectory(pd, { ...sample(), taskId: 'a b:c' }));
  assert.equal(path.basename(path.dirname(fpA)), 'a_b_c');
  const fpB = withEnv('AGENT_MANAGER_TRAJECTORY', undefined, () => tj.writeTrajectory(pd, { ...sample(), taskId: 'x'.repeat(200) }));
  assert.equal(path.basename(path.dirname(fpB)).length, 160);
});

test('capMessage defaults: no thinking, thinkingChars, tool_calls or final keys unless given; a nameless tool call is named unknown', () => {
  const plain = tj.capMessage({ role: 'assistant', content: 'x' });
  assert.equal('thinking' in plain, false);
  assert.equal('thinkingChars' in plain, false);
  assert.equal('tool_calls' in plain, false);
  assert.equal('final' in plain, false);
  const emptyCalls = tj.capMessage({ role: 'assistant', content: 'x', tool_calls: [] });
  assert.equal('tool_calls' in emptyCalls, false);
  const falseFinal = tj.capMessage({ role: 'assistant', content: 'x', final: false });
  assert.equal('final' in falseFinal, false);
  const nameless = tj.capMessage({ role: 'assistant', content: '', tool_calls: [{ id: 'c', function: {} }] });
  assert.equal(nameless.tool_calls[0].name, 'unknown');
});

test('capMessage: a non-object passes through; absent, non-string or non-array fields are not added', () => {
  assert.equal(tj.capMessage(null), null);
  assert.equal(tj.capMessage(undefined), undefined);
  assert.equal(tj.capMessage('plain'), 'plain');
  assert.equal('content' in tj.capMessage({ role: 'assistant' }), false);
  const numThinking = tj.capMessage({ role: 'assistant', content: 'x', thinking: 5 });
  assert.equal('thinking' in numThinking, false);
  assert.equal('thinkingChars' in numThinking, false);
  assert.equal('tool_calls' in tj.capMessage({ role: 'assistant', content: 'x', tool_calls: null }), false);
  assert.equal(tj.capMessage({ role: 'tool', tool_call_id: 'call_9', content: '{}' }).tool_call_id, 'call_9');
  const raw = tj.capMessage({ role: 'assistant', content: '', tool_calls: [{ function: { name: 'read_file', arguments: 'raw text' } }] }).tool_calls[0];
  assert.equal(raw.arguments, 'raw text', 'string arguments are kept as given');
  assert.equal('id' in raw, false, 'no id key when the call has none');
  const noArgs = tj.capMessage({ role: 'assistant', content: '', tool_calls: [{ id: 'c2', function: { name: 'list_directory' } }] }).tool_calls[0];
  assert.equal(noArgs.arguments, '{}', 'missing arguments serialize to an empty object');
});

test('buildTrajectory with no arguments gives null metadata, empty lists and a timestamp window of now', () => {
  const before = Date.now();
  const t = tj.buildTrajectory({});
  const after = Date.now();
  for (const k of ['taskId', 'stage', 'source', 'lane', 'model']) assert.equal(t[k], null, k);
  assert.equal(t.complete, false);
  assert.equal(t.tools, null);
  assert.deepEqual(t.turns, []);
  assert.deepEqual(t.messages, []);
  assert.deepEqual(t.result, { responseChars: null, turnsUsed: null, forcedSummary: false, forcedSummaryReason: null, toolsDisabled: false, promptEvalCount: null, evalCount: null });
  const start = Date.parse(t.startedAt);
  const end = Date.parse(t.endedAt);
  assert.ok(start >= before && start <= after, 'startedAt defaults to now');
  assert.ok(end >= start && end <= after, 'endedAt defaults to now');
  assert.equal(t.durationMs, end - start);
});

test('buildTrajectory keeps zero counts and forced-summary fields, and does not change the caller arrays', () => {
  const messages = [{ role: 'user', content: 'go' }];
  const turns = [{ turn: 0, endClass: 'stop' }];
  const tools = [{ type: 'function', function: { name: 'read_file' } }];
  const t = tj.buildTrajectory({
    meta: { tools },
    messages,
    turns,
    result: { response: 'ok', turnsUsed: 0, forcedSummary: true, forcedSummaryReason: 'budget', toolsDisabled: true, prompt_eval_count: 0, eval_count: 0 },
  });
  assert.equal(t.result.turnsUsed, 0);
  assert.equal(t.result.promptEvalCount, 0);
  assert.equal(t.result.evalCount, 0);
  assert.equal(t.result.forcedSummary, true);
  assert.equal(t.result.forcedSummaryReason, 'budget');
  assert.equal(t.result.toolsDisabled, true);
  assert.equal(messages.length, 1, 'the caller messages array is not appended to');
  assert.equal(turns.length, 1);
  assert.notEqual(t.tools, tools, 'tools is a copy');
  assert.deepEqual(t.tools, tools);
  assert.equal(t.messages.length, 2, 'the final reply is appended');
  assert.equal(t.messages[1].final, true);
});

test('buildTrajectory final-response rule: no or empty response adds nothing; a user turn with the same text does not block the append', () => {
  const none = tj.buildTrajectory({ messages: [{ role: 'user', content: 'x' }], result: {} });
  assert.equal(none.messages.length, 1);
  assert.equal(none.result.responseChars, null);
  const empty = tj.buildTrajectory({ messages: [{ role: 'user', content: 'x' }], result: { response: '' } });
  assert.equal(empty.messages.length, 1, 'an empty response is not appended');
  assert.equal(empty.result.responseChars, 0);
  const sameUser = tj.buildTrajectory({ messages: [{ role: 'user', content: 'done' }], result: { response: 'done' } });
  assert.equal(sameUser.messages.length, 2, 'only an assistant message with the same text counts as already present');
  assert.equal(sameUser.messages[1].content, 'done');
  const nullMessages = tj.buildTrajectory({ messages: null, turns: null, result: { response: 'r' } });
  assert.equal(nullMessages.messages.length, 1);
  assert.deepEqual(nullMessages.turns, []);
});

test('a non-array meta.tools counts as not given: tools null, complete false', () => {
  const t = tj.buildTrajectory({ meta: { tools: 'edit_file' }, messages: [] });
  assert.equal(t.tools, null);
  assert.equal(t.complete, false);
});

test('maybePrune: throttle is exact at 24 hours on the marker mtime, and the marker is named .last-prune', () => {
  const pd = tmpDir('traj-marker-');
  const root = path.join(pd, 'instances', 'trajectories');
  fs.mkdirSync(root, { recursive: true });
  const now = Date.parse('2026-12-28T00:00:00Z');
  const marker = path.join(root, '.last-prune');
  fs.writeFileSync(marker, 'x');
  fs.utimesSync(marker, new Date(now), new Date(now));
  assert.equal(tj.maybePrune(pd, now + tj.PRUNE_INTERVAL_MS - 1), false, 'one millisecond short of 24 hours: no run');
  assert.equal(tj.maybePrune(pd, now + tj.PRUNE_INTERVAL_MS), true, 'exactly 24 hours after the marker: runs');
  assert.equal(fs.existsSync(marker), true, 'the run rewrote the marker');
});

test('pruneTrajectories: a missing root returns 0, a non-.json.gz file is never pruned, and a file exactly at the cutoff is kept', () => {
  const empty = tmpDir('traj-noroot-');
  assert.equal(withEnv('AGENT_MANAGER_TRAJECTORY_RETENTION_DAYS', undefined, () => tj.pruneTrajectories(empty, { now: Date.now() })), 0);
  const pd = tmpDir('traj-cutoff-');
  const now = Date.parse('2026-12-28T00:00:00Z');
  const dir = path.join(pd, 'instances', 'trajectories', 'task-c');
  fs.mkdirSync(dir, { recursive: true });
  const atCutoff = path.join(dir, `${stampAt(now - 365 * 86400000)}-agentic-write-1.json.gz`);
  const notes = path.join(dir, 'notes.txt');
  fs.writeFileSync(atCutoff, 'x');
  fs.writeFileSync(notes, 'x');
  const old = new Date(now - 900 * 86400000);
  fs.utimesSync(notes, old, old);
  assert.equal(withEnv('AGENT_MANAGER_TRAJECTORY_RETENTION_DAYS', undefined, () => tj.pruneTrajectories(pd, { now })), 0);
  assert.equal(fs.existsSync(atCutoff), true, 'a file exactly 365 days old is kept: only files older than the window go');
  assert.equal(fs.existsSync(notes), true, 'a non-.json.gz file is never pruned');
});

test('writeTrajectory with no taskId, startedAt or stage uses _no-task, a current stamp and the run stage, and leaves no temp file', () => {
  const pd = tmpDir('traj-defaults-');
  const fp = withEnv('AGENT_MANAGER_TRAJECTORY', undefined, () => tj.writeTrajectory(pd, { messages: [{ role: 'user', content: 'hi' }] }));
  assert.ok(fp, 'written');
  assert.equal(path.basename(path.dirname(fp)), '_no-task');
  const [stamp, stage, pid] = path.basename(fp, '.json.gz').split('-');
  assert.equal(stamp.length, 16, 'a compact ISO stamp');
  assert.ok(stamp.endsWith('Z'));
  assert.equal(stage, 'run');
  assert.equal(pid, String(process.pid));
  assert.deepEqual(fs.readdirSync(path.dirname(fp)).filter((n) => !n.endsWith('.json.gz')), [], 'no leftover temp file');
  assert.equal(tj.readTrajectory(fp).messages[0].content, 'hi');
});

test('listTrajectories: a missing task gives [], other files are ignored, bytes is the file size and rows are newest first', () => {
  const pd = tmpDir('traj-list-');
  assert.deepEqual(tj.listTrajectories(pd, 'never-ran'), []);
  const dir = path.join(pd, 'instances', 'trajectories', 'task-l');
  fs.mkdirSync(dir, { recursive: true });
  const older = path.join(dir, '20261018T100000Z-agentic-write-1.json.gz');
  const newer = path.join(dir, '20261020T100000Z-review-2.json.gz');
  fs.writeFileSync(older, zlib.gzipSync(Buffer.from('{"a":1}')));
  fs.writeFileSync(newer, 'xyz');
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'ignored');
  const rows = tj.listTrajectories(pd, 'task-l');
  assert.equal(rows.length, 2);
  assert.equal(rows[0].file, newer, 'newest first');
  assert.equal(rows[0].startedAt, '20261020T100000Z');
  assert.equal(rows[0].stage, 'review');
  assert.equal(rows[0].bytes, 3);
  assert.equal(rows[1].bytes, fs.statSync(older).size);
});

test('CLI: list prints one exact row without --json; list with no task, show with no file, and an unknown command exit 1 with usage; AGENT_MANAGER_REPO_ROOT is the fallback folder', () => {
  const pd = tmpDir('traj-cli-');
  const fp = withEnv('AGENT_MANAGER_TRAJECTORY', undefined, () => tj.writeTrajectory(pd, sample()));
  const script = path.join(__dirname, 'trajectory.js');
  const env = { ...process.env, AGENT_MANAGER_REPO_ROOT: pd };
  delete env.AGENT_MANAGER_PIPELINE_DIR;
  const text = execFileSync(process.execPath, [script, 'list', 'task/one'], { env, encoding: 'utf8' });
  const bytes = fs.statSync(fp).size;
  assert.equal(text.trimEnd(), `20261018T100000Z  ${'agentic-write'.padEnd(16)} ${String(bytes).padStart(8)} B  ${fp}`);
  for (const argv of [[], ['list'], ['show'], ['bogus']]) {
    const r = spawnSync(process.execPath, [script, ...argv], { env, encoding: 'utf8' });
    assert.equal(r.status, 1, JSON.stringify(argv));
    assert.ok(r.stderr.includes('usage: node src/trajectory.js'), JSON.stringify(argv));
  }
});

test('CLI show: header uses - for a missing lane or model, rounds seconds, collapses whitespace and cuts content at 160 characters', () => {
  const pd = tmpDir('traj-show-');
  const built = tj.buildTrajectory({
    meta: { taskId: 'task-show', stage: 'agentic-write', startedMs: Date.parse('2026-10-18T10:00:00Z'), endedMs: Date.parse('2026-10-18T10:00:02.600Z') },
    messages: [{ role: 'user', content: 'a\n\n   b' }, { role: 'user', content: 'z'.repeat(200) }],
    turns: [{ turn: 0, endClass: 'stop' }],
  });
  const fp = withEnv('AGENT_MANAGER_TRAJECTORY', undefined, () => tj.writeTrajectory(pd, built));
  const env = { ...process.env, AGENT_MANAGER_PIPELINE_DIR: pd };
  const lines = execFileSync(process.execPath, [path.join(__dirname, 'trajectory.js'), 'show', fp], { env, encoding: 'utf8' }).split('\n');
  assert.equal(lines[0], 'task-show agentic-write - - 2026-10-18T10:00:00.000Z (3 s, 1 turns)');
  assert.ok(lines.includes('[user] a b'), 'whitespace collapsed');
  assert.ok(lines.includes('[user] ' + 'z'.repeat(160)), 'content cut at 160 characters');
});

test('the module exports its constants and functions under the names other code and the tests use', () => {
  assert.equal(tj.TRAJECTORY_DIRNAME, 'trajectories');
  assert.equal(tj.TRAJECTORY_VERSION, 2);
  assert.equal(tj.DEFAULT_RETENTION_DAYS, 365);
  assert.equal(tj.PRUNE_INTERVAL_MS, 86400000);
  for (const f of ['isTrajectoryEnabled', 'trajectoriesRoot', 'capMessage', 'buildTrajectory', 'writeTrajectory', 'pruneTrajectories', 'maybePrune', 'readTrajectory', 'listTrajectories']) {
    assert.equal(typeof tj[f], 'function', f);
  }
  assert.equal(tj.trajectoriesRoot('/p'), path.join('/p', 'instances', 'trajectories'));
});

test('capMessage stores non-string content as JSON, and a null tool call is named unknown with empty arguments', () => {
  const obj = tj.capMessage({ role: 'tool', content: { ok: true, n: 2 } });
  assert.equal(obj.content, JSON.stringify({ ok: true, n: 2 }));
  const nul = tj.capMessage({ role: 'assistant', content: '', tool_calls: [null] });
  assert.equal(nul.tool_calls[0].name, 'unknown');
  assert.equal(nul.tool_calls[0].arguments, '{}');
});

test('endedAt is the run end instant and startedAt its start', () => {
  const t = sample();
  assert.equal(t.startedAt, '2026-10-18T10:00:00.000Z');
  assert.equal(t.endedAt, '2026-10-18T10:01:30.000Z');
});

test('name date parsing reads the hour and the seconds: files around the cutoff are judged by those digits', () => {
  const pd = tmpDir('traj-hms-');
  const now = Date.parse('2026-12-28T12:00:10Z');
  const dir = path.join(pd, 'instances', 'trajectories', 'task-hms');
  fs.mkdirSync(dir, { recursive: true });
  const hourInside = path.join(dir, '20251228T130000Z-agentic-write-1.json.gz');
  const secInside = path.join(dir, '20251228T120015Z-agentic-write-2.json.gz');
  const secOutside = path.join(dir, '20251228T120005Z-agentic-write-3.json.gz');
  for (const f of [hourInside, secInside, secOutside]) fs.writeFileSync(f, 'x');
  withEnv('AGENT_MANAGER_TRAJECTORY_RETENTION_DAYS', undefined, () => tj.pruneTrajectories(pd, { now }));
  assert.equal(fs.existsSync(hourInside), true, '13:00:00 is after the 12:00:10 cutoff');
  assert.equal(fs.existsSync(secInside), true, '12:00:15 is after the cutoff');
  assert.equal(fs.existsSync(secOutside), false, '12:00:05 is before the cutoff');
});

test('listTrajectories gives bytes null, not -1, for an entry whose stat fails', () => {
  const pd = tmpDir('traj-dangle-');
  const dir = path.join(pd, 'instances', 'trajectories', 'task-d');
  fs.mkdirSync(dir, { recursive: true });
  fs.symlinkSync(path.join(pd, 'no-such-target'), path.join(dir, '20261020T100000Z-review-1.json.gz'));
  const rows = tj.listTrajectories(pd, 'task-d');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].bytes, null);
});

test('CLI list falls back to the working directory when neither pipeline env var is set', () => {
  const pd = tmpDir('traj-cwd-');
  const fp = withEnv('AGENT_MANAGER_TRAJECTORY', undefined, () => tj.writeTrajectory(pd, sample()));
  const env = { ...process.env };
  delete env.AGENT_MANAGER_PIPELINE_DIR;
  delete env.AGENT_MANAGER_REPO_ROOT;
  const list = JSON.parse(execFileSync(process.execPath, [path.join(__dirname, 'trajectory.js'), 'list', 'task/one', '--json'], { cwd: pd, env, encoding: 'utf8' }));
  assert.equal(list.length, 1);
  assert.equal(list[0].file, fp);
});

test('CLI show joins several tool-call names with a comma', () => {
  const pd = tmpDir('traj-join-');
  const built = tj.buildTrajectory({
    meta: { taskId: 'task-join', stage: 'agentic-write', startedMs: Date.parse('2026-10-18T10:00:00Z'), endedMs: Date.parse('2026-10-18T10:00:01Z') },
    messages: [{ role: 'assistant', content: '', tool_calls: [{ id: 'a', function: { name: 'read_file', arguments: {} } }, { id: 'b', function: { name: 'edit_file', arguments: {} } }] }],
  });
  const fp = withEnv('AGENT_MANAGER_TRAJECTORY', undefined, () => tj.writeTrajectory(pd, built));
  const env = { ...process.env, AGENT_MANAGER_PIPELINE_DIR: pd };
  const shown = execFileSync(process.execPath, [path.join(__dirname, 'trajectory.js'), 'show', fp], { env, encoding: 'utf8' });
  assert.match(shown, /-> read_file, edit_file/);
});

test('name date parsing reads the minute digits too: a file 5 minutes after the cutoff is kept', () => {
  const pd = tmpDir('traj-min-');
  const now = Date.parse('2026-12-28T12:10:00Z');
  const dir = path.join(pd, 'instances', 'trajectories', 'task-min');
  fs.mkdirSync(dir, { recursive: true });
  const inside = path.join(dir, '20251228T121500Z-agentic-write-1.json.gz');
  fs.writeFileSync(inside, 'x');
  withEnv('AGENT_MANAGER_TRAJECTORY_RETENTION_DAYS', undefined, () => tj.pruneTrajectories(pd, { now }));
  assert.equal(fs.existsSync(inside), true, '12:15 is after the 12:10 cutoff');
});

test('CLI list reads AGENT_MANAGER_PIPELINE_DIR before AGENT_MANAGER_REPO_ROOT when both are set', () => {
  const pipe = tmpDir('traj-pipe-');
  const other = tmpDir('traj-other-');
  const fp = withEnv('AGENT_MANAGER_TRAJECTORY', undefined, () => tj.writeTrajectory(pipe, sample()));
  const env = { ...process.env, AGENT_MANAGER_PIPELINE_DIR: pipe, AGENT_MANAGER_REPO_ROOT: other };
  const list = JSON.parse(execFileSync(process.execPath, [path.join(__dirname, 'trajectory.js'), 'list', 'task/one', '--json'], { env, encoding: 'utf8' }));
  assert.equal(list.length, 1);
  assert.equal(list[0].file, fp);
});
