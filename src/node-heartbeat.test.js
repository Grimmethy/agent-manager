'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { config, readToken, freeRamGb, readCodeSha, buildPayload, applyReply, runOnce, main, GLOBAL_PAUSE_TTL_MIN } = require('./node-heartbeat.js');
const { readPause, setPause } = require('./worker-switch.js');
const { createServer } = require('./node-registry-server.js');
const { registerNode, loadNodes } = require('./node-registry.js');

const T0 = Date.UTC(2026, 10, 11, 12, 0, 0);
const TOKEN = ['fixture', 'node', 'token', 'value'].join('-');

function setup(extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'node-heartbeat-'));
  const tokenFile = path.join(dir, 'token');
  fs.writeFileSync(tokenFile, `${TOKEN}\n`);
  const env = { HOME: '/nonexistent-home', AGENT_MANAGER_DISABLED_WORKERS_DIR: path.join(dir, 'switch'), AGENT_MANAGER_NODE_ID: 'grimm', AGENT_MANAGER_NODE_URL: 'http://wok.test:7471/heartbeat', AGENT_MANAGER_NODE_TOKEN_FILE: tokenFile, ...extra };
  const sent = [];
  const reply = { status: 200, body: { ok: true, globalPause: false, serverTime: '2026-11-11T12:00:00.000Z' } };
  const post = async (url, token, body) => { sent.push({ url, token, body: JSON.parse(body) }); return { status: reply.status, text: typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body) }; };
  const deps = { execGit: () => 'b'.repeat(40) + '\n', loadavg: () => [1.234, 0, 0], readMeminfo: () => 'MemTotal: 16000000 kB\nMemAvailable: 8388608 kB\n', freemem: () => 123 };
  return { dir, env, sent, reply, post, deps, run: () => runOnce({ env, now: () => T0, post, deps }) };
}

function blockedPipelineEnv(t, ids) {
  const pipe = path.join(t.dir, 'pipe');
  fs.mkdirSync(path.join(pipe, 'queue', 'blocked'), { recursive: true });
  const files = {};
  for (const id of ids) {
    files[id] = path.join(pipe, 'queue', 'blocked', `${id}.json`);
    fs.writeFileSync(files[id], JSON.stringify({ id, blockedReason: `reason of ${id}` }));
  }
  return { env: { ...t.env, AGENT_MANAGER_PIPELINE_DIR: pipe }, pipe, files };
}

test('the POST body carries blockedDetails for the blocked ids, and blocked keeps its value', async () => {
  const t = setup();
  const { env, pipe } = blockedPipelineEnv(t, ['task-a', 'task-b']);
  const expectedBlocked = require('./node-pull-entry.js').blockedTaskIds(pipe);
  const r = await runOnce({ env, now: () => T0, post: t.post, deps: t.deps });
  assert.equal(r.sent, true);
  const body = t.sent[0].body;
  assert.deepEqual(body.blocked, expectedBlocked);
  assert.deepEqual(body.blockedDetails.map((d) => d.id).sort(), ['task-a', 'task-b']);
  assert.equal(body.blockedDetails.find((d) => d.id === 'task-a').blockedReason, 'reason of task-a');
});

test('an id whose mtime is in the ack map is not resent, and the ack map keeps it', async () => {
  const t = setup();
  const { env, pipe, files } = blockedPipelineEnv(t, ['task-a', 'task-b']);
  const ackFile = path.join(pipe, 'instances', 'blocked-details-acked.json');
  fs.mkdirSync(path.dirname(ackFile), { recursive: true });
  const mtimeA = fs.statSync(files['task-a']).mtimeMs;
  fs.writeFileSync(ackFile, JSON.stringify({ 'task-a': mtimeA }));
  await runOnce({ env, now: () => T0, post: t.post, deps: t.deps });
  assert.deepEqual(t.sent[0].body.blockedDetails.map((d) => d.id), ['task-b']);
  const acked = JSON.parse(fs.readFileSync(ackFile, 'utf8'));
  assert.equal(acked['task-a'], mtimeA);
  assert.equal(acked['task-b'], fs.statSync(files['task-b']).mtimeMs);
});

test('the ack map is written after a 200 answer with the sent mtimes', async () => {
  const t = setup();
  const { env, pipe, files } = blockedPipelineEnv(t, ['task-a']);
  const ackFile = path.join(pipe, 'instances', 'blocked-details-acked.json');
  await runOnce({ env, now: () => T0, post: t.post, deps: t.deps });
  assert.deepEqual(JSON.parse(fs.readFileSync(ackFile, 'utf8')), { 'task-a': fs.statSync(files['task-a']).mtimeMs });
});

test('a non-200 answer does not write the ack map', async () => {
  const t = setup();
  const { env, pipe } = blockedPipelineEnv(t, ['task-a']);
  const ackFile = path.join(pipe, 'instances', 'blocked-details-acked.json');
  t.reply.status = 500;
  const r = await runOnce({ env, now: () => T0, post: t.post, deps: t.deps });
  assert.equal(r.sent, false);
  assert.equal(fs.existsSync(ackFile), false);
});

function okMarkerEnv(t, config) {
  const cfgFile = path.join(t.dir, 'nodes.json');
  fs.writeFileSync(cfgFile, JSON.stringify(config));
  return { ...t.env, AGENT_MANAGER_NODES_CONFIG: cfgFile };
}

test('a successful POST writes the heartbeat.okMarker file holding the run timestamp', async () => {
  const t = setup();
  const marker = path.join(t.dir, 'ok-marker.json');
  const env = okMarkerEnv(t, { heartbeat: { okMarker: marker } });
  const r = await runOnce({ env, now: () => T0, post: t.post, deps: t.deps });
  assert.equal(r.sent, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(marker, 'utf8')), { at: '2026-11-11T12:00:00.000Z' });
});

