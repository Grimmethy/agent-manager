'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { switchDir, isValidWorkerId, isDisabled, setDisabled, listDisabled, PAUSE_SCOPES, readPause, setPause, clearPause, pauseStatus } = require('./worker-switch.js');

const CLI = path.join(__dirname, 'worker-switch.js');
const tmpEnv = () => ({ HOME: '/nonexistent-home', AGENT_MANAGER_DISABLED_WORKERS_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'worker-switch-')) });

test('the directory defaults to the global agent-manager state under HOME, and the override variable wins', () => {
  assert.equal(switchDir({ HOME: '/home/someone' }), '/home/someone/.local/state/agent-manager/disabled-workers');
  assert.equal(switchDir({ HOME: '/home/someone', AGENT_MANAGER_DISABLED_WORKERS_DIR: '/tmp/elsewhere' }), '/tmp/elsewhere');
  assert.equal(switchDir({ HOME: '/home/someone', AGENT_MANAGER_DISABLED_WORKERS_DIR: '   ' }), '/home/someone/.local/state/agent-manager/disabled-workers');
});

test('a worker id round-trips: off, listed, on again; enabling a worker that is not off is a no-op', () => {
  const env = tmpEnv();
  assert.equal(isDisabled('worker-cloud', env), false);
  assert.equal(setDisabled('worker-cloud', true, env), true);
  assert.equal(isDisabled('worker-cloud', env), true);
  assert.equal(setDisabled('worker-3090', true, env), true);
  assert.deepEqual(listDisabled(env), ['worker-3090', 'worker-cloud']);
  const body = JSON.parse(fs.readFileSync(path.join(switchDir(env), 'worker-cloud'), 'utf8'));
  assert.match(body.disabledAt, /^\d{4}-\d\d-\d\dT/);
  assert.equal(setDisabled('worker-cloud', false, env), false);
  assert.equal(isDisabled('worker-cloud', env), false);
  assert.deepEqual(listDisabled(env), ['worker-3090']);
  assert.doesNotThrow(() => setDisabled('worker-cloud', false, env));
  assert.doesNotThrow(() => setDisabled('worker-p40', false, env));
});

test('only worker-<letters or digits> ids are valid; anything that could escape the directory is rejected and never reported off', () => {
  const env = tmpEnv();
  for (const bad of ['', 'worker-', 'WORKER-1', 'worker-1.json', '../x', 'worker-1/../../x', 'worker-1/x', 'reviewer', 'watchdog', undefined, null, 5]) {
    assert.equal(isValidWorkerId(bad), false, String(bad));
    assert.equal(isDisabled(bad, env), false, `${String(bad)} must never read as off`);
    assert.throws(() => setDisabled(bad, true, env), /invalid worker id/);
  }
  assert.ok(!fs.existsSync(switchDir(env)) || fs.readdirSync(switchDir(env)).length === 0, 'nothing was written for an invalid id');
  for (const good of ['worker-3090', 'worker-p40', 'worker-rx580', 'worker-cloud']) assert.equal(isValidWorkerId(good), true, good);
});

test('listDisabled ignores stray files and a missing directory', () => {
  const env = tmpEnv();
  assert.deepEqual(listDisabled({ ...env, AGENT_MANAGER_DISABLED_WORKERS_DIR: path.join(env.AGENT_MANAGER_DISABLED_WORKERS_DIR, 'missing') }), []);
  setDisabled('worker-cloud', true, env);
  fs.writeFileSync(path.join(switchDir(env), 'README'), 'x');
  fs.writeFileSync(path.join(switchDir(env), 'worker-1.json'), 'x');
  assert.deepEqual(listDisabled(env), ['worker-cloud']);
});

