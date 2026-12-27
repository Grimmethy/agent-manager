'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { nodesDir, staleMinutes, isValidNodeId, loadNodes, loadTokens, registerNode, verifyToken, recordHeartbeat, statusOf, listNodes, sweepStale, main } = require('./node-registry.js');

const T0 = Date.UTC(2026, 10, 11, 12, 0, 0);
const MIN = 60 * 1000;
function setup(extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'node-registry-'));
  return { dir, env: { HOME: '/nonexistent-home', AGENT_MANAGER_NODES_DIR: dir, ...extra } };
}
const spec = (over = {}) => ({ id: 'grimm', address: '192.168.40.83', cores: 4, ramGb: 15, gpu: 'RX 580', allowedProviders: ['claude-haiku'], concurrencyCap: 3, ...over });

const { registerNodeProbed } = require('./node-registry.js');

test('registration probes the node first: an unreachable node persists nothing', async () => {
  const { env, dir } = setup();
  const probeDown = async () => { throw new Error('connect ECONNREFUSED'); };
  await assert.rejects(registerNodeProbed(spec(), env, { fetch: probeDown }), /nothing was registered/);
  assert.equal(fs.existsSync(path.join(dir, 'nodes.json')), false);
  assert.equal(fs.existsSync(path.join(dir, 'nodes-tokens.json')), false);
});

test('a node whose health route answers an HTTP error persists nothing', async () => {
  const { env, dir } = setup();
  await assert.rejects(registerNodeProbed(spec(), env, { fetch: async () => ({ ok: false, status: 503 }) }), /HTTP 503/);
  assert.equal(fs.existsSync(path.join(dir, 'nodes.json')), false);
});

test('a successful probe of the health route registers the node and returns its token', async () => {
  const { env } = setup();
  const probed = [];
  const out = await registerNodeProbed(spec(), env, { fetch: async (url) => { probed.push(url); return { ok: true, status: 200 }; } });
  assert.deepEqual(probed, ['http://192.168.40.83:7450/health']);
  assert.match(out.token, /^[0-9a-f]{48}$/);
  assert.equal(loadNodes(env).grimm.address, '192.168.40.83');
});

// Kills a mutant that ignores AGENT_MANAGER_NODE_PROBE_PORT (probe would always use 7450).
test('the probe uses AGENT_MANAGER_NODE_PROBE_PORT when set, and 7450 when it is not', async () => {
  const probedSet = [];
  const { env: envSet } = setup({ AGENT_MANAGER_NODE_PROBE_PORT: '7777' });
  await registerNodeProbed(spec(), envSet, { fetch: async (url) => { probedSet.push(url); return { ok: true, status: 200 }; } });
  assert.deepEqual(probedSet, ['http://192.168.40.83:7777/health']);
  const probedUnset = [];
  const { env: envUnset } = setup();
  await registerNodeProbed(spec(), envUnset, { fetch: async (url) => { probedUnset.push(url); return { ok: true, status: 200 }; } });
  assert.deepEqual(probedUnset, ['http://192.168.40.83:7450/health']);
});

// Kills a mutant that lets the environment override the spec's own probePort (precedence swapped).
test('a probePort in the spec wins over AGENT_MANAGER_NODE_PROBE_PORT', async () => {
  const { env } = setup({ AGENT_MANAGER_NODE_PROBE_PORT: '7777' });
  const probed = [];
  await registerNodeProbed(spec({ probePort: 9000 }), env, { fetch: async (url) => { probed.push(url); return { ok: true, status: 200 }; } });
  assert.deepEqual(probed, ['http://192.168.40.83:9000/health']);
});

test('the directory defaults to the global state under HOME and the override wins; the stale limit defaults to 5 minutes', () => {
  assert.equal(nodesDir({ HOME: '/home/x' }), '/home/x/.local/state/agent-manager/nodes');
  assert.equal(nodesDir({ HOME: '/home/x', AGENT_MANAGER_NODES_DIR: '/tmp/n' }), '/tmp/n');
  assert.equal(nodesDir({ HOME: '/home/x', AGENT_MANAGER_NODES_DIR: '  ' }), '/home/x/.local/state/agent-manager/nodes');
  assert.equal(staleMinutes({}), 5);
  assert.equal(staleMinutes({ AGENT_MANAGER_NODE_STALE_MIN: '12' }), 12);
  assert.equal(staleMinutes({ AGENT_MANAGER_NODE_STALE_MIN: '-1' }), 5);
  assert.equal(staleMinutes({ AGENT_MANAGER_NODE_STALE_MIN: '0' }), 5);
});