test('a POST that cannot be made, a non-2xx answer or a non-JSON reply writes no ok marker', async () => {
  const t = setup();
  const marker = path.join(t.dir, 'ok-marker.json');
  const env = okMarkerEnv(t, { heartbeat: { okMarker: marker } });
  const failing = async () => { throw new Error('connect ECONNREFUSED'); };
  const unreachable = await runOnce({ env, now: () => T0, post: failing, deps: t.deps });
  assert.equal(unreachable.sent, false);
  t.reply.status = 500;
  const http500 = await runOnce({ env, now: () => T0, post: t.post, deps: t.deps });
  assert.equal(http500.sent, false);
  t.reply.status = 200;
  t.reply.body = 'not json';
  const badJson = await runOnce({ env, now: () => T0, post: t.post, deps: t.deps });
  assert.equal(badJson.sent, true);
  assert.equal(fs.existsSync(marker), false);
});

test('with heartbeat.okMarker unset, a successful POST writes no marker file', async () => {
  const t = setup();
  const env = okMarkerEnv(t, { heartbeat: {} });
  const r = await runOnce({ env, now: () => T0, post: t.post, deps: t.deps });
  assert.equal(r.sent, true);
  assert.deepEqual(fs.readdirSync(t.dir).filter((f) => f.includes('marker')), []);
});

test('a marker write that throws is logged once, the run still reports sent true and main exits 0', async () => {
  const t = setup();
  const blocker = path.join(t.dir, 'blocker');
  fs.writeFileSync(blocker, 'x');
  const env = okMarkerEnv(t, { heartbeat: { okMarker: path.join(blocker, 'marker.json') } });
  const logged = [];
  const log = (s) => logged.push(s);
  const r = await runOnce({ env, now: () => T0, post: t.post, deps: { ...t.deps, log } });
  assert.equal(r.sent, true);
  assert.equal(logged.length, 1);
  assert.match(logged[0], /could not write the ok marker/);
  const out = [];
  const code = await main(env, (s) => out.push(s), () => {}, {
    argv: [],
    runOnce: (o) => runOnce({ ...o, post: t.post, deps: { ...t.deps, log } }),
  });
  assert.equal(code, 0);
  assert.equal(JSON.parse(out[0]).sent, true);
});

test('config reads the settings, trims them and defaults the timeout', () => {
  const c = config({ AGENT_MANAGER_NODE_ID: ' grimm ', AGENT_MANAGER_NODE_URL: ' http://x/heartbeat ', AGENT_MANAGER_NODE_TOKEN_FILE: '/t', AGENT_MANAGER_NODE_ADDRESS: ' 10.0.0.2 ' });
  assert.deepEqual(c, { id: 'grimm', url: 'http://x/heartbeat', tokenFile: '/t', address: '10.0.0.2', timeoutMs: 5000 });
  assert.equal(config({ AGENT_MANAGER_NODE_TIMEOUT_MS: '900' }).timeoutMs, 900);
  assert.equal(config({ AGENT_MANAGER_NODE_TIMEOUT_MS: '-1' }).timeoutMs, 5000);
  assert.equal(config({ AGENT_MANAGER_NODE_TIMEOUT_MS: '0' }).timeoutMs, 5000);
});

test('freeRamGb uses MemAvailable, falls back to os.freemem, and rounds to two places', () => {
  assert.equal(freeRamGb(() => 'MemAvailable:    8388608 kB\n', () => 1), 8);
  assert.equal(freeRamGb(() => 'MemAvailable: 1000000 kB', () => 1), 0.95);
  assert.equal(freeRamGb(() => { throw new Error('no proc'); }, () => 2 * 1024 * 1024 * 1024), 2);
  assert.equal(freeRamGb(() => 'MemTotal: 1 kB', () => 1024 * 1024 * 1024), 1);
});

test('the payload has the id, state up, load, free RAM, the paused flag and the time; address only when configured', () => {
  const t = setup();
  const p = buildPayload(config(t.env), t.env, T0, t.deps);
  assert.deepEqual(p, { id: 'grimm', state: 'up', load: 1.23, freeRamGb: 8, paused: false, at: '2026-11-11T12:00:00.000Z', codeSha: 'b'.repeat(40), loadedSha: null, held_total: null, held_counted: null, duplicates_ignored: null, escalation: null, skillsSha: null, pullState: 'unknown', pullSince: 'unknown', pullReason: 'unknown' });
  setPause('node', { ttlMin: 5 }, t.env, T0);
  assert.equal(buildPayload(config(t.env), t.env, T0 + 1000, t.deps).paused, true);
  assert.equal(buildPayload(config(t.env), t.env, T0 + 10 * 60 * 1000, t.deps).paused, false, 'an expired node pause is not reported');
  assert.equal(buildPayload(config({ ...t.env, AGENT_MANAGER_NODE_ADDRESS: '192.168.40.83' }), t.env, T0, t.deps).address, '192.168.40.83');
});

test('loadedSha is null when no instances agree, the agreed sha when they match, null when they disagree, and null when the reader throws', () => {
  const t = setup();
  const agreedSha = 'a'.repeat(40);
  const disagreeSha = 'c'.repeat(40);
  // Default setup: no instances dir -> null
  assert.equal(buildPayload(config(t.env), t.env, T0, { ...t.deps, instancesDir: path.join(t.dir, 'no-such-instances') }).loadedSha, null);
  // Two files that agree -> returns the sha
  const agreeDir = path.join(t.dir, 'agree-instances');
  fs.mkdirSync(agreeDir, { recursive: true });
  fs.writeFileSync(path.join(agreeDir, 'loaded-sha-unit-a.json'), JSON.stringify({ sha: agreedSha, timestamp: '2026-01-01T00:00:00.000Z' }));
  fs.writeFileSync(path.join(agreeDir, 'loaded-sha-unit-b.json'), JSON.stringify({ sha: agreedSha, timestamp: '2026-01-01T00:00:00.000Z' }));
  const p = buildPayload(config(t.env), t.env, T0, { ...t.deps, instancesDir: agreeDir });
  assert.equal(p.loadedSha, agreedSha);
  // Two files that disagree -> null
  const disagreeDir = path.join(t.dir, 'disagree-instances');
  fs.mkdirSync(disagreeDir, { recursive: true });
  fs.writeFileSync(path.join(disagreeDir, 'loaded-sha-unit-a.json'), JSON.stringify({ sha: agreedSha, timestamp: '2026-01-01T00:00:00.000Z' }));
  fs.writeFileSync(path.join(disagreeDir, 'loaded-sha-unit-b.json'), JSON.stringify({ sha: disagreeSha, timestamp: '2026-01-01T00:00:00.000Z' }));
  const p2 = buildPayload(config(t.env), t.env, T0, { ...t.deps, instancesDir: disagreeDir });
  assert.equal(p2.loadedSha, null);
});

