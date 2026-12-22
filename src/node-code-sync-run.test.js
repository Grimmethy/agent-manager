'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { syncCode } = require('./node-code-sync-run');
const { STATE_FILE, LOG_FILE, NETWORK_COOLDOWN_MS } = require('./node-code-sync');

const HEAD = 'a'.repeat(40);
const NEW = 'b'.repeat(40);
const NEWER = 'c'.repeat(40);
const T0 = Date.parse('2026-12-03T10:00:00Z');
const BUNDLE = `agent-manager-${NEW.slice(0, 8)}.bundle`;

function world(over = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'code-sync-run-'));
  const tmpRoot = path.join(dir, 'tmp');
  fs.mkdirSync(tmpRoot);
  const tokenFile = path.join(dir, 'token');
  fs.writeFileSync(tokenFile, 'secret-token\n');
  const pipelineDir = path.join(dir, 'pipeline');
  const calls = { downloads: [], gate: [], pull: [], pullSaw: null, apply: [], fetch: 0 };
  let t = T0;
  const latest = over.latest || [{ repo: 'agent-manager', sha: NEW, bundle: BUNDLE, branch: 'master' }];
  const deps = {
    env: { AGENT_MANAGER_CODE_PULL: over.mode || 'on', AGENT_MANAGER_CODE_URL: 'http://wok:7473', AGENT_MANAGER_NODE_ID: 'grimm', AGENT_MANAGER_NODE_TOKEN_FILE: tokenFile },
    nodeRepoDir: '/node/repo',
    pipelineDir,
    tmpRoot,
    now: () => t,
    run: () => `${HEAD}\n`,
    fetchJson: async () => { calls.fetch += 1; return { status: 200, text: JSON.stringify(latest) }; },
    download: async (url, headers, dest) => {
      calls.downloads.push({ url, headers, dest });
      if (over.downloadThrows) throw new Error('HTTP 404');
      fs.writeFileSync(dest, 'BUNDLE');
    },
    checkBundle: (args) => { calls.gate.push(args); return over.gate || { ok: true }; },
    pullCode: (inDir, repo) => {
      calls.pull.push({ inDir, repo });
      calls.pullSaw = { latest: fs.readFileSync(path.join(inDir, 'latest.json'), 'utf8'), bundleExists: fs.existsSync(path.join(inDir, BUNDLE)) };
      if (over.pullThrows) throw new Error('import exploded');
      return over.pull || { mode: 'on', applied: true, sha: NEW, planned: true };
    },
  };
  return { dir, tmpRoot, deps, calls, pipelineDir, setNow: (v) => { t = v; }, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}
const inst = (w, f) => path.join(w.pipelineDir, 'instances', f);
const logOf = (w) => { try { return fs.readFileSync(inst(w, LOG_FILE), 'utf8'); } catch (e) { return ''; } };
const stateOf = (w) => { try { return JSON.parse(fs.readFileSync(inst(w, STATE_FILE), 'utf8')); } catch (e) { return null; } };
const markerOf = (w) => { try { return JSON.parse(fs.readFileSync(inst(w, 'code-rollback.json'), 'utf8')); } catch (e) { return null; } };

test('off and dry-run download nothing and apply nothing', async () => {
  for (const mode of ['off', 'dry-run']) {
    const w = world({ mode });
    const r = await syncCode(w.deps);
    assert.strictEqual(r.result, mode === 'off' ? 'off' : 'dry-run');
    assert.strictEqual(w.calls.downloads.length, 0);
    assert.strictEqual(w.calls.pull.length, 0);
    assert.deepStrictEqual(fs.readdirSync(w.tmpRoot), []);
    w.cleanup();
  }
});

test('on: downloads to .part then the bundle, writes a single-object latest.json, gates, pulls, records the apply, removes the temp directory', async () => {
  const w = world();
  const r = await syncCode(w.deps);
  assert.strictEqual(r.result, 'applied');
  assert.strictEqual(w.calls.downloads.length, 1);
  assert.strictEqual(w.calls.downloads[0].url, `http://wok:7473/code/${BUNDLE}`);
  assert.deepStrictEqual(w.calls.downloads[0].headers, { Authorization: 'Bearer secret-token', 'X-Node-Id': 'grimm' });
  assert.ok(w.calls.downloads[0].dest.endsWith(`${BUNDLE}.part`));
  assert.deepStrictEqual(JSON.parse(w.calls.pullSaw.latest), { sha: NEW, bundle: BUNDLE, branch: 'master' });
  assert.strictEqual(w.calls.pullSaw.bundleExists, true);
  assert.strictEqual(w.calls.gate.length, 1);
  assert.deepStrictEqual({ branch: w.calls.gate[0].branch, sha: w.calls.gate[0].sha }, { branch: 'master', sha: NEW });
  assert.ok(w.calls.gate[0].bundlePath.endsWith(BUNDLE));
  const marker = markerOf(w);
  assert.strictEqual(marker.previous, HEAD);
  assert.strictEqual(marker.target, NEW);
  assert.deepStrictEqual(fs.readdirSync(w.tmpRoot), []);
  assert.match(logOf(w), /wanted=bbbbbbbb mode=on result=applied/);
  w.cleanup();
});