test('CLI: exit codes and output for is-disabled, disable, enable, list and dir, and nothing else on stdout', () => {
  const env = tmpEnv();
  const run = (...args) => spawnSync(process.execPath, [CLI, ...args], { env: { PATH: process.env.PATH, ...env }, encoding: 'utf8' });
  assert.equal(run('is-disabled', 'worker-cloud').status, 1);
  assert.equal(run('disable', 'worker-cloud').status, 0);
  const off = run('is-disabled', 'worker-cloud');
  assert.equal(off.status, 0);
  assert.equal(off.stdout, '');
  assert.equal(run('is-disabled', '../etc').status, 1);
  assert.equal(JSON.parse(run('list').stdout).join(), 'worker-cloud');
  assert.equal(run('dir').stdout.trim(), env.AGENT_MANAGER_DISABLED_WORKERS_DIR);
  assert.equal(run('enable', 'worker-cloud').status, 0);
  assert.equal(run('is-disabled', 'worker-cloud').status, 1);
  const bad = run('disable', '../etc');
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /invalid worker id/);
  assert.equal(run('bogus').status, 2);
});

// ---- machine pauses (node and global scopes) ----

const T0 = Date.UTC(2026, 10, 11, 12, 0, 0);
const cli = (env, ...args) => spawnSync('node', [CLI, ...args], { env: { ...process.env, ...env }, encoding: 'utf8' });

test('the pause scopes are node, global and sweeps', () => {
  assert.deepEqual(PAUSE_SCOPES, ['node', 'global', 'sweeps']);
});

test('setPause writes a marker with scope, reason, source, setAt and expiresAt, and readPause returns it', () => {
  const env = tmpEnv();
  const marker = setPause('node', { reason: 'site in use', source: 'site-traffic', ttlMin: 10 }, env, T0);
  assert.deepEqual(marker, { scope: 'node', reason: 'site in use', source: 'site-traffic', setAt: '2026-11-11T12:00:00.000Z', expiresAt: '2026-11-11T12:10:00.000Z' });
  assert.deepEqual(readPause('node', env, T0 + 1000), marker);
  assert.equal(readPause('global', env, T0), null);
  const onDisk = JSON.parse(fs.readFileSync(path.join(switchDir(env), '_pause-node'), 'utf8'));
  assert.deepEqual(onDisk, marker);
});

test('a pause without ttlMin never expires, and the source defaults to operator and the reason to empty', () => {
  const env = tmpEnv();
  const marker = setPause('global', {}, env, T0);
  assert.equal(marker.expiresAt, null);
  assert.equal(marker.source, 'operator');
  assert.equal(marker.reason, '');
  assert.notEqual(readPause('global', env, T0 + 365 * 24 * 3600 * 1000), null);
});

test('a pause expires by itself: active just before expiresAt, gone at and after it', () => {
  const env = tmpEnv();
  setPause('node', { ttlMin: 10 }, env, T0);
  assert.notEqual(readPause('node', env, T0 + 10 * 60 * 1000 - 1), null);
  assert.equal(readPause('node', env, T0 + 10 * 60 * 1000), null);
  assert.equal(readPause('node', env, T0 + 60 * 60 * 1000), null);
  assert.equal(isDisabled('worker-3090', env, T0 + 11 * 60 * 1000), false);
});

test('setPause replaces an existing marker of the same scope', () => {
  const env = tmpEnv();
  setPause('node', { reason: 'first', source: 'a' }, env, T0);
  setPause('node', { reason: 'second', source: 'b', ttlMin: 5 }, env, T0 + 1000);
  const m = readPause('node', env, T0 + 2000);
  assert.equal(m.reason, 'second');
  assert.equal(m.source, 'b');
  assert.equal(m.setAt, '2026-11-11T12:00:01.000Z');
});

test('clearPause removes the marker and reports whether there was one; a second clear is a no-op', () => {
  const env = tmpEnv();
  setPause('node', {}, env, T0);
  assert.equal(clearPause('node', env), true);
  assert.equal(readPause('node', env, T0), null);
  assert.equal(clearPause('node', env), false);
  assert.equal(clearPause('global', env), false);
});

test('an unknown scope or a bad ttlMin throws, and an unknown scope reads as null', () => {
  const env = tmpEnv();
  for (const bad of ['', 'all', 'worker-1', undefined, null, '../x']) {
    assert.throws(() => setPause(bad, {}, env, T0), /invalid pause scope/);
    assert.throws(() => clearPause(bad, env), /invalid pause scope/);
    assert.equal(readPause(bad, env, T0), null);
  }
  for (const bad of [0, -5, NaN, 'abc', Infinity]) {
    assert.throws(() => setPause('node', { ttlMin: bad }, env, T0), /invalid ttlMin/);
  }
  assert.equal(fs.existsSync(path.join(switchDir(env), '_pause-node')), false);
});