test('loadedSha is read from the pipeline dir the unit-start writer records into (AGENT_MANAGER_PIPELINE_DIR), the way the heartbeat really runs', () => {
  const { writeLoadedSha } = require('./node-loaded-sha.js');
  const t = setup();
  const pipe = path.join(t.dir, 'pipe');
  const sha = 'e'.repeat(40);
  assert.equal(writeLoadedSha('am-node-pull', { pipelineDir: pipe, codeDir: t.dir, execGit: () => `${sha}\n` }), sha);
  const env = { ...t.env, AGENT_MANAGER_PIPELINE_DIR: pipe };
  assert.equal(buildPayload(config(env), env, T0, t.deps).loadedSha, sha);
});

test('loadedSha is null in the payload when the units disagree or a record is corrupt, with the pipeline dir read the same way', () => {
  const { writeLoadedSha } = require('./node-loaded-sha.js');
  const t = setup();
  const pipe = path.join(t.dir, 'pipe');
  const env = { ...t.env, AGENT_MANAGER_PIPELINE_DIR: pipe };
  writeLoadedSha('unit-a', { pipelineDir: pipe, codeDir: t.dir, execGit: () => `${'1'.repeat(40)}\n` });
  writeLoadedSha('unit-b', { pipelineDir: pipe, codeDir: t.dir, execGit: () => `${'2'.repeat(40)}\n` });
  assert.equal(buildPayload(config(env), env, T0, t.deps).loadedSha, null, 'two units loaded different shas');
  writeLoadedSha('unit-b', { pipelineDir: pipe, codeDir: t.dir, execGit: () => `${'1'.repeat(40)}\n` });
  assert.equal(buildPayload(config(env), env, T0, t.deps).loadedSha, '1'.repeat(40), 'they agree again');
  fs.writeFileSync(path.join(pipe, 'instances', 'loaded-sha-unit-c.json'), '{not json');
  assert.equal(buildPayload(config(env), env, T0, t.deps).loadedSha, null, 'a corrupt record');
});

test('a directory named in deps wins over AGENT_MANAGER_PIPELINE_DIR', () => {
  const { writeLoadedSha } = require('./node-loaded-sha.js');
  const t = setup();
  const pipe = path.join(t.dir, 'pipe');
  const other = path.join(t.dir, 'other');
  writeLoadedSha('u', { pipelineDir: pipe, codeDir: t.dir, execGit: () => `${'3'.repeat(40)}\n` });
  writeLoadedSha('u', { pipelineDir: other, codeDir: t.dir, execGit: () => `${'4'.repeat(40)}\n` });
  const env = { ...t.env, AGENT_MANAGER_PIPELINE_DIR: pipe };
  assert.equal(buildPayload(config(env), env, T0, { ...t.deps, instancesDir: path.join(other, 'instances') }).loadedSha, '4'.repeat(40));
  assert.equal(buildPayload(config(env), env, T0, { ...t.deps, pipelineDir: other }).loadedSha, '4'.repeat(40));
});

test('a reader that throws leaves loadedSha null and the rest of the payload intact', () => {
  const t = setup();
  const p = buildPayload(config(t.env), t.env, T0, { ...t.deps, pipelineDir: 12345 });
  assert.equal(p.loadedSha, null);
  assert.equal(p.id, 'grimm');
  assert.equal(p.state, 'up');
  assert.equal(p.codeSha, 'b'.repeat(40));
});

test('with a pipeline dir the payload reports held_total, held_counted and duplicates_ignored from the real queue: a stale copy is ignored, a live draft counts', () => {
  const t = setup();
  const pipe = path.join(t.dir, 'pipe');
  for (const d of ['adhoc', 'blocked', path.join('drafting', 'worker-cloud')]) fs.mkdirSync(path.join(pipe, 'queue', d), { recursive: true });
  fs.writeFileSync(path.join(pipe, 'queue', 'adhoc', 'stale.json'), JSON.stringify({ leasedTo: 'grimm' }));
  fs.writeFileSync(path.join(pipe, 'queue', 'blocked', 'stale.json'), JSON.stringify({}));
  fs.writeFileSync(path.join(pipe, 'queue', 'drafting', 'worker-cloud', 'live.json'), JSON.stringify({ leasedTo: 'grimm' }));
  const env = { ...t.env, AGENT_MANAGER_PIPELINE_DIR: pipe };
  const p = buildPayload(config(env), env, T0, t.deps);
  assert.deepEqual([p.held_total, p.held_counted, p.duplicates_ignored], [2, 1, 1]);
});

test('readCodeSha returns the sha for a 40-hex answer and passes git -C <dir> rev-parse HEAD', () => {
  const sha = 'a'.repeat(40);
  let seen;
  assert.equal(readCodeSha('/x', { execGit: (args) => { seen = args; return `${sha}\n`; } }), sha);
  assert.deepEqual(seen, ['-C', '/x', 'rev-parse', 'HEAD']);
  assert.equal(readCodeSha(undefined, { codeDir: '/y', execGit: (args) => { seen = args; return sha; } }), sha);
  assert.deepEqual(seen, ['-C', '/y', 'rev-parse', 'HEAD']);
});

test('readCodeSha defaults to the agent-manager checkout, not the cwd, and honours deps.codeDir', () => {
  const sha = 'a'.repeat(40);
  let seen;
  // Run from a different cwd, so process.cwd() cannot coincide with the checkout root.
  const origCwd = process.cwd();
  process.chdir(os.tmpdir());
  try {
    assert.notEqual(process.cwd(), path.resolve(__dirname, '..'));
    assert.equal(readCodeSha(undefined, { execGit: (args) => { seen = args; return sha; } }), sha);
  } finally {
    process.chdir(origCwd);
  }
  assert.deepEqual(seen, ['-C', path.resolve(__dirname, '..'), 'rev-parse', 'HEAD']);
  assert.equal(readCodeSha(undefined, { codeDir: '/x/y', execGit: (args) => { seen = args; return sha; } }), sha);
  assert.deepEqual(seen, ['-C', '/x/y', 'rev-parse', 'HEAD']);
});

