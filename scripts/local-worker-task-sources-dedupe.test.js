'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// local-worker.sh runs task-sources.js (the generation ladder) on every tick of every lane. Lanes that tick on one project within AGENT_MANAGER_TASK_SOURCES_DEDUPE_SECS of the last run
// skip it (CPU analysis 2026-11-07). Run for real in a sandbox, like local-worker-borrow.test.js: a throwaway project, a private HOME, an Ollama URL that refuses connections.
// Run: node --test scripts/local-worker-task-sources-dedupe.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const SCRIPT = path.join(__dirname, 'local-worker.sh');
const RAN = 'no eligible task found';           // what task-sources.js logs when it ran and found nothing to generate

function sandbox(extraEnv = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-dedupe-'));
  const mk = (...p) => { const d = path.join(root, ...p); fs.mkdirSync(d, { recursive: true }); return d; };
  const A = mk('A'); mk('repoA'); mk('home');
  for (const d of ['pending', 'adhoc', 'drafting', 'review', 'blocked', 'done']) mk('A', 'queue', d);
  fs.writeFileSync(path.join(A, 'task-domains.json'), '{}');
  const projectsPath = path.join(root, 'projects.json');
  fs.writeFileSync(projectsPath, JSON.stringify([{ repoRoot: path.join(root, 'repoA'), pipelineDir: A, domainsPath: path.join(A, 'task-domains.json'), label: 'A' }]));
  const env = {
    ...process.env,
    HOME: path.join(root, 'home'), OLLAMA_URL: 'http://127.0.0.1:9', MODEL_URL: 'http://127.0.0.1:9', LOCAL_MODEL: 'x',
    AGENT_MANAGER_TASK_SOURCES: 'none-such', AGENT_MANAGER_PROJECTS_PATH: projectsPath, AGENT_MANAGER_POOL_STATE_PATH: path.join(root, 'pool-state.json'),
    ORC_TICK_SECS: '2', AGENT_MANAGER_ENDPOINT_PROBE: 'off', AGENT_MANAGER_POOL_BORROW: 'false',
    AGENT_MANAGER_REPO_ROOT: path.join(root, 'repoA'), AGENT_MANAGER_PIPELINE_DIR: A, AGENT_MANAGER_INSTANCES_DIR: path.join(A, 'instances'), AGENT_MANAGER_DOMAINS_PATH: path.join(A, 'task-domains.json'),
    ...extraEnv,
  };
  const state = path.join(root, 'home', '.local', 'state', 'agent-manager');
  const tick = () => { const r = spawnSync('bash', [SCRIPT, 'worker-x', '--once'], { encoding: 'utf8', env, timeout: 120000 }); assert.equal(r.status, 0, r.stderr); };
  const ran = () => { try { return fs.readFileSync(path.join(state, 'logs', 'local-worker-worker-x.log'), 'utf8').split(RAN).length - 1; } catch { return 0; } };
  const stampDir = path.join(state, 'task-sources-stamps');
  const stamps = () => (fs.existsSync(stampDir) ? fs.readdirSync(stampDir).filter((f) => !f.endsWith('.lock')) : []);
  return { root, A, env, tick, ran, stampDir, stamps, state };
}

test('two ticks on one project close together run the generation ladder ONCE; the first tick leaves a stamp named for the pipeline directory', () => {
  const sb = sandbox();
  sb.tick(); sb.tick();
  assert.equal(sb.ran(), 1);
  assert.equal(sb.stamps().length, 1);
  assert.match(fs.readFileSync(path.join(sb.stampDir, sb.stamps()[0]), 'utf8'), /^\d{9,}\n$/);
});

test('AGENT_MANAGER_TASK_SOURCES_DEDUPE_SECS=0 turns it off: every tick runs the ladder and no stamp is written', () => {
  const sb = sandbox({ AGENT_MANAGER_TASK_SOURCES_DEDUPE_SECS: '0' });
  sb.tick(); sb.tick();
  assert.equal(sb.ran(), 2);
  assert.deepEqual(sb.stamps(), []);
});

test('a stale, empty or garbled stamp does not block the run, and the run rewrites it', () => {
  for (const content of ['1\n', '', 'soon\n', '-5\n']) {
    const sb = sandbox();
    fs.mkdirSync(sb.stampDir, { recursive: true });
    fs.writeFileSync(path.join(sb.stampDir, `${sb.A.replace(/\//g, '_')}`), content);
    sb.tick();
    assert.equal(sb.ran(), 1, `stamp ${JSON.stringify(content)}`);
    assert.match(fs.readFileSync(path.join(sb.stampDir, sb.stamps()[0]), 'utf8'), /^\d{9,}\n$/);
  }
});