test('node ids are lowercase letters, digits and dashes, at most 31 characters, not starting with a dash', () => {
  for (const ok of ['grimm', 'wok', 'node-2', 'a', '9lives']) assert.equal(isValidNodeId(ok), true, ok);
  for (const bad of ['', '-x', 'Grimm', 'a b', '../x', 'a/b', 'x'.repeat(32), undefined, null, 5]) assert.equal(isValidNodeId(bad), false, String(bad));
});

test('registerNode stores the record, makes a token once, and keeps the token when details are updated', () => {
  const { env } = setup();
  const first = registerNode(spec(), env);
  assert.match(first.token, /^[0-9a-f]{48}$/);
  assert.equal(first.record.id, 'grimm');
  assert.equal(first.record.cores, 4);
  assert.deepEqual(first.record.allowedProviders, ['claude-haiku']);
  assert.equal(first.record.lastSeen, null);
  assert.equal(loadNodes(env).grimm.address, '192.168.40.83');
  assert.equal(loadTokens(env).grimm, first.token);
  const again = registerNode(spec({ cores: 8 }), env);
  assert.equal(again.token, null);
  assert.equal(loadNodes(env).grimm.cores, 8);
  assert.equal(loadTokens(env).grimm, first.token);
});

test('re-registering keeps the heartbeat-owned fields, capabilities and the behind clocks, and still takes the new details', () => {
  const { env, dir } = setup();
  registerNode(spec({ capabilities: { reviewCapable: true } }), env);
  recordHeartbeat({ id: 'grimm', state: 'off', load: 2, freeRamGb: 6, paused: true }, env, T0);
  const file = path.join(dir, 'nodes.json');
  const seeded = JSON.parse(fs.readFileSync(file, 'utf8'));
  seeded.grimm.behindSince = '2026-11-11T11:00:00.000Z';
  seeded.grimm.behindNotified = '2026-11-11T11:30:00.000Z';
  fs.writeFileSync(file, JSON.stringify(seeded));
  const { record } = registerNode(spec({ cores: 8 }), env);
  assert.equal(record.cores, 8);
  assert.equal(record.lastSeen, '2026-11-11T12:00:00.000Z');
  assert.equal(record.state, 'off');
  assert.equal(record.load, 2);
  assert.equal(record.freeRamGb, 6);
  assert.equal(record.paused, true);
  assert.equal(record.capabilities.reviewCapable, 'true');
  assert.equal(record.behindSince, '2026-11-11T11:00:00.000Z');
  assert.equal(record.behindNotified, '2026-11-11T11:30:00.000Z');
});

test('rotate makes a new token; the token never appears in nodes.json', () => {
  const { env, dir } = setup();
  const a = registerNode(spec(), env);
  const b = registerNode(spec(), env, { rotate: true });
  assert.notEqual(b.token, a.token);
  assert.equal(loadTokens(env).grimm, b.token);
  assert.ok(!fs.readFileSync(path.join(dir, 'nodes.json'), 'utf8').includes(b.token));
});

test('a corrupt nodes.json makes registerNode throw and leaves the file bytes unchanged', () => {
  const { env, dir } = setup();
  const file = path.join(dir, 'nodes.json');
  fs.writeFileSync(file, '{');
  assert.throws(() => registerNode(spec(), env), (e) => e.message.includes(file));
  assert.equal(fs.readFileSync(file, 'utf8'), '{');
  assert.equal(fs.existsSync(path.join(dir, 'nodes-tokens.json')), false);
});

test('a corrupt nodes-tokens.json makes registerNode throw, leaves both files unchanged, and the error holds no token', () => {
  const { env, dir } = setup();
  const { token } = registerNode(spec(), env);
  const tokensFile = path.join(dir, 'nodes-tokens.json');
  fs.writeFileSync(tokensFile, `{"grimm": "${token}"`);
  const tokensBefore = fs.readFileSync(tokensFile, 'utf8');
  const nodesBefore = fs.readFileSync(path.join(dir, 'nodes.json'), 'utf8');
  assert.throws(() => registerNode(spec({ id: 'wok' }), env), (e) => e.message.includes(tokensFile) && !e.message.includes(token));
  assert.equal(fs.readFileSync(tokensFile, 'utf8'), tokensBefore);
  assert.equal(fs.readFileSync(path.join(dir, 'nodes.json'), 'utf8'), nodesBefore);
});