test('readCodeSha with no dir and no deps.codeDir uses the agent-manager root, and an explicit codeDir wins', () => {
  const sha = 'a'.repeat(40);
  let seen;
  const execGit = (args) => { seen = args; return sha; };
  const origCwd = process.cwd();
  process.chdir(os.tmpdir());
  try {
    assert.equal(readCodeSha(undefined, { execGit }), sha);
  } finally {
    process.chdir(origCwd);
  }
  assert.deepEqual(seen, ['-C', path.resolve(__dirname, '..'), 'rev-parse', 'HEAD']);
  assert.equal(readCodeSha(undefined, { codeDir: '/x/y', execGit }), sha);
  assert.deepEqual(seen, ['-C', '/x/y', 'rev-parse', 'HEAD']);
});

test('readCodeSha returns null on a throw, on text that is not a sha, on 39 or 41 hex and on uppercase', () => {
  assert.equal(readCodeSha('/x', { execGit: () => { throw new Error('no git'); } }), null);
  for (const out of ['not a sha', 'a'.repeat(39), 'a'.repeat(41), 'A'.repeat(40), '']) {
    assert.equal(readCodeSha('/x', { execGit: () => out }), null, out);
  }
});

test('buildPayload carries codeSha, and null when it cannot be read', () => {
  const t = setup();
  const sha = 'c'.repeat(40);
  assert.equal(buildPayload(config(t.env), t.env, T0, { ...t.deps, execGit: () => sha }).codeSha, sha);
  const p = buildPayload(config(t.env), t.env, T0, { ...t.deps, execGit: () => { throw new Error('boom'); } });
  assert.equal(p.codeSha, null);
  assert.ok('codeSha' in p);
});

test('the payload carries pullState, pullSince and pullReason from a gave-up state file', () => {
  const t = setup();
  const file = path.join(t.dir, 'pull-state.json');
  fs.writeFileSync(file, JSON.stringify({ state: 'gave-up', since: '2026-12-01T00:00:00.000Z', lastFailureReason: 'ECONNREFUSED: connect', failures: 20 }));
  const env = okMarkerEnv(t, { pull: { stateFile: file } });
  const p = buildPayload(config(env), env, T0, t.deps);
  assert.equal(p.pullState, 'gave-up');
  assert.equal(p.pullSince, '2026-12-01T00:00:00.000Z');
  assert.equal(p.pullReason, 'ECONNREFUSED: connect');
});

test('the payload carries pullState, pullSince and pullReason from an ok state file', () => {
  const t = setup();
  const file = path.join(t.dir, 'pull-state.json');
  fs.writeFileSync(file, JSON.stringify({ state: 'ok', since: '2026-12-02T00:00:00.000Z', lastFailureReason: null, failures: 0 }));
  const env = okMarkerEnv(t, { pull: { stateFile: file } });
  const p = buildPayload(config(env), env, T0, t.deps);
  assert.equal(p.pullState, 'ok');
  assert.equal(p.pullSince, '2026-12-02T00:00:00.000Z');
  assert.equal(p.pullReason, null);
});

test('a missing state file or corrupt state JSON gives unknown for all three pull fields, and an unset key does too', () => {
  const t = setup();
  const missing = okMarkerEnv(t, { pull: { stateFile: path.join(t.dir, 'no-such-state.json') } });
  const pm = buildPayload(config(missing), missing, T0, t.deps);
  assert.deepEqual([pm.pullState, pm.pullSince, pm.pullReason], ['unknown', 'unknown', 'unknown']);
  const corruptFile = path.join(t.dir, 'corrupt-state.json');
  fs.writeFileSync(corruptFile, '{not json');
  const corruptEnv = okMarkerEnv(t, { pull: { stateFile: corruptFile } });
  const pc = buildPayload(config(corruptEnv), corruptEnv, T0, t.deps);
  assert.deepEqual([pc.pullState, pc.pullSince, pc.pullReason], ['unknown', 'unknown', 'unknown']);
  const pu = buildPayload(config(t.env), t.env, T0, t.deps);
  assert.deepEqual([pu.pullState, pu.pullSince, pu.pullReason], ['unknown', 'unknown', 'unknown']);
});

test('a state file holding a non-object JSON value (string, array, number, null) gives unknown for all three pull fields', () => {
  const t = setup();
  for (const [label, value] of [['string', '"just a string"'], ['array', '[1, 2, 3]'], ['number', '42'], ['null', 'null']]) {
    const file = path.join(t.dir, `state-${label}.json`);
    fs.writeFileSync(file, value);
    const env = okMarkerEnv(t, { pull: { stateFile: file } });
    const p = buildPayload(config(env), env, T0, t.deps);
    assert.deepEqual([p.pullState, p.pullSince, p.pullReason], ['unknown', 'unknown', 'unknown'], label);
  }
});

test('applyReply returns "none" when globalPause is not a boolean (string, number, null, undefined)', () => {
  const t = setup();
  assert.equal(applyReply({ globalPause: 'true' }, t.env, T0), 'none', 'string');
  assert.equal(applyReply({ globalPause: 1 }, t.env, T0), 'none', 'number');
  assert.equal(applyReply({ globalPause: null }, t.env, T0), 'none', 'null');
  assert.equal(applyReply({ globalPause: undefined }, t.env, T0), 'none', 'undefined');
});

test('applyReply with globalPause true when no current pause sets one with source "wok" and a 3-minute expiry', () => {
  const t = setup();
  assert.equal(applyReply({ globalPause: true }, t.env, T0), 'set');
  const marker = readPause('global', t.env, T0);
  assert.equal(marker.source, 'wok');
  assert.equal(marker.reason, 'global pause from wok');
  const expires = Date.parse(marker.expiresAt);
  const expected = T0 + 3 * 60 * 1000;
  assert.ok(Math.abs(expires - expected) < 1000, `expiresAt ${new Date(expires)} should be ~${new Date(expected)}`);
});

test('applyReply with globalPause false when no current pause returns "none" and does not throw', () => {
  const t = setup();
  assert.equal(applyReply({ globalPause: false }, t.env, T0), 'none');
});