test('a missing, unreadable, malformed or bad-expiry marker file means not paused', () => {
  const env = tmpEnv();
  const dir = switchDir(env);
  fs.mkdirSync(dir, { recursive: true });
  assert.equal(readPause('node', env, T0), null);
  for (const [name, body] of [['not json', '{oops'], ['array', '[1]'], ['null', 'null'], ['string', '"x"'], ['bad expiry', '{"scope":"node","expiresAt":"never"}'], ['empty', '']]) {
    fs.writeFileSync(path.join(dir, '_pause-node'), body);
    assert.equal(readPause('node', env, T0), null, name);
    assert.equal(isDisabled('worker-3090', env, T0), false, `${name} must not stall the pipeline`);
  }
});

test('isDisabled is true for any valid worker under a node pause or a global pause, and false again after resume', () => {
  const env = tmpEnv();
  assert.equal(isDisabled('worker-3090', env, T0), false);
  setPause('node', { ttlMin: 10 }, env, T0);
  assert.equal(isDisabled('worker-3090', env, T0 + 1000), true);
  assert.equal(isDisabled('worker-cloud', env, T0 + 1000), true);
  clearPause('node', env);
  assert.equal(isDisabled('worker-3090', env, T0 + 1000), false);
  setPause('global', {}, env, T0);
  assert.equal(isDisabled('worker-3090', env, T0 + 1000), true);
  clearPause('global', env);
  assert.equal(isDisabled('worker-3090', env, T0 + 1000), false);
});

test('a pause never makes an invalid id read as off', () => {
  const env = tmpEnv();
  setPause('node', {}, env, T0);
  for (const bad of ['', 'reviewer', 'watchdog', '../x', undefined, null]) assert.equal(isDisabled(bad, env, T0), false, String(bad));
});

test('the pause markers are not worker ids: listDisabled ignores them and a worker marker still works under a pause', () => {
  const env = tmpEnv();
  setDisabled('worker-cloud', true, env);
  setPause('node', {}, env, T0);
  setPause('global', {}, env, T0);
  assert.deepEqual(listDisabled(env), ['worker-cloud']);
  assert.equal(isValidWorkerId('_pause-node'), false);
  assert.equal(isDisabled('worker-cloud', env, T0), true);
});

test('pauseStatus reports both scopes and the disabled workers; expired scopes show as null', () => {
  const env = tmpEnv();
  setDisabled('worker-3090', true, env);
  const n = setPause('node', { reason: 'r', ttlMin: 1 }, env, T0);
  setPause('global', { ttlMin: 30 }, env, T0);
  const live = pauseStatus(env, T0 + 1000);
  assert.deepEqual(live.node, n);
  assert.equal(live.global.scope, 'global');
  assert.deepEqual(live.workers, ['worker-3090']);
  const later = pauseStatus(env, T0 + 5 * 60 * 1000);
  assert.equal(later.node, null);
  assert.notEqual(later.global, null);
});

test('CLI pause with options writes the marker; pause-status prints it; is-disabled follows it; resume clears it', () => {
  const env = tmpEnv();
  let r = cli(env, 'pause', 'node', '--reason', 'site in use', '--source', 'site-traffic', '--ttl-min', '10');
  assert.equal(r.status, 0, r.stderr);
  r = cli(env, 'pause-status');
  const status = JSON.parse(r.stdout);
  assert.equal(status.node.reason, 'site in use');
  assert.equal(status.node.source, 'site-traffic');
  assert.equal(status.global, null);
  assert.equal(cli(env, 'is-disabled', 'worker-3090').status, 0);
  assert.equal(cli(env, 'resume', 'node').status, 0);
  assert.equal(cli(env, 'is-disabled', 'worker-3090').status, 1);
  assert.equal(JSON.parse(cli(env, 'pause-status').stdout).node, null);
});