test('the token file is private to the owner (mode 600)', () => {
  const { env, dir } = setup();
  registerNode(spec(), env);
  assert.equal(fs.statSync(path.join(dir, 'nodes-tokens.json')).mode & 0o777, 0o600);
});

test('registering rejects an invalid id and non-positive numbers and writes nothing', () => {
  const { env, dir } = setup();
  assert.throws(() => registerNode(spec({ id: 'Bad Id' }), env), /invalid node id/);
  assert.throws(() => registerNode(spec({ cores: 0 }), env), /cores must be a positive number/);
  assert.throws(() => registerNode(spec({ ramGb: -2 }), env), /ramGb must be a positive number/);
  assert.throws(() => registerNode(spec({ concurrencyCap: 'many' }), env), /concurrencyCap must be a positive number/);
  assert.equal(fs.existsSync(path.join(dir, 'nodes.json')), false);
});

test('verifyToken accepts the node token only', () => {
  const { env } = setup();
  const { token } = registerNode(spec(), env);
  registerNode(spec({ id: 'wok' }), env);
  assert.equal(verifyToken('grimm', token, env), true);
  assert.equal(verifyToken('grimm', token + 'x', env), false);
  assert.equal(verifyToken('grimm', token.slice(1), env), false);
  assert.equal(verifyToken('wok', token, env), false, 'another node token is not accepted');
  assert.equal(verifyToken('nobody', token, env), false);
  for (const bad of ['', undefined, null, 5]) assert.equal(verifyToken('grimm', bad, env), false);
  assert.equal(verifyToken('../x', token, env), false);
});

test('recordHeartbeat refreshes lastSeen, state, load, free RAM, paused and the address seen', () => {
  const { env } = setup();
  registerNode(spec(), env);
  const rec = recordHeartbeat({ id: 'grimm', address: '192.168.40.83', state: 'up', load: 1.5, freeRamGb: 9.25, paused: true }, env, T0);
  assert.equal(rec.lastSeen, '2026-11-11T12:00:00.000Z');
  assert.equal(rec.load, 1.5);
  assert.equal(rec.freeRamGb, 9.25);
  assert.equal(rec.paused, true);
  assert.equal(rec.lastAddress, '192.168.40.83');
  assert.equal(loadNodes(env).grimm.lastSeen, rec.lastSeen);
  assert.equal(rec.cores, 4, 'registration details are kept');
});

test('recordHeartbeat stores a valid 40-hex codeSha and listNodes shows it', () => {
  const { env } = setup();
  registerNode(spec(), env);
  const sha = 'a'.repeat(40);
  recordHeartbeat({ id: 'grimm', codeSha: sha }, env, T0);
  const listed = listNodes(env, T0).find((n) => n.id === 'grimm');
  assert.equal(listed.codeSha, sha);
  assert.equal(loadNodes(env).grimm.codeSha, sha);
});

test('recordHeartbeat stores null for an uppercase, 39-character, numeric or object codeSha', () => {
  const { env } = setup();
  registerNode(spec(), env);
  for (const bad of ['A'.repeat(40), 'a'.repeat(39), 123, {}]) {
    assert.equal(recordHeartbeat({ id: 'grimm', codeSha: bad }, env, T0).codeSha, null, String(bad));
  }
});

test('recordHeartbeat stores null for a 41-character hex codeSha', () => {
  const { env } = setup();
  registerNode(spec(), env);
  assert.equal(recordHeartbeat({ id: 'grimm', codeSha: 'a'.repeat(41) }, env, T0).codeSha, null);
  assert.equal(loadNodes(env).grimm.codeSha, null);
});

test('recordHeartbeat stores null for an array or String object wrapping a valid sha', () => {
  const { env } = setup();
  registerNode(spec(), env);
  const sha = 'a'.repeat(40);
  assert.equal(recordHeartbeat({ id: 'grimm', codeSha: [sha] }, env, T0).codeSha, null);
  // eslint-disable-next-line no-new-wrappers
  assert.equal(recordHeartbeat({ id: 'grimm', codeSha: new String(sha) }, env, T0).codeSha, null);
});