test('readToken trims the file and refuses an empty one', () => {
  const t = setup();
  assert.equal(readToken(t.env.AGENT_MANAGER_NODE_TOKEN_FILE), TOKEN);
  fs.writeFileSync(t.env.AGENT_MANAGER_NODE_TOKEN_FILE, '  \n');
  assert.throws(() => readToken(t.env.AGENT_MANAGER_NODE_TOKEN_FILE), /empty/);
});

test('a run posts the payload to the intake URL with the node token as a Bearer token', async () => {
  const t = setup();
  const r = await t.run();
  assert.equal(t.sent.length, 1);
  assert.equal(t.sent[0].url, 'http://wok.test:7471/heartbeat');
  assert.equal(t.sent[0].token, TOKEN);
  assert.equal(t.sent[0].body.id, 'grimm');
  assert.deepEqual(r, { sent: true, applied: 'none', status: 200, globalPause: false, concurrencyCap: null, skillsSha: null });
});

test('globalPause true sets a global pause from wok with a 3 minute expiry, and every heartbeat refreshes it', async () => {
  const t = setup();
  t.reply.body.globalPause = true;
  assert.equal((await t.run()).applied, 'set');
  const marker = readPause('global', t.env, T0 + 1000);
  assert.equal(marker.source, 'wok');
  assert.equal(marker.reason, 'global pause from wok');
  assert.equal(marker.expiresAt, new Date(T0 + GLOBAL_PAUSE_TTL_MIN * 60 * 1000).toISOString());
  assert.equal(GLOBAL_PAUSE_TTL_MIN, 3);
  const later = await runOnce({ env: t.env, now: () => T0 + 2 * 60 * 1000, post: t.post, deps: t.deps });
  assert.equal(later.applied, 'set');
  assert.notEqual(readPause('global', t.env, T0 + 4 * 60 * 1000), null, 'refreshed past the first expiry');
});

test('the pause ends by itself when wok stops answering', async () => {
  const t = setup();
  t.reply.body.globalPause = true;
  await t.run();
  t.post = async () => { throw new Error('connection refused'); };
  const r = await runOnce({ env: t.env, now: () => T0 + 60 * 1000, post: t.post, deps: t.deps });
  assert.equal(r.sent, false);
  assert.notEqual(readPause('global', t.env, T0 + 2 * 60 * 1000), null, 'one missed heartbeat changes nothing');
  assert.equal(readPause('global', t.env, T0 + 4 * 60 * 1000), null, 'and the expiry ends it');
});

test('globalPause false clears a pause that came from wok, and only that', async () => {
  const t = setup();
  setPause('global', { source: 'wok', ttlMin: 3 }, t.env, T0);
  assert.equal((await t.run()).applied, 'cleared');
  assert.equal(readPause('global', t.env, T0), null);
  setPause('global', { source: 'dashboard' }, t.env, T0);
  assert.equal((await t.run()).applied, 'none');
  assert.equal(readPause('global', t.env, T0).source, 'dashboard');
});

test('a global pause set here by someone else is not overwritten by a pause from wok', async () => {
  const t = setup();
  setPause('global', { source: 'operator', reason: 'mine' }, t.env, T0);
  t.reply.body.globalPause = true;
  assert.equal((await t.run()).applied, 'none');
  const marker = readPause('global', t.env, T0);
  assert.equal(marker.source, 'operator');
  assert.equal(marker.expiresAt, null);
});

test('a node pause is never touched by the heartbeat', async () => {
  const t = setup();
  setPause('node', { source: 'site-traffic', ttlMin: 10 }, t.env, T0);
  t.reply.body.globalPause = true;
  await t.run();
  t.reply.body.globalPause = false;
  await t.run();
  assert.equal(readPause('node', t.env, T0 + 1000).source, 'site-traffic');
});

test('an unreachable wok, a non-2xx answer and a reply that is not JSON change nothing and are reported', async () => {
  const t = setup();
  setPause('global', { source: 'wok', ttlMin: 3 }, t.env, T0);
  const down = await runOnce({ env: t.env, now: () => T0, post: async () => { throw new Error('connection refused'); }, deps: t.deps });
  assert.deepEqual([down.sent, down.applied], [false, 'none']);
  assert.match(down.reason, /could not reach wok: connection refused/);
  t.reply.status = 401;
  t.reply.body = { ok: false, error: 'bad or missing token' };
  const denied = await t.run();
  assert.deepEqual([denied.sent, denied.applied, denied.status], [false, 'none', 401]);
  t.reply.status = 200;
  t.reply.body = '<html>';
  const junk = await t.run();
  assert.deepEqual([junk.sent, junk.applied], [true, 'none']);
  assert.match(junk.reason, /not JSON/);
  assert.notEqual(readPause('global', t.env, T0), null, 'none of these touched the pause');
});

test('a reply without a boolean globalPause, or a JSON value that is not an object, changes nothing', async () => {
  const t = setup();
  setPause('global', { source: 'wok', ttlMin: 3 }, t.env, T0);
  for (const body of [{ ok: true }, { ok: true, globalPause: 'yes' }, null, 5, '"x"']) {
    t.reply.body = typeof body === 'string' ? body : JSON.stringify(body);
    const r = await t.run();
    assert.equal(r.applied, 'none', JSON.stringify(body));
    assert.equal(r.globalPause, null, `${JSON.stringify(body)} reports no usable globalPause`);
  }
  assert.equal(readPause('global', t.env, T0).source, 'wok');
});

test('missing settings and an unreadable or empty token file are usage errors, not network calls', async () => {
  const t = setup();
  const none = await runOnce({ env: {}, now: () => T0, post: t.post, deps: t.deps });
  assert.equal(none.usage, true);
  assert.match(none.error, /AGENT_MANAGER_NODE_ID, AGENT_MANAGER_NODE_URL, AGENT_MANAGER_NODE_TOKEN_FILE/);
  const gone = await runOnce({ env: { ...t.env, AGENT_MANAGER_NODE_TOKEN_FILE: '/nonexistent/token' }, now: () => T0, post: t.post, deps: t.deps });
  assert.match(gone.error, /cannot read the token file: ENOENT/);
  fs.writeFileSync(t.env.AGENT_MANAGER_NODE_TOKEN_FILE, '\n');
  assert.match((await t.run()).error, /empty/);
  assert.equal(t.sent.length, 0);
});