test('CLI pause without options pauses without expiry; a bad scope or bad ttl exits 2 and writes nothing', () => {
  const env = tmpEnv();
  assert.equal(cli(env, 'pause', 'global').status, 0);
  assert.equal(JSON.parse(cli(env, 'pause-status').stdout).global.expiresAt, null);
  for (const args of [['pause', 'everything'], ['pause'], ['resume', 'x'], ['pause', 'node', '--ttl-min', 'abc'], ['pause', 'node', '--ttl-min', '0'], ['pause', 'node', '--ttl-min', '-3']]) {
    const r = cli(env, ...args);
    assert.equal(r.status, 2, args.join(' '));
  }
  assert.equal(fs.existsSync(path.join(switchDir(env), '_pause-node')), false);
});

test('a scope that tries to climb out of the directory reads as not paused', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-switch-escape-'));
  const env = { HOME: '/nonexistent-home', AGENT_MANAGER_DISABLED_WORKERS_DIR: path.join(root, 'switch') };
  fs.mkdirSync(env.AGENT_MANAGER_DISABLED_WORKERS_DIR, { recursive: true });
  fs.writeFileSync(path.join(root, 'x'), JSON.stringify({ scope: 'node', expiresAt: null }));
  assert.equal(readPause('node/../../x', env, T0), null);
});

test('a clock that is not a number falls back to the real time, and a Date works as a clock', () => {
  const env = tmpEnv();
  const before = Date.now();
  const marker = setPause('node', { ttlMin: 5 }, env, 'garbage');
  assert.ok(Date.parse(marker.setAt) >= before - 5 && Date.parse(marker.setAt) <= Date.now() + 5);
  const dated = setPause('global', { ttlMin: 5 }, env, new Date(T0));
  assert.equal(dated.setAt, '2026-11-11T12:00:00.000Z');
  assert.notEqual(readPause('global', env, new Date(T0 + 1000)), null);
  assert.equal(readPause('global', env, new Date(T0 + 6 * 60 * 1000)), null);
});

// --- 'on until': a lane switched on for a set time, with no maximum and no default (owner 2026-11-30) ---
const { readEnabledUntil, setEnabledUntil, clearEnabledUntil, expireIfDue } = require('./worker-switch.js');
const U0 = Date.parse('2026-11-30T12:00:00.000Z');
const HOUR = 3600 * 1000;
const iso = (ms) => new Date(ms).toISOString();

test('a lane with no on-until file has no limit: it is on, now and a year from now', () => {
  const env = tmpEnv();
  assert.equal(readEnabledUntil('worker-cloud2', env), null);
  assert.equal(isDisabled('worker-cloud2', env, U0), false);
  assert.equal(isDisabled('worker-cloud2', env, U0 + 365 * 24 * HOUR), false);
  assert.equal(expireIfDue('worker-cloud2', env, U0 + 365 * 24 * HOUR), false);
  assert.deepEqual(fs.readdirSync(switchDir(env)), []);
});

test('setEnabledUntil writes <id>.until with until, setAt and source; any length of time is accepted; a bad id or time throws', () => {
  const env = tmpEnv();
  const m = setEnabledUntil('worker-cloud2', iso(U0 + 12 * HOUR), 'dashboard', env, U0);
  assert.deepEqual(m, { until: '2026-12-01T00:00:00.000Z', setAt: '2026-11-30T12:00:00.000Z', source: 'dashboard' });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(switchDir(env), 'worker-cloud2.until'), 'utf8')), m);
  assert.deepEqual(readEnabledUntil('worker-cloud2', env), m);
  assert.equal(setEnabledUntil('worker-cloud2', iso(U0 + 5000 * HOUR), undefined, env, U0).source, 'operator');          // far beyond a week: no maximum
  assert.equal(readEnabledUntil('worker-cloud2', env).until, iso(U0 + 5000 * HOUR));
  assert.throws(() => setEnabledUntil('../evil', iso(U0), 'x', env), /invalid worker id/);
  assert.throws(() => setEnabledUntil('worker-cloud2', 'tomorrow-ish', 'x', env), /until must be a date/);
  assert.throws(() => setEnabledUntil('worker-cloud2', 12, 'x', env), /until must be a date/);
});