test('recordHeartbeat stores a valid 40-hex loadedSha and listNodes shows it', () => {
  const { env } = setup();
  registerNode(spec(), env);
  const sha = 'd'.repeat(40);
  recordHeartbeat({ id: 'grimm', loadedSha: sha }, env, T0);
  assert.equal(listNodes(env, T0).find((n) => n.id === 'grimm').loadedSha, sha);
  assert.equal(loadNodes(env).grimm.loadedSha, sha);
});

test('recordHeartbeat stores null for an uppercase, 39-character, 41-character, numeric, array or object loadedSha', () => {
  const { env } = setup();
  registerNode(spec(), env);
  const sha = 'd'.repeat(40);
  for (const bad of ['D'.repeat(40), 'd'.repeat(39), 'd'.repeat(41), 123, [sha], {}]) {
    assert.equal(recordHeartbeat({ id: 'grimm', loadedSha: bad }, env, T0).loadedSha, null, String(bad));
  }
});

test('a heartbeat without a loadedSha key clears a previously stored one', () => {
  const { env } = setup();
  registerNode(spec(), env);
  recordHeartbeat({ id: 'grimm', loadedSha: 'e'.repeat(40) }, env, T0);
  assert.equal(recordHeartbeat({ id: 'grimm' }, env, T0 + MIN).loadedSha, null);
});

test('a heartbeat without a codeSha key clears a previously stored one', () => {
  const { env } = setup();
  registerNode(spec(), env);
  recordHeartbeat({ id: 'grimm', codeSha: 'b'.repeat(40) }, env, T0);
  assert.equal(recordHeartbeat({ id: 'grimm' }, env, T0 + MIN).codeSha, null);
});

test('codeSha does not change the other heartbeat fields', () => {
  const { env: envA } = setup();
  const { env: envB } = setup();
  registerNode(spec(), envA);
  registerNode(spec(), envB);
  const payload = { id: 'grimm', state: 'up', load: 1.25, freeRamGb: 7.5, paused: true };
  const without = recordHeartbeat(payload, envA, T0);
  const withSha = recordHeartbeat({ ...payload, codeSha: 'c'.repeat(40) }, envB, T0);
  for (const k of ['state', 'load', 'freeRamGb', 'paused', 'lastSeen']) assert.deepEqual(withSha[k], without[k], k);
});

test('recordHeartbeat defaults state to up, makes junk numbers null, and rejects an unknown node, a bad state and a non-boolean paused', () => {
  const { env } = setup();
  registerNode(spec(), env);
  const rec = recordHeartbeat({ id: 'grimm', load: 'high', freeRamGb: NaN }, env, T0);
  assert.equal(rec.state, 'up');
  assert.equal(rec.load, null);
  assert.equal(rec.freeRamGb, null);
  assert.equal(rec.paused, false);
  assert.throws(() => recordHeartbeat({ id: 'ghost' }, env, T0), /unknown node/);
  assert.throws(() => recordHeartbeat({ id: 'grimm', state: 'sleeping' }, env, T0), /state must be one of up, off/);
  assert.throws(() => recordHeartbeat({ id: 'grimm', paused: 'yes' }, env, T0), /paused must be true or false/);
});

// Kills a mutant that checks paused before off, which would report a paused off node as paused.
test('an off node is reported off even while its pause is active', () => {
  const { env } = setup();
  const rec = { lastSeen: new Date(T0).toISOString(), state: 'off', paused: true };
  assert.equal(statusOf(rec, env, T0 + 1000), 'off');
});

test('status is up, paused, off or stale, with the stale boundary exactly at the limit', () => {
  const { env } = setup();
  const rec = (over) => ({ lastSeen: new Date(T0).toISOString(), state: 'up', paused: false, ...over });
  assert.equal(statusOf(rec({}), env, T0 + 1000), 'up');
  assert.equal(statusOf(rec({ paused: true }), env, T0 + 1000), 'paused');
  assert.equal(statusOf(rec({ state: 'off' }), env, T0 + 1000), 'off');
  assert.equal(statusOf(rec({}), env, T0 + 5 * MIN), 'up');
  assert.equal(statusOf(rec({}), env, T0 + 5 * MIN + 1), 'stale');
  assert.equal(statusOf(rec({ state: 'off', paused: true }), env, T0 + 6 * MIN), 'stale');
  assert.equal(statusOf(rec({ lastSeen: null }), env, T0), 'stale');
  assert.equal(statusOf(rec({ lastSeen: 'yesterday' }), env, T0), 'stale');
  assert.equal(statusOf(rec({}), { AGENT_MANAGER_NODE_STALE_MIN: '1' }, T0 + 2 * MIN), 'stale');
});