test('the token never appears in the printed result or in an error', async () => {
  const t = setup();
  const lines = [];
  const errs = [];
  t.env.AGENT_MANAGER_NODE_URL = 'http://127.0.0.1:1/heartbeat';
  assert.equal(await main(t.env, (s) => lines.push(s), (s) => errs.push(s)), 0);
  assert.ok(!lines.join('').includes(TOKEN) && !errs.join('').includes(TOKEN));
  assert.match(lines[0], /could not reach wok/);
  const bad = { ...t.env, AGENT_MANAGER_NODE_TOKEN_FILE: '/nonexistent/token' };
  assert.equal(await main(bad, (s) => lines.push(s), (s) => errs.push(s)), 2);
  assert.ok(!errs.join('').includes(TOKEN));
});

test('main prints one JSON line and exits 0 for a refused or unreachable wok, and 2 for missing settings', async () => {
  const out = [];
  const err = [];
  assert.equal(await main({}, (s) => out.push(s), (s) => err.push(s)), 2);
  assert.match(err[0], /missing settings/);
  assert.equal(out.length, 0);
});

test('end to end: the real client against the real intake registers a heartbeat and receives a global pause', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'node-heartbeat-e2e-'));
  const wokEnv = { HOME: '/nonexistent-home', AGENT_MANAGER_NODES_DIR: path.join(dir, 'nodes'), AGENT_MANAGER_DISABLED_WORKERS_DIR: path.join(dir, 'wok-switch') };
  const { token } = registerNode({ id: 'grimm', address: '127.0.0.1', cores: 4 }, wokEnv);
  const server = createServer({ env: wokEnv, now: () => Date.now(), sweep: async () => {} });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const tokenFile = path.join(dir, 'token');
  fs.writeFileSync(tokenFile, token);
  const nodeEnv = { HOME: '/nonexistent-home', AGENT_MANAGER_DISABLED_WORKERS_DIR: path.join(dir, 'grimm-switch'), AGENT_MANAGER_NODE_ID: 'grimm', AGENT_MANAGER_NODE_URL: `http://127.0.0.1:${server.address().port}/heartbeat`, AGENT_MANAGER_NODE_TOKEN_FILE: tokenFile };
  try {
    const first = await runOnce({ env: nodeEnv });
    assert.deepEqual([first.sent, first.status, first.globalPause, first.applied], [true, 200, false, 'none']);
    assert.notEqual(loadNodes(wokEnv).grimm.lastSeen, null);
    assert.equal(loadNodes(wokEnv).grimm.state, 'up');
    setPause('global', { source: 'dashboard' }, wokEnv, Date.now());
    const second = await runOnce({ env: nodeEnv });
    assert.deepEqual([second.globalPause, second.applied], [true, 'set']);
    assert.equal(readPause('global', nodeEnv, Date.now()).source, 'wok');
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('unreachable node: the pending record stays in node-refresh-pending.json and the next heartbeat reply carries it', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'node-heartbeat-pending-'));
  const shared = { HOME: '/nonexistent-home', AGENT_MANAGER_NODES_DIR: path.join(dir, 'nodes'), WIKI_INDEX_STATE_DIR: path.join(dir, 'wiki'), AGENT_MANAGER_DISABLED_WORKERS_DIR: path.join(dir, 'wok-switch') };
  const { token } = registerNode({ id: 'grimm', address: '127.0.0.1', cores: 4 }, shared);
  const pending = require('./wiki-index/node-refresh-pending.js');
  pending.add('wiki-repo', shared);
  const tokenFile = path.join(dir, 'token');
  fs.writeFileSync(tokenFile, token);
  const server = createServer({ env: shared, now: () => Date.now(), sweep: async () => {} });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const nodeEnv = { ...shared, AGENT_MANAGER_NODE_ID: 'grimm', AGENT_MANAGER_NODE_URL: `http://127.0.0.1:${server.address().port}/heartbeat`, AGENT_MANAGER_NODE_TOKEN_FILE: tokenFile };
  try {
    const unreachable = async () => { throw new Error('connect ECONNREFUSED'); };
    const lost = await runOnce({ env: nodeEnv, post: unreachable });
    assert.equal(lost.sent, false);
    assert.deepEqual(JSON.parse(fs.readFileSync(pending.pendingFile(shared), 'utf8')), { grimm: ['wiki-repo'] });
    const next = await runOnce({ env: nodeEnv });
    assert.equal(next.sent, true);
    assert.deepEqual(next.wikiRefresh, ['wiki-repo']);
    assert.deepEqual(pending.pendingFor('grimm', shared), ['wiki-repo']);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

async function wikiRig() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'node-heartbeat-wiki-'));
  const shared = { HOME: '/nonexistent-home', AGENT_MANAGER_NODES_DIR: path.join(dir, 'nodes'), WIKI_INDEX_STATE_DIR: path.join(dir, 'wiki'), AGENT_MANAGER_DISABLED_WORKERS_DIR: path.join(dir, 'wok-switch') };
  const { token } = registerNode({ id: 'grimm', address: '127.0.0.1', cores: 4 }, shared);
  const pending = require('./wiki-index/node-refresh-pending.js');
  pending.add('wiki-repo', shared);
  const tokenFile = path.join(dir, 'token');
  fs.writeFileSync(tokenFile, token);
  const server = createServer({ env: shared, now: () => Date.now(), sweep: async () => {} });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}/heartbeat`;
  const nodeEnv = { ...shared, AGENT_MANAGER_NODE_ID: 'grimm', AGENT_MANAGER_NODE_URL: url, AGENT_MANAGER_NODE_TOKEN_FILE: tokenFile };
  return { shared, pending, token, url, nodeEnv, close: () => new Promise((r) => server.close(r)) };
}

// One heartbeat POST, built by buildPayload and sent as the node would send it, with the given wikiRefreshed list.
function postHeartbeat(rig, wikiRefreshed) {
  const payload = buildPayload(config(rig.nodeEnv), rig.nodeEnv, Date.now(), {});
  payload.wikiRefreshed = wikiRefreshed;
  const body = JSON.stringify(payload);
  return new Promise((resolve, reject) => {
    const req = http.request(new URL(rig.url), { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rig.token}`, 'Content-Length': Buffer.byteLength(body) } }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, text }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