test('before the time the lane is on; after it the lane is off, and expireIfDue turns the time into the normal marker once', () => {
  const env = tmpEnv();
  setEnabledUntil('worker-cloud2', iso(U0 + 12 * HOUR), 'dashboard', env, U0);
  assert.equal(isDisabled('worker-cloud2', env, U0 + 11 * HOUR), false);
  assert.equal(expireIfDue('worker-cloud2', env, U0 + 11 * HOUR), false);
  assert.deepEqual(listDisabled(env), [], 'the .until file is not a disabled worker');
  assert.equal(isDisabled('worker-cloud2', env, U0 + 12 * HOUR), true, 'off from the very time, even before a tick wrote the marker');
  assert.equal(expireIfDue('worker-cloud2', env, U0 + 12 * HOUR + 1), true);
  assert.deepEqual(listDisabled(env), ['worker-cloud2']);
  const marker = JSON.parse(fs.readFileSync(path.join(switchDir(env), 'worker-cloud2'), 'utf8'));
  assert.deepEqual([marker.reason, marker.until], ['on-until-passed', '2026-12-01T00:00:00.000Z']);
  assert.equal(fs.existsSync(path.join(switchDir(env), 'worker-cloud2.until')), false);
  assert.equal(expireIfDue('worker-cloud2', env, U0 + 13 * HOUR), false, 'nothing left to expire');
  // switched on again by hand: no stale time undoes it
  setDisabled('worker-cloud2', false, env);
  assert.equal(isDisabled('worker-cloud2', env, U0 + 100 * HOUR), false);
});

test('switching a lane off clears its limit, and clearEnabledUntil gives it no limit; other lanes are untouched', () => {
  const env = tmpEnv();
  setEnabledUntil('worker-cloud2', iso(U0 + HOUR), 'dashboard', env, U0);
  setEnabledUntil('worker-cloud3', iso(U0 + HOUR), 'dashboard', env, U0);
  setDisabled('worker-cloud2', true, env);
  assert.equal(readEnabledUntil('worker-cloud2', env), null);
  setDisabled('worker-cloud2', false, env);
  assert.equal(isDisabled('worker-cloud2', env, U0 + 2 * HOUR), false, 'on again with no limit');
  assert.equal(isDisabled('worker-cloud3', env, U0 + 2 * HOUR), true);
  clearEnabledUntil('worker-cloud3', env);
  clearEnabledUntil('worker-cloud3', env);                                      // twice: no error
  assert.equal(isDisabled('worker-cloud3', env, U0 + 2 * HOUR), false);
});

test('a broken on-until file is no limit: it neither switches the lane off nor is it expired', () => {
  const env = tmpEnv();
  fs.mkdirSync(switchDir(env), { recursive: true });
  for (const text of ['{not json', JSON.stringify({ until: 'soon' }), JSON.stringify({ setAt: iso(U0) }), JSON.stringify([iso(U0)]), '']) {
    fs.writeFileSync(path.join(switchDir(env), 'worker-cloud2.until'), text);
    assert.equal(readEnabledUntil('worker-cloud2', env), null, text);
    assert.equal(isDisabled('worker-cloud2', env, U0 + 9999 * HOUR), false, text);
    assert.equal(expireIfDue('worker-cloud2', env, U0 + 9999 * HOUR), false, text);
  }
  assert.deepEqual(listDisabled(env), []);
});

test('CLI: until, until-show, until-clear and expire; is-disabled is what the tick asks and it writes the marker when the time has passed', () => {
  const env = tmpEnv();
  const run = (...args) => spawnSync('node', [CLI, ...args], { env: { ...process.env, ...env }, encoding: 'utf8' });
  const past = iso(Date.now() - 60 * 1000); const future = iso(Date.now() + 3600 * 1000);
  assert.equal(run('until', 'worker-cloud2', future, '--source', 'test').status, 0);
  assert.equal(JSON.parse(run('until-show', 'worker-cloud2').stdout).source, 'test');
  assert.equal(run('is-disabled', 'worker-cloud2').status, 1, 'on: the time is ahead');
  assert.equal(run('expire', 'worker-cloud2').stdout.trim(), 'false');
  assert.equal(run('until', 'worker-cloud2', past).status, 0);
  assert.equal(run('is-disabled', 'worker-cloud2').status, 0, 'off: the time has passed');
  assert.deepEqual(listDisabled(env), ['worker-cloud2'], 'the tick\'s own question wrote the normal marker');
  assert.equal(run('until-show', 'worker-cloud2').stdout.trim(), 'null');
  assert.equal(run('until', 'worker-cloud2', 'not-a-time').status, 1);
  run('enable', 'worker-cloud2'); run('until', 'worker-cloud2', future);
  assert.equal(run('until-clear', 'worker-cloud2').status, 0);
  assert.equal(run('until-show', 'worker-cloud2').stdout.trim(), 'null');
  assert.equal(run('is-disabled', 'worker-cloud2').status, 1);
});