test('a bundle the gate refuses is not applied, leaves no marker, and is not tried again; a new sha is', async () => {
  const w = world({ gate: { ok: false, file: 'src/node-heartbeat.js', error: 'SyntaxError' } });
  const r = await syncCode(w.deps);
  assert.strictEqual(r.result, 'bad-bundle');
  assert.match(r.reason, /src\/node-heartbeat\.js: SyntaxError/);
  assert.strictEqual(w.calls.pull.length, 0);
  assert.strictEqual(markerOf(w), null);
  assert.strictEqual(stateOf(w).refusedSha, NEW);
  assert.deepStrictEqual(fs.readdirSync(w.tmpRoot), []);
  assert.strictEqual((await syncCode(w.deps)).result, 'skipped');
  assert.strictEqual(w.calls.downloads.length, 1);
  w.deps.fetchJson = async () => ({ status: 200, text: JSON.stringify([{ repo: 'agent-manager', sha: NEWER, bundle: 'n.bundle', branch: 'master' }]) });
  await syncCode(w.deps);
  assert.strictEqual(w.calls.downloads.length, 2);
  w.cleanup();
});

test('dirty-or-diverged is refused, leaves no marker, and the same sha is not retried', async () => {
  const w = world({ pull: { mode: 'on', applied: false, reason: 'dirty-or-diverged', planned: false } });
  const r = await syncCode(w.deps);
  assert.strictEqual(r.result, 'refused');
  assert.strictEqual(markerOf(w), null);
  assert.strictEqual(stateOf(w).refusedSha, NEW);
  assert.strictEqual((await syncCode(w.deps)).result, 'skipped');
  assert.strictEqual(w.calls.pull.length, 1);
  assert.deepStrictEqual(fs.readdirSync(w.tmpRoot), []);
  w.cleanup();
});

test('a failed download is audited, sets a 5 minute retryAfter, gates and pulls nothing, and cleans up', async () => {
  const w = world({ downloadThrows: true });
  const r = await syncCode(w.deps);
  assert.strictEqual(r.result, 'download-failed');
  assert.strictEqual(stateOf(w).retryAfter, T0 + NETWORK_COOLDOWN_MS);
  assert.strictEqual(w.calls.gate.length, 0);
  assert.strictEqual(w.calls.pull.length, 0);
  assert.deepStrictEqual(fs.readdirSync(w.tmpRoot), []);
  w.setNow(T0 + 1000);
  assert.strictEqual((await syncCode(w.deps)).result, 'cooldown');
  assert.strictEqual(w.calls.downloads.length, 1);
  w.cleanup();
});

test('an exception from pullCode is audited, not thrown, leaves no marker and cleans up', async () => {
  const w = world({ pullThrows: true });
  const r = await syncCode(w.deps);
  assert.strictEqual(r.result, 'error');
  assert.match(logOf(w), /result=error reason=import exploded/);
  assert.strictEqual(markerOf(w), null);
  assert.deepStrictEqual(fs.readdirSync(w.tmpRoot), []);
  w.cleanup();
});

test('any other not-applied answer is audited with its reason and leaves no marker', async () => {
  const w = world({ pull: { mode: 'on', applied: false, reason: 'not-a-git-work-tree', planned: false } });
  const r = await syncCode(w.deps);
  assert.strictEqual(r.result, 'not-applied');
  assert.strictEqual(r.reason, 'not-a-git-work-tree');
  assert.strictEqual(markerOf(w), null);
  w.cleanup();
});

test('with the real pullCode and applyCode: latest.json and the bundle sit in the directory the import script is given', async () => {
  const { pullCode } = require('./node-code-pull');
  const w = world();
  let head = HEAD;
  const seen = {};
  w.deps.run = (cmd, args) => (args.includes('rev-parse') ? `${head}\n` : '');
  w.deps.runStatus = (script, args) => {
    seen.bundleArg = args[0];
    seen.latest = JSON.parse(fs.readFileSync(path.join(path.dirname(args[0]), 'latest.json'), 'utf8'));
    seen.bundleExists = fs.existsSync(args[0]);
    head = NEW;
    return { status: 0, stdout: '' };
  };
  w.deps.checkWorkTree = () => ({ ok: true });
  w.deps.audit = () => {};
  w.deps.pullCode = pullCode;
  const r = await syncCode(w.deps);
  assert.strictEqual(r.result, 'applied');
  assert.ok(seen.bundleArg.endsWith(BUNDLE));
  assert.deepStrictEqual(seen.latest, { sha: NEW, bundle: BUNDLE, branch: 'master' });
  assert.strictEqual(seen.bundleExists, true);
  assert.strictEqual(markerOf(w).target, NEW);
  assert.deepStrictEqual(fs.readdirSync(w.tmpRoot), []);
  w.cleanup();
});

test('the source runs only git rev-parse itself: no git write command, no timer, no restart, no force', () => {
  const src = fs.readFileSync(path.join(__dirname, 'node-code-sync-run.js'), 'utf8');
  const gitCalls = src.split('\n').filter((line) => /'git'/.test(line) && !/^\s*\/\//.test(line));
  assert.ok(gitCalls.length >= 1);
  for (const line of gitCalls) assert.match(line, /rev-parse/);
  assert.doesNotMatch(src, /setInterval|setTimeout\(|systemctl|--force|reset --hard/);
});