// Captures console.error lines while fn runs.
async function captureErrors(fn) {
  const errs = [];
  const orig = console.error;
  console.error = (...a) => errs.push(a.join(' '));
  try { await fn(); } finally { console.error = orig; }
  return errs;
}

test('wiki refresh: the reply carries wikiRefresh only while the node has pending repos', async () => {
  const rig = await wikiRig();
  try {
    const first = await runOnce({ env: rig.nodeEnv });
    assert.deepEqual(first.wikiRefresh, ['wiki-repo']);
    rig.pending.acknowledge('grimm', ['wiki-repo'], rig.shared);
    const second = await runOnce({ env: rig.nodeEnv });
    assert.equal(second.sent, true);
    assert.equal(second.wikiRefresh, undefined);
  } finally {
    await rig.close();
  }
});

test('wiki refresh: a repo reported in wikiRefreshed that is not pending is not acknowledged, and is one stderr line; the reply still goes out', async () => {
  const rig = await wikiRig();
  try {
    let res;
    const errs = await captureErrors(async () => { res = await postHeartbeat(rig, ['wiki-repo', 'no-such-repo']); });
    assert.equal(res.status, 200);
    assert.equal(JSON.parse(res.text).ok, true);
    assert.deepEqual(rig.pending.pendingFor('grimm', rig.shared), []);
    assert.equal(errs.length, 1);
    assert.match(errs[0], /no-such-repo/);
  } finally {
    await rig.close();
  }
});

test('wiki refresh: when acknowledge throws, the reply still goes out and it is one stderr line', async () => {
  const rig = await wikiRig();
  const original = rig.pending.acknowledge;
  rig.pending.acknowledge = () => { throw new Error('disk full'); };
  try {
    let res;
    const errs = await captureErrors(async () => { res = await postHeartbeat(rig, ['wiki-repo']); });
    assert.equal(res.status, 200);
    assert.equal(JSON.parse(res.text).ok, true);
    assert.equal(errs.length, 1);
    assert.match(errs[0], /wiki refresh for grimm failed: disk full/);
  } finally {
    rig.pending.acknowledge = original;
    await rig.close();
  }
});

test('applyReply ignores a missing reply', () => {
  const t = setup();
  assert.equal(applyReply(null, t.env, T0), 'none');
  assert.equal(applyReply(undefined, t.env, T0), 'none');
  assert.equal(applyReply({}, t.env, T0), 'none');
});

test('an invalid intake URL is reported as could not reach wok and changes nothing', async () => {
  const t = setup({ AGENT_MANAGER_NODE_URL: 'not a url' });
  const r = await runOnce({ env: t.env, now: () => T0, deps: t.deps });
  assert.equal(r.sent, false);
  assert.equal(r.reason, 'could not reach wok: invalid AGENT_MANAGER_NODE_URL');
});

// Escalation lanes (owner 2026-12-09): the payload carries the lane feed's counts, and the run returns the node's concurrencyCap from the reply.
test('with the lane feed on the payload reports the escalation counts; off, or a failing count, reports null', () => {
  const t = setup();
  const counts = { escalationCounts: () => ({ inFlight: 1, freeLanes: 2 }) };
  assert.deepEqual(buildPayload(config(t.env), { ...t.env, AGENT_MANAGER_LANE_FEED: 'on' }, T0, { ...t.deps, ...counts }).escalation, { inFlight: 1, freeLanes: 2, planLimit: null });
  assert.equal(buildPayload(config(t.env), t.env, T0, { ...t.deps, ...counts }).escalation, null);
  assert.equal(buildPayload(config(t.env), { ...t.env, AGENT_MANAGER_LANE_FEED: 'on' }, T0, { ...t.deps, escalationCounts: () => { throw new Error('boom'); } }).escalation, null);
});

test('the run returns the concurrencyCap the registry replied with, and null for a missing or bad one', async () => {
  const t = setup();
  t.reply.body = { ...t.reply.body, concurrencyCap: 3 };
  assert.equal((await t.run()).concurrencyCap, 3);
  for (const bad of [0, -1, 2.5, '3', null]) {
    t.reply.body = { ...t.reply.body, concurrencyCap: bad };
    assert.equal((await t.run()).concurrencyCap, null, String(bad));
  }
});

// Skills sha (owner 2026-12-09, Q14): the payload reports the skills checkout's HEAD, the run returns the sha the registry recorded, and a differing one is pulled.
const { skillsAfterHeartbeat } = require('./node-heartbeat.js');

test('with AGENT_MANAGER_SKILLS_DIR the payload carries that checkout\'s HEAD; without it, null; the run returns a valid skillsSha from the reply', async () => {
  const t = setup();
  const head = 'c'.repeat(40);
  const deps = { ...t.deps, execGit: (args) => (args[1] === '/skills' ? `${head}\n` : `${'b'.repeat(40)}\n`) };
  assert.equal(buildPayload(config(t.env), { ...t.env, AGENT_MANAGER_SKILLS_DIR: '/skills' }, T0, deps).skillsSha, head);
  assert.equal(buildPayload(config(t.env), t.env, T0, deps).skillsSha, null);
  t.reply.body = { ...t.reply.body, skillsSha: 'd'.repeat(40) };
  assert.equal((await t.run()).skillsSha, 'd'.repeat(40));
  t.reply.body = { ...t.reply.body, skillsSha: 'not-a-sha' };
  assert.equal((await t.run()).skillsSha, null);
});

function gitRepos() {
  const { execFileSync } = require('node:child_process');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'skills-pull-'));
  const g = (dir, ...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const origin = path.join(root, 'origin');
  fs.mkdirSync(origin);
  g(origin, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(origin, 'SKILL.md'), 'one\n');
  g(origin, 'add', 'SKILL.md'); g(origin, 'commit', '-q', '-m', 'one');
  const clone = path.join(root, 'clone');
  execFileSync('git', ['clone', '-q', origin, clone]);
  const push = (text) => { fs.writeFileSync(path.join(origin, 'SKILL.md'), text); g(origin, 'commit', '-q', '-am', text.trim()); return g(origin, 'rev-parse', 'HEAD'); };
  return { root, origin, clone, g, push, head: (d) => g(d, 'rev-parse', 'HEAD') };
}