// --- isSwitchedOff: the lane's own switch only (used to stop a switched-off cloud lane's calls) ---
test('isSwitchedOff is true for the lane marker or a passed on-until time, and false under a node or global pause alone', () => {
  const sw = require('./worker-switch.js');
  const env = tmpEnv();
  assert.equal(sw.isSwitchedOff('worker-cloud2', env), false);
  sw.setDisabled('worker-cloud2', true, env);
  assert.equal(sw.isSwitchedOff('worker-cloud2', env), true);
  assert.equal(sw.isSwitchedOff('worker-3090', env), false);
  sw.setDisabled('worker-cloud2', false, env);
  assert.equal(sw.isSwitchedOff('worker-cloud2', env), false);
  const now = Date.parse('2026-12-01T12:00:00Z');
  sw.setEnabledUntil('worker-cloud2', '2026-12-01T11:00:00Z', 'test', env);
  assert.equal(sw.isSwitchedOff('worker-cloud2', env, now), true, 'the on-until time has passed');
  assert.equal(sw.isSwitchedOff('worker-cloud2', env, Date.parse('2026-12-01T10:00:00Z')), false);
  sw.clearEnabledUntil('worker-cloud2', env);
  sw.setPause('global', { reason: 'test', source: 'test' }, env);
  assert.notEqual(sw.readPause('global', env), null);
  assert.equal(sw.isDisabled('worker-cloud2', env), true, 'a pause still disables the lane for claiming');
  assert.equal(sw.isSwitchedOff('worker-cloud2', env), false, 'but it is not the lane switch: running tasks finish');
  assert.equal(sw.isSwitchedOff('../etc', env), false);
});

// --- lane-scoped node pause: setPause stores an optional lanes list; nodePauseHolds holds only those lanes ---
test('setPause stores an optional lanes list on the node pause marker', () => {
  const env = tmpEnv();
  const marker = setPause('node', { reason: 'test', source: 'test', lanes: ['worker-a', 'worker-b'] }, env);
  assert.deepEqual(marker.lanes, ['worker-a', 'worker-b']);
  assert.deepEqual(readPause('node', env).lanes, ['worker-a', 'worker-b']);
  clearPause('node', env);
  const plain = setPause('node', { reason: 'test', source: 'test' }, env);
  assert.equal(plain.lanes, undefined, 'no lanes key without a list');
});

test('setPause throws for lanes that is not a list of non-empty names', () => {
  const env = tmpEnv();
  assert.throws(() => setPause('node', { lanes: 'worker-a' }, env), /invalid lanes/);
  assert.throws(() => setPause('node', { lanes: [42] }, env), /invalid lanes/);
  assert.throws(() => setPause('node', { lanes: ['  '] }, env), /invalid lanes/);
  assert.equal(readPause('node', env), null, 'nothing is written when the list is invalid');
});

test('setPause removes duplicate lane ids', () => {
  const env = tmpEnv();
  const marker = setPause('node', { lanes: ['worker-a', 'worker-a', 'worker-b'] }, env);
  assert.deepEqual(marker.lanes, ['worker-a', 'worker-b']);
});

test('a node pause with lanes [a] holds lane a and not lane b; without lanes it holds every lane as before', () => {
  const { nodePauseHolds } = require('./worker-switch.js');
  const env = tmpEnv();
  setPause('node', { reason: 'test', source: 'test', lanes: ['worker-a'] }, env);
  assert.equal(nodePauseHolds('worker-a', env), true);
  assert.equal(nodePauseHolds('worker-b', env), false);
  clearPause('node', env);
  setPause('node', { reason: 'test', source: 'test' }, env);
  assert.equal(nodePauseHolds('worker-a', env), true);
  assert.equal(nodePauseHolds('worker-b', env), true);
});