test('listNodes is sorted by id and carries the computed status', () => {
  const { env } = setup();
  registerNode(spec({ id: 'wok' }), env);
  registerNode(spec(), env);
  recordHeartbeat({ id: 'grimm' }, env, T0);
  const list = listNodes(env, T0 + MIN);
  assert.deepEqual(list.map((n) => [n.id, n.status]), [['grimm', 'up'], ['wok', 'stale']]);
});

function fakeSend() {
  const sent = [];
  return { sent, send: async (msg) => { sent.push(msg); } };
}

test('sweepStale raises one urgent message for each node that was seen and has gone stale, and nothing for the rest', async () => {
  const { env } = setup();
  for (const id of ['fresh', 'quiet', 'never', 'parked']) registerNode(spec({ id }), env);
  recordHeartbeat({ id: 'fresh' }, env, T0 + 9 * MIN);
  recordHeartbeat({ id: 'quiet' }, env, T0);
  recordHeartbeat({ id: 'parked', state: 'off' }, env, T0);
  const { sent, send } = fakeSend();
  const raised = await sweepStale(env, T0 + 10 * MIN, send);
  assert.deepEqual(raised, ['quiet']);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].level, 'urgent');
  assert.equal(sent[0].key, 'stale-node:quiet');
  assert.match(sent[0].title, /quiet is not answering/);
  assert.match(sent[0].text, /10 minutes/);
});

test('with the real notifier two sweeps send exactly one message (it de-duplicates by key)', async () => {
  const { env, dir } = setup();
  registerNode(spec(), env);
  recordHeartbeat({ id: 'grimm' }, env, T0);
  const calls = [];
  const notifyEnv = { ...env, AGENT_MANAGER_PIPELINE_DIR: dir, AGENT_MANAGER_NOTIFY_URL: 'http://ntfy.test/t' };
  const { notify } = require('./notify.js');
  const send = (msg, opts) => notify(msg, { ...opts, env: notifyEnv, post: async (url, headers, body) => { calls.push({ headers, body }); } });
  await sweepStale(env, T0 + 10 * MIN, send);
  await sweepStale(env, T0 + 11 * MIN, send);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].headers.Priority, 'urgent');
});

test('a node that comes back is not reported again until it goes quiet again', async () => {
  const { env } = setup();
  registerNode(spec(), env);
  recordHeartbeat({ id: 'grimm' }, env, T0);
  const { sent, send } = fakeSend();
  await sweepStale(env, T0 + 10 * MIN, send);
  recordHeartbeat({ id: 'grimm' }, env, T0 + 11 * MIN);
  assert.deepEqual(await sweepStale(env, T0 + 12 * MIN, send), []);
  assert.equal(sent.length, 1);
});

test('the CLI registers a node and prints the record and the token once, lists nodes, and rejects bad usage', () => {
  const { env } = setup();
  const out = [];
  const log = (s) => out.push(s);
  assert.equal(main(['register', 'grimm', '--address', '192.168.40.83', '--cores', '4', '--ram-gb', '15', '--gpu', 'RX 580', '--providers', 'claude-haiku, claude-sonnet', '--cap', '3'], env, log), 0);
  const printed = JSON.parse(out[0]);
  assert.match(printed.token, /^[0-9a-f]{48}$/);
  assert.deepEqual(printed.record.allowedProviders, ['claude-haiku', 'claude-sonnet']);
  assert.equal(printed.record.concurrencyCap, 3);
  assert.equal(main(['register', 'grimm'], env, log), 0);
  assert.equal(JSON.parse(out[1]).token, null);
  assert.equal(main(['register', 'grimm', '--rotate'], env, log), 0);
  assert.match(JSON.parse(out[2]).token, /^[0-9a-f]{48}$/);
  assert.equal(main(['list'], env, log), 0);
  assert.deepEqual(JSON.parse(out[3]).map((n) => n.id), ['grimm']);
  const realErr = process.stderr.write;
  process.stderr.write = () => true;
  try {
    assert.equal(main([], env, log), 2);
    assert.equal(main(['frobnicate'], env, log), 2);
  } finally {
    process.stderr.write = realErr;
  }
  assert.throws(() => main(['register', 'Bad Id'], env, log), /invalid node id/);
});