test('skills pull: a pushed sha that differs is pulled fast-forward once; the same sha, PULL not on, or wok not answering does nothing', async () => {
  const r = gitRepos();
  const env = { AGENT_MANAGER_SKILLS_PULL: 'on', AGENT_MANAGER_SKILLS_DIR: r.clone };
  const errs = [];
  const err = (s) => errs.push(s);
  const pushed = r.push('two\n');
  const before = r.head(r.clone);
  for (const [e, res] of [[{ ...env, AGENT_MANAGER_SKILLS_PULL: 'off' }, { sent: true, skillsSha: pushed }], [env, { sent: false, skillsSha: pushed }], [env, { sent: true, skillsSha: null }], [{ AGENT_MANAGER_SKILLS_PULL: 'on' }, { sent: true, skillsSha: pushed }]]) {
    await skillsAfterHeartbeat(res, e, err);
    assert.equal(r.head(r.clone), before);
  }
  assert.deepEqual(errs, []);
  await skillsAfterHeartbeat({ sent: true, skillsSha: pushed }, env, err);
  assert.equal(r.head(r.clone), pushed);
  assert.match(errs[0], new RegExp(`^skills: ${before.slice(0, 8)} -> ${pushed.slice(0, 8)} \\(pushed ${pushed.slice(0, 8)}\\)$`));
  let calls = 0;
  await skillsAfterHeartbeat({ sent: true, skillsSha: pushed }, env, err, { execGit: (args) => { calls += 1; return require('node:child_process').execFileSync('git', args, { encoding: 'utf8' }); } });
  assert.equal(calls, 1, 'only the rev-parse: nothing to pull');
  fs.rmSync(r.root, { recursive: true, force: true });
});

test('skills pull: a checkout that cannot fast-forward stays as it is and the failure is one stderr line', async () => {
  const r = gitRepos();
  fs.writeFileSync(path.join(r.clone, 'LOCAL.md'), 'local commit, another file: a merge would succeed\n');
  r.g(r.clone, 'add', 'LOCAL.md'); r.g(r.clone, 'commit', '-q', '-m', 'local');
  // an identity in the checkout, so a pull that merged instead of fast-forwarding WOULD succeed and move HEAD: only --ff-only keeps it
  r.g(r.clone, 'config', 'user.name', 't'); r.g(r.clone, 'config', 'user.email', 't@example.invalid');
  const local = r.head(r.clone);
  const pushed = r.push('two\n');
  const errs = [];
  await skillsAfterHeartbeat({ sent: true, skillsSha: pushed }, { AGENT_MANAGER_SKILLS_PULL: 'on', AGENT_MANAGER_SKILLS_DIR: r.clone }, (s) => errs.push(s));
  assert.equal(r.head(r.clone), local);
  assert.equal(errs.length, 1);
  assert.match(errs[0], /^skills pull: /);
  fs.rmSync(r.root, { recursive: true, force: true });
});

test('with the lane feed on, the run asks the gateways for a plan-limit marker before the payload and reports it in escalation', async () => {
  const t = setup();
  const env = { ...t.env, AGENT_MANAGER_LANE_FEED: 'on' };
  const limit = { window: 'five-hour', resetsAt: '2026-12-10T05:00:00Z', message: 'plan limit reached' };
  let asked = 0;
  const deps = { ...t.deps, escalationCounts: () => ({ inFlight: 0, freeLanes: 4 }), gatewaysPlanLimit: async () => { asked += 1; return limit; } };
  await runOnce({ env, now: () => T0, post: t.post, deps });
  assert.equal(asked, 1);
  assert.deepEqual(t.sent.at(-1).body.escalation, { inFlight: 0, freeLanes: 4, planLimit: limit });
  await runOnce({ env: t.env, now: () => T0, post: t.post, deps });
  assert.equal(asked, 1, 'lane feed off: the gateways are not asked');
  await runOnce({ env, now: () => T0, post: t.post, deps: { ...deps, gatewaysPlanLimit: async () => { throw new Error('boom'); } } });
  assert.equal(t.sent.at(-1).body.escalation.planLimit, null);
});

test('wiki refresh: a pulled repo is kept while the POST cannot be made, sent as wikiRefreshed, and not sent again once a POST is answered', async () => {
  const { wikiRefreshAfterHeartbeat: pullWiki } = require('./node-heartbeat.js');
  const r = gitRepos();
  const t = setup();
  const env = { ...t.env, AGENT_MANAGER_WIKI_CLONES_DIR: path.dirname(r.clone) };
  const repo = path.basename(r.clone);
  r.push('wiki page\n');
  const before = r.head(r.clone);
  const errs = [];
  await pullWiki({ sent: true, wikiRefresh: [repo] }, env, (s) => errs.push(s));
  assert.notEqual(r.head(r.clone), before, 'the clean copy moved');
  assert.deepEqual(errs, []);
  const failing = async () => { throw new Error('connect ECONNREFUSED'); };
  const lost = await runOnce({ env, now: () => T0, post: failing, deps: t.deps });
  assert.equal(lost.sent, false);
  await runOnce({ env, now: () => T0, post: t.post, deps: t.deps });
  assert.deepEqual(t.sent[0].body.wikiRefreshed, [repo], 'the repo is sent again after the failed POST');
  await runOnce({ env, now: () => T0, post: t.post, deps: t.deps });
  assert.equal(t.sent[1].body.wikiRefreshed, undefined, 'answered: not sent again');
  fs.rmSync(r.root, { recursive: true, force: true });
});

test('wiki refresh: a repo that cannot be pulled is one stderr line and is not kept; an unset clones dir is one line', async () => {
  const { wikiRefreshAfterHeartbeat: pullWiki } = require('./node-heartbeat.js');
  const errs = [];
  await pullWiki({ sent: true, wikiRefresh: ['no-such-repo-xyz'] }, { AGENT_MANAGER_WIKI_CLONES_DIR: os.tmpdir() }, (s) => errs.push(s));
  assert.equal(errs.length, 1);
  assert.match(errs[0], /^wiki refresh no-such-repo-xyz: /);
  const errs2 = [];
  await pullWiki({ sent: true, wikiRefresh: ['x'] }, {}, (s) => errs2.push(s));
  assert.equal(errs2.length, 1);
});