test('a site-traffic pause without lanes still lets a cloud lane work', () => {
  const { nodePauseHolds } = require('./worker-switch.js');
  const env = tmpEnv();
  setPause('node', { reason: 'site', source: 'site-traffic' }, env);
  const deps = { laneById: (id) => (id === 'worker-cloud2' ? { cloud: true } : { cloud: false }) };
  assert.equal(nodePauseHolds('worker-cloud2', env, Date.now(), deps), false);
  assert.equal(nodePauseHolds('worker-3090', env, Date.now(), deps), true);
});

test('the sweeps scope writes _pause-sweeps, and clearing it removes that file', () => {
  const env = tmpEnv();
  const m = setPause('sweeps', { reason: 'maintenance', source: 'test', ttlMin: 10 }, env, T0);
  assert.equal(m.scope, 'sweeps');
  assert.equal(fs.existsSync(path.join(switchDir(env), '_pause-sweeps')), true);
  assert.deepEqual(readPause('sweeps', env, T0), m);
  assert.equal(clearPause('sweeps', env), true);
  assert.equal(fs.existsSync(path.join(switchDir(env), '_pause-sweeps')), false);
});

test('an active sweeps pause holds no lane and sets neither the node nor the global pause', () => {
  const sw = require('./worker-switch.js');
  const env = tmpEnv();
  setPause('sweeps', { reason: 'r', source: 'test' }, env, T0);
  for (const id of ['worker-3090', 'worker-cloud', 'worker-p40']) {
    assert.equal(sw.isDisabled(id, env, T0), false, id);
    assert.equal(sw.isSwitchedOff(id, env, T0), false, id);
  }
  assert.equal(readPause('node', env, T0), null);
  assert.equal(readPause('global', env, T0), null);
});

test('sweep-check exits 0 with no marker, and 10 with reason, time left and source when active', () => {
  const env = tmpEnv();
  assert.equal(cli(env, 'sweep-check').status, 0);
  setPause('sweeps', { reason: 'maintenance window', source: 'operator', ttlMin: 60 }, env);
  const r = cli(env, 'sweep-check');
  assert.equal(r.status, 10, r.stderr);
  assert.match(r.stdout, /maintenance window/);
  assert.match(r.stdout, /min left/);
  assert.match(r.stdout, /operator/);
});

test('sweep-check exits 2 for a malformed, non-object or bad-expiry sweeps marker', () => {
  const env = tmpEnv();
  fs.mkdirSync(switchDir(env), { recursive: true });
  for (const body of ['{oops', '[1]', 'x', '{"scope":"sweeps","expiresAt":"never"}']) {
    fs.writeFileSync(path.join(switchDir(env), '_pause-sweeps'), body);
    const r = cli(env, 'sweep-check');
    assert.equal(r.status, 2, body);
    assert.match(r.stderr, /sweep-check/, body);
  }
});

test('sweep-check exits 0 for a sweeps marker past its expiresAt, and leaves its bytes unchanged', () => {
  const env = tmpEnv();
  fs.mkdirSync(switchDir(env), { recursive: true });
  const file = path.join(switchDir(env), '_pause-sweeps');
  fs.writeFileSync(file, JSON.stringify({ scope: 'sweeps', reason: 'old', source: 'operator', setAt: '2020-01-01T00:00:00.000Z', expiresAt: '2020-01-01T01:00:00.000Z' }));
  const before = fs.readFileSync(file);
  assert.equal(cli(env, 'sweep-check').status, 0);
  assert.deepEqual(fs.readFileSync(file), before);
});

test('the CLI usage text lists sweep-check and the sweeps scope', () => {
  const r = cli(tmpEnv(), 'bogus');
  assert.equal(r.status, 2);
  assert.ok(r.stderr.includes('sweep-check'));
  assert.ok(r.stderr.includes('node|global|sweeps'));
});