test('re-registering a node that has been heard from keeps everything it reported, and an over-long address is cut to 64 characters', () => {
  const { env } = setup();
  registerNode(spec(), env);
  recordHeartbeat({ id: 'grimm', address: '192.168.40.83', state: 'off', load: 2.5, freeRamGb: 8, paused: true }, env, T0);
  const { record } = registerNode(spec({ cores: 6 }), env);
  assert.equal(record.cores, 6);
  assert.equal(record.lastSeen, '2026-11-11T12:00:00.000Z');
  assert.equal(record.lastAddress, '192.168.40.83');
  assert.equal(record.state, 'off');
  assert.equal(record.load, 2.5);
  assert.equal(record.freeRamGb, 8);
  assert.equal(record.paused, true);
  const long = recordHeartbeat({ id: 'grimm', address: 'x'.repeat(200) }, env, T0);
  assert.equal(long.lastAddress.length, 64);
});

// behindSince: the heartbeat clock of a node whose code differs from what wok published.
const WOK = 'a'.repeat(40);
const OLD = 'b'.repeat(40);
function publishSha(s, sha) {
  const dir = path.join(s.dir, 'pub');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'latest.json'), JSON.stringify(sha === undefined ? [] : [{ repo: 'agent-manager', sha, bundle: 'x.bundle', branch: 'master' }]));
  s.env.AGENT_MANAGER_CODE_PUBLISH_DIR = dir;
}
const behind = (s) => loadNodes(s.env).grimm.behindSince;

test('behindSince: the first mismatching heartbeat sets it to the heartbeat time and reports no previous stamp', () => {
  const s = setup(); registerNode(spec(), s.env); publishSha(s, WOK);
  const r = recordHeartbeat({ id: 'grimm', codeSha: OLD }, s.env, T0);
  assert.equal(behind(s), new Date(T0).toISOString());
  assert.equal(r.previousBehindSince, null);
  assert.equal(loadNodes(s.env).grimm.previousBehindSince, undefined);
});

test('behindSince: a later mismatch keeps the first time and reports it as the previous stamp', () => {
  const s = setup(); registerNode(spec(), s.env); publishSha(s, WOK);
  recordHeartbeat({ id: 'grimm', codeSha: OLD }, s.env, T0);
  const r = recordHeartbeat({ id: 'grimm', codeSha: OLD }, s.env, T0 + 40 * MIN);
  assert.equal(behind(s), new Date(T0).toISOString());
  assert.equal(r.previousBehindSince, new Date(T0).toISOString());
});

test('behindSince: a matching heartbeat clears it, still reports the stamp it cleared, and a new mismatch starts a new clock', () => {
  const s = setup(); registerNode(spec(), s.env); publishSha(s, WOK);
  recordHeartbeat({ id: 'grimm', codeSha: OLD }, s.env, T0);
  const r = recordHeartbeat({ id: 'grimm', codeSha: WOK }, s.env, T0 + MIN);
  assert.equal(behind(s), undefined);
  assert.equal('behindSince' in loadNodes(s.env).grimm, false);
  assert.equal(r.previousBehindSince, new Date(T0).toISOString());
  recordHeartbeat({ id: 'grimm', codeSha: OLD }, s.env, T0 + 2 * MIN);
  assert.equal(behind(s), new Date(T0 + 2 * MIN).toISOString());
});

test('behindSince: an unknown sha on either side changes nothing (no latest.json, no entry, bad sha, node sha missing)', () => {
  const s = setup(); registerNode(spec(), s.env);
  s.env.AGENT_MANAGER_CODE_PUBLISH_DIR = path.join(s.dir, 'nothing-here');
  recordHeartbeat({ id: 'grimm', codeSha: OLD }, s.env, T0);
  assert.equal(behind(s), undefined);
  publishSha(s, undefined);
  recordHeartbeat({ id: 'grimm', codeSha: OLD }, s.env, T0);
  assert.equal(behind(s), undefined);
  publishSha(s, 'not-a-sha');
  recordHeartbeat({ id: 'grimm', codeSha: OLD }, s.env, T0);
  assert.equal(behind(s), undefined);
  publishSha(s, WOK);
  recordHeartbeat({ id: 'grimm', codeSha: OLD }, s.env, T0);
  assert.equal(behind(s), new Date(T0).toISOString());
  recordHeartbeat({ id: 'grimm' }, s.env, T0 + MIN);
  assert.equal(behind(s), new Date(T0).toISOString());
});