test('a fresh stamp from another lane skips the run on this tick without touching the stamp', () => {
  const sb = sandbox();
  fs.mkdirSync(sb.stampDir, { recursive: true });
  const stamp = path.join(sb.stampDir, sb.A.replace(/\//g, '_'));
  const now = `${Math.floor(Date.now() / 1000)}\n`;
  fs.writeFileSync(stamp, now);
  sb.tick();
  assert.equal(sb.ran(), 0);
  assert.equal(fs.readFileSync(stamp, 'utf8'), now);
});

test('a bad window setting falls back to the 60 second default instead of disabling or breaking the tick', () => {
  const sb = sandbox({ AGENT_MANAGER_TASK_SOURCES_DEDUPE_SECS: 'abc' });
  sb.tick(); sb.tick();
  assert.equal(sb.ran(), 1);
});

test('the stamp is per pipeline directory: another project is not skipped because this one just ran', () => {
  const a = sandbox();
  a.tick();
  const b = sandbox();                                           // its own HOME, but force the same state dir to prove the key is the pipeline directory
  const shared = sandbox({ AGENT_MANAGER_STATE_DIR: a.state });
  shared.tick();
  assert.equal(shared.ran(), 1, 'a different pipeline directory ran although a stamp for another one is fresh');
  assert.equal(a.stamps().length, 2, 'one stamp per pipeline directory');
  assert.ok(b.stamps().length === 0);
});

// 2026-12-07: one run took 37+ s on the HDD and the 5 s window counted from the START, so lanes ran overlapping copies. A lock lets one run per pipeline happen at
// once, the stamp is rewritten when the run ends, and the default window is 60 s.
const stampPath = (sb) => path.join(sb.stampDir, sb.A.replace(/\//g, '_'));

test('a held lock (another lane mid-run) skips the run on this tick without waiting and without writing the stamp', async () => {
  const sb = sandbox();
  fs.mkdirSync(sb.stampDir, { recursive: true });
  const lock = `${stampPath(sb)}.lock`;
  const ready = path.join(sb.root, 'held');
  const holder = spawn('flock', ['-n', lock, 'bash', '-c', `touch ${ready}; sleep 60`], { stdio: 'ignore', detached: true });
  try {
    for (let i = 0; i < 100 && !fs.existsSync(ready); i++) await new Promise((r) => setTimeout(r, 50));
    assert.ok(fs.existsSync(ready), 'the test could not take the lock');
    const t0 = Date.now();
    sb.tick();
    assert.equal(sb.ran(), 0, 'ran although another holder had the lock');
    assert.ok(Date.now() - t0 < 30000, 'the tick waited for the lock');
    assert.equal(fs.existsSync(stampPath(sb)), false, 'a skipped tick wrote the stamp');
  } finally {
    try { process.kill(-holder.pid, 'SIGKILL'); } catch { /* already gone */ }   // the whole group: the sleep child holds the lock fd too
  }
  await new Promise((r) => setTimeout(r, 200));
  sb.tick();
  assert.equal(sb.ran(), 1, 'the run did not happen once the lock was free');
});

test('a run started inside the window after a finished run skips; with the default window, 10 s after the end is still inside it', () => {
  const sb = sandbox();
  fs.mkdirSync(sb.stampDir, { recursive: true });
  fs.writeFileSync(stampPath(sb), `${Math.floor(Date.now() / 1000) - 10}\n`);
  sb.tick();
  assert.equal(sb.ran(), 0);
  fs.writeFileSync(stampPath(sb), `${Math.floor(Date.now() / 1000) - 61}\n`);
  sb.tick();
  assert.equal(sb.ran(), 1, 'a stamp older than the 60 s default did not let the run through');
});

test('the window counts from the END of the run, and task-sources.js does not inherit the lock', () => {
  // A preload that makes task-sources.js take 3 s and records whether it holds an fd on the lock file.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-slow-'));
  const report = path.join(root, 'fds.txt');
  const preload = path.join(root, 'slow.js');
  fs.writeFileSync(preload, `if (/task-sources\\.js$/.test(process.argv[1] || '')) {
  const fs = require('fs');
  const fds = fs.readdirSync('/proc/self/fd').map((f) => { try { return fs.readlinkSync('/proc/self/fd/' + f); } catch { return ''; } });
  fs.writeFileSync(${JSON.stringify(report)}, fds.join('\\n'));
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3000);
}
`);
  const sb = sandbox({ NODE_OPTIONS: `--require ${preload}`, AGENT_MANAGER_TASK_SOURCES_DEDUPE_SECS: '4' });
  const t0 = Math.floor(Date.now() / 1000);
  sb.tick();
  assert.equal(sb.ran(), 1);
  const stamp = Number(fs.readFileSync(stampPath(sb), 'utf8'));
  assert.ok(stamp >= t0 + 3, `stamp ${stamp} is the start of the run (tick began ${t0}), not its end`);
  assert.ok(fs.existsSync(report), 'the preload did not run');
  assert.ok(!fs.readFileSync(report, 'utf8').split('\n').some((l) => l.endsWith('.lock')), 'task-sources.js inherited the lock fd');
  sb.tick();                                                     // right after the end: inside a 4 s window counted from the end
  assert.equal(sb.ran(), 1, 'a tick right after a 3 s run went through: the window counted from the start');
});