test('behindSince: the published list is found through AGENT_MANAGER_PIPELINE_DIR/code-publish and survives a reload', () => {
  const s = setup({ AGENT_MANAGER_PIPELINE_DIR: path.join(os.tmpdir(), `pd-${process.pid}-${Date.now()}`) });
  registerNode(spec(), s.env);
  const dir = path.join(s.env.AGENT_MANAGER_PIPELINE_DIR, 'code-publish');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'latest.json'), JSON.stringify([{ repo: 'other', sha: 'c'.repeat(40) }, { repo: 'agent-manager', sha: WOK }]));
  recordHeartbeat({ id: 'grimm', codeSha: OLD }, s.env, T0);
  assert.equal(listNodes(s.env, T0).find((n) => n.id === 'grimm').behindSince, new Date(T0).toISOString());
});

test('behindSince: a node that reports no codeSha is never stamped, even when wok has published one', () => {
  const s = setup(); registerNode(spec(), s.env); publishSha(s, WOK);
  recordHeartbeat({ id: 'grimm' }, s.env, T0);
  recordHeartbeat({ id: 'grimm', codeSha: 'not-hex' }, s.env, T0 + MIN);
  assert.equal('behindSince' in loadNodes(s.env).grimm, false);
});

// Escalation lanes (owner 2026-12-09): the node's report and, from it and the record's concurrencyCap, how many more carries fit now.
test('recordHeartbeat stores the escalation report and escalationFree = min(cap - in flight, free lanes); no or a bad report drops both', () => {
  const { env } = setup();
  registerNode(spec(), env);
  let rec = recordHeartbeat({ id: 'grimm', escalation: { inFlight: 1, freeLanes: 5 } }, env, T0);
  assert.deepEqual([rec.escalation, rec.escalationFree], [{ inFlight: 1, freeLanes: 5 }, 2]);
  assert.equal(recordHeartbeat({ id: 'grimm', escalation: { inFlight: 0, freeLanes: 1 } }, env, T0).escalationFree, 1);
  assert.equal(recordHeartbeat({ id: 'grimm', escalation: { inFlight: 4, freeLanes: 3 } }, env, T0).escalationFree, 0);
  assert.equal(loadNodes(env).grimm.escalationFree, 0);
  for (const bad of [undefined, null, 'x', { inFlight: -1, freeLanes: 2 }, { inFlight: 1 }, { inFlight: 1.5, freeLanes: 2 }]) {
    rec = recordHeartbeat({ id: 'grimm', escalation: bad }, env, T0);
    assert.equal('escalation' in rec || 'escalationFree' in rec, false, JSON.stringify(bad));
    assert.equal('escalationFree' in loadNodes(env).grimm, false);
  }
  const { env: env2 } = setup();
  registerNode(spec({ concurrencyCap: undefined }), env2);
  assert.equal(recordHeartbeat({ id: 'grimm', escalation: { inFlight: 0, freeLanes: 4 } }, env2, T0).escalationFree, 0, 'no cap, no room');
});

test('a plan-limit marker in the escalation report leaves no room for a carry and is kept on the record; it clears with the next report without one', () => {
  const { env } = setup();
  registerNode(spec(), env);
  let rec = recordHeartbeat({ id: 'grimm', escalation: { inFlight: 0, freeLanes: 4, planLimit: { window: 'five-hour', resetsAt: '2026-12-10T05:00:00Z', message: 'x'.repeat(500) } } }, env, T0);
  assert.equal(rec.escalationFree, 0);
  assert.deepEqual(rec.escalation, { inFlight: 0, freeLanes: 4, planLimit: { window: 'five-hour', resetsAt: '2026-12-10T05:00:00Z' } });
  rec = recordHeartbeat({ id: 'grimm', escalation: { inFlight: 0, freeLanes: 4, planLimit: null } }, env, T0);
  assert.equal(rec.escalationFree, 3);
  assert.deepEqual(rec.escalation, { inFlight: 0, freeLanes: 4 });
  for (const junk of ['spent', ['x'], 7]) assert.equal(recordHeartbeat({ id: 'grimm', escalation: { inFlight: 0, freeLanes: 4, planLimit: junk } }, env, T0).escalationFree, 3, JSON.stringify(junk));
});
