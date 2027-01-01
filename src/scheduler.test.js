'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// Everything here lives in temp folders: schedule file, ledger, HOME, job logs, pipeline, scratch root. Timers are fakes except in the tests
// that start a real process, and the only processes signalled are ones the test started itself. Notifications are a collected list.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { createScheduler, runCommand, queueTask, watchFolder, OWN_CODE, codeChangeCounts } = require('./scheduler');
const { createLedger } = require('./schedule-ledger');

const REPO = path.join(__dirname, '..');
const DAY = 86400000;
const T0 = new Date(2026, 11, 14, 9, 0).getTime();

const cmd = (id, extra = {}) => ({ id, cadence: { every: { interval: 'P1D' } }, job: { 'run-command': { command: 'node', args: ['-e', ''] } }, ...extra });
const tempDir = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scheduler-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const settle = () => new Promise((r) => setImmediate(r));
async function until(check, ms = 15000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`not reached within ${ms} ms: ${check}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

// A scheduler over fake time: `advance` moves the clock to the armed timer and fires it. Jobs end only when the test says so.
function rig(t, entries, extra = {}) {
  const dir = tempDir(t);
  const schedulePath = path.join(dir, 'schedule.json');
  const write = (list) => fs.writeFileSync(schedulePath, typeof list === 'string' ? list : JSON.stringify({ entries: list }));
  write(entries);
  const r = { dir, write, clock: { ms: T0 }, timer: null, jobs: [], filed: [], notices: [], lines: [], idle: 0 };
  r.ledger = createLedger({ file: path.join(dir, 'ledger.json'), now: () => r.clock.ms });
  r.scheduler = createScheduler({
    schedulePath,
    ledger: r.ledger,
    now: () => r.clock.ms,
    run: (entry, { onStart }) => new Promise((resolve, reject) => {
      onStart(process.pid);
      r.jobs.push({ id: entry.id, end: async (result = { ok: true }) => { resolve(result); await settle(); }, crash: async (e) => { reject(e); await settle(); } });
    }),
    file: (entry) => { r.filed.push(entry.id); return { ok: true }; },
    setTimer: (fn, ms) => { r.timer = { fn, ms }; return r.timer; },
    clearTimer: (h) => { if (r.timer === h) r.timer = null; },
    notify: (m) => r.notices.push(m),
    log: (line) => r.lines.push(line),
    onIdle: () => { r.idle++; },
    ...extra,
  });
  r.start = async () => { r.scheduler.start(); await settle(); };
  r.advance = async () => { const { fn, ms } = r.timer; r.clock.ms += ms; fn(); await settle(); };
  r.rec = (id) => r.ledger.read().entries[id];
  r.ids = () => r.jobs.map((j) => j.id);
  return r;
}

test('it sleeps until the earliest next due time and runs what is due then', async (t) => {
  const r = rig(t, [cmd('daily'), { ...cmd('clock'), cadence: { at: { time: '11:00' } } }]);
  await r.start();
  assert.deepEqual(r.ids(), ['daily']);
  assert.equal(r.timer.ms, 2 * 3600000, 'the clock job at 11:00 is nearer than tomorrow');
  await r.jobs[0].end();
  await r.advance();
  assert.deepEqual(r.ids(), ['daily', 'clock']);
  await r.jobs[1].end();
  assert.equal(r.clock.ms + r.timer.ms, T0 + DAY);
  assert.equal(r.rec('daily').nextDueAt, new Date(T0 + DAY).toISOString());
  assert.deepEqual([r.rec('daily').lastResult, r.rec('clock').lastResult], ['ok', 'ok']);
});

test('after downtime a missed job runs once', async (t) => {
  const r = rig(t, [cmd('a')]);
  r.ledger.markStarted('a');
  r.ledger.markFinished('a', { ok: true });
  r.clock.ms += 5 * DAY + 3600000;
  await r.start();
  assert.deepEqual(r.ids(), ['a']);
  await r.jobs[0].end();
  assert.deepEqual(r.ids(), ['a']);
  assert.equal(r.rec('a').missedCount, 4);
  assert.equal(r.timer.ms, DAY - 3600000);
});

test('a job still running at its next time is skipped, not stacked, and not run again when it ends', async (t) => {
  const r = rig(t, [cmd('slow')]);
  await r.start();
  await r.advance();
  assert.deepEqual(r.ids(), ['slow']);
  assert.equal(r.rec('slow').skippedCount, 1);
  await r.jobs[0].end();
  assert.deepEqual(r.ids(), ['slow']);
  assert.equal(r.timer.ms, DAY);
});

test('one failing job, one job that cannot start and one broken entry never stop the others', async (t) => {
  const r = rig(t, [
    cmd('broken', { cadence: { every: { interval: 'P1M' } } }),
    cmd('ruleless', { cadence: { rule: { name: 'nothing' } } }),
    cmd('fails'),
    cmd('crashes'),
    cmd('fine'),
  ]);
  await r.start();
  assert.deepEqual(r.ids(), ['fails', 'crashes', 'fine']);
  await r.jobs[0].end({ ok: false, error: 'exit 3' });
  await r.jobs[1].crash(new Error('boom'));
  await r.jobs[2].end();
  assert.deepEqual([r.rec('fails').lastError, r.rec('crashes').lastError, r.rec('fine').lastResult], ['exit 3', 'boom', 'ok']);
  assert.match(r.rec('broken').configError, /unsupported interval/);
  assert.match(r.rec('ruleless').configError, /unknown rule/);
  await r.advance();
  assert.deepEqual(r.ids().slice(3), ['fails', 'crashes', 'fine']);
  assert.equal(r.lines.filter((l) => l.startsWith('broken:')).length, 1, 'the same configuration error is logged once');
});

test('a changed registry is read again; a bad one keeps the last good entries and notifies', async (t) => {
  const r = rig(t, [cmd('a')]);
  await r.start();
  await r.jobs[0].end();
  r.write([cmd('a'), cmd('b')]);
  r.scheduler.changed();
  await settle();
  assert.deepEqual(r.ids(), ['a', 'b']);
  await r.jobs[1].end();
  r.write('{"entries": [');
  r.scheduler.changed();
  assert.equal(r.notices.length, 1);
  assert.match(r.notices[0].text, /invalid JSON/);
  await r.advance();
  assert.deepEqual(r.ids(), ['a', 'b', 'a', 'b']);
});

test('only entries for this node run', async (t) => {
  const r = rig(t, [cmd('here'), cmd('there')], { node: 'grimm' });
  await r.start();
  assert.deepEqual(r.ids(), []);
  assert.equal(r.timer, null);
});

test('a job the worker still holds is not started again, even before it has reported a process', async (t) => {
  let starts = 0;
  const r = rig(t, [cmd('slow')], { run: () => { starts++; return new Promise(() => {}); } });
  await r.start();
  await r.advance();
  assert.deepEqual([starts, r.rec('slow').skippedCount], [1, 1]);
});

test('when a job ends, whatever came due meanwhile is run, and nothing is run or armed after stop()', async (t) => {
  const r = rig(t, [cmd('a'), cmd('b', { cadence: { every: { interval: 'P2D' } } })]);
  await r.start();
  await r.jobs[1].end();
  r.clock.ms += 2 * DAY; // the timer did not fire (a suspended machine)
  await r.jobs[0].end();
  assert.deepEqual(r.ids(), ['a', 'b', 'a', 'b']);
  r.scheduler.stop();
  r.clock.ms += 2 * DAY;
  await r.jobs[2].end();
  await r.jobs[3].end();
  assert.equal(r.ids().length, 4);
  assert.equal(r.timer, null);
});

test('a queue-task title or prompt that is not text is refused when the registry is loaded', async (t) => {
  for (const extra of [{ prompt: 5 }, { prompt: '' }, { title: 5 }]) {
    const r = rig(t, [{ id: 'audit', cadence: { every: { interval: 'P7D' } }, job: { 'queue-task': { pipeline: 'demo', ...extra } } }]);
    await r.start();
    assert.deepEqual([r.filed, r.notices.length], [[], 1], JSON.stringify(extra));
  }
});

test('an entry whose old timer is still on is refused, not run, and runs once the timer is off', async (t) => {
  const timers = { 'old-job': 'refused: old-job.timer is enabled' };
  const asked = [];
  const r = rig(t, [cmd('moved', { migratedFrom: 'old-job' }), cmd('other')], { refusal: (name) => { asked.push(name); return timers[name] || null; } });
  await r.start();
  assert.deepEqual(r.ids(), ['other']);
  assert.equal(r.rec('moved').configError, 'refused: old-job.timer is enabled');
  assert.equal(r.rec('moved').nextDueAt, new Date(T0 + DAY).toISOString());
  assert.equal(r.rec('moved').lastRunAt, undefined);
  await r.jobs[0].end();
  await r.advance();
  assert.deepEqual(r.ids(), ['other', 'other'], 'still refused at its next time');
  assert.ok(asked.every((n) => n === 'old-job'));
  delete timers['old-job'];
  await r.jobs[1].end();
  await r.advance();
  assert.deepEqual(r.ids().slice(2).sort(), ['moved', 'other']);
  assert.equal(r.rec('moved').configError, null);
});

test('a refused entry that is the only one still keeps a timer to its next time', async (t) => {
  const r = rig(t, [cmd('moved', { migratedFrom: 'old-job' })], { refusal: () => 'refused: still on' });
  await r.start();
  assert.deepEqual([r.ids(), r.timer.ms], [[], DAY]);
});

test('src/scheduler.js asks systemd about a migratedFrom entry and does not run it while the timer is on', async (t) => {
  const home = tempDir(t);
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin);
  // A stand-in systemctl: the real one is never asked.
  fs.writeFileSync(path.join(bin, 'systemctl'), '#!/bin/sh\necho enabled\n', { mode: 0o755 });
  const ran = path.join(home, 'ran');
  const schedulePath = path.join(home, 'schedule.json');
  fs.writeFileSync(schedulePath, JSON.stringify({ entries: [{ id: 'moved', migratedFrom: 'old-job', cadence: { every: { interval: 'P1D' } }, job: { 'run-command': { command: 'touch', args: [ran] } } }] }));
  const env = { PATH: `${bin}:${process.env.PATH}`, HOME: home, SCHEDULE_PATH: schedulePath, AGENT_MANAGER_NOTIFY: 'false' };
  const child = spawn(process.execPath, [path.join(__dirname, 'scheduler.js')], { env, stdio: 'ignore' });
  t.after(() => child.kill('SIGKILL'));
  const ledgerFile = path.join(home, '.local', 'state', 'agent-manager', 'schedule-ledger.json');
  const rec = () => { try { return JSON.parse(fs.readFileSync(ledgerFile, 'utf8')).entries.moved; } catch { return undefined; } };
  await until(() => rec() && (rec().configError || rec().lastResult));
  assert.match(rec().configError, /^refused: the systemd timer old-job\.timer is enabled/);
  assert.equal(fs.existsSync(ran), false);
});

test('a queue-task job is filed, not run as a command', async (t) => {
  const r = rig(t, [{ id: 'audit', cadence: { every: { interval: 'P7D' } }, job: { 'queue-task': { pipeline: 'demo', prompt: 'audit it' } } }]);
  await r.start();
  assert.deepEqual([r.filed, r.ids(), r.rec('audit').lastResult, r.rec('audit').running], [['audit'], [], 'ok', false]);
});

test('onIdle fires when the last running job ends, and stop() ends the sleeping', async (t) => {
  const r = rig(t, [cmd('a'), cmd('b')]);
  await r.start();
  assert.equal(r.scheduler.idle(), false);
  await r.jobs[0].end();
  assert.equal(r.idle, 0);
  await r.jobs[1].end();
  assert.deepEqual([r.idle, r.scheduler.idle()], [1, true]);
  r.scheduler.stop();
  assert.equal(r.timer, null);
});

test('runCommand runs a real process in the given folder, with the entry env, and keeps its output in a log', async (t) => {
  const dir = tempDir(t);
  const entry = { id: 'x/y', job: { 'run-command': { command: 'node', args: ['-e', 'console.log(process.cwd() + " " + process.env.HELLO)'], env: { HELLO: 'there' } } } };
  const pids = [];
  assert.deepEqual(await runCommand(entry, { cwd: dir, logDir: path.join(dir, 'logs'), onStart: (p) => pids.push(p) }), { ok: true });
  assert.ok(pids[0] > 1);
  assert.match(fs.readFileSync(path.join(dir, 'logs', 'x_y.log'), 'utf8'), new RegExp(`${fs.realpathSync(dir)} there`));
});

test('runCommand reports the exit code with the end of this run\'s output only, and a command that does not exist', async (t) => {
  const dir = tempDir(t);
  const bad = (code) => ({ id: 'bad', job: { 'run-command': { command: 'node', args: ['-e', code] } } });
  const opts = { cwd: dir, logDir: path.join(dir, 'logs') };
  await runCommand(bad('console.log("EARLIER RUN")'), opts);
  const failed = await runCommand(bad('console.error("disk is full"); process.exit(3)'), opts);
  assert.equal(failed.ok, false);
  assert.match(failed.error, /^exit 3: disk is full$/);
  const missing = await runCommand({ id: 'gone', job: { 'run-command': { command: path.join(dir, 'no-such-program') } } }, opts);
  assert.equal(missing.ok, false);
  assert.match(missing.error, /could not start/);
});

test('queueTask files a record in the named project, and says why when it cannot', (t) => {
  const dir = tempDir(t);
  const pipelineDir = path.join(dir, 'demo-pipeline');
  fs.mkdirSync(pipelineDir);
  fs.writeFileSync(path.join(pipelineDir, 'task-domains.json'), JSON.stringify({ adhoc: {} }));
  const projectsPath = path.join(dir, 'projects.json');
  fs.writeFileSync(projectsPath, JSON.stringify([{ label: 'demo', repoRoot: path.join(dir, 'demo-repo'), pipelineDir }]));
  const entry = (job) => ({ id: 'audit', job: { 'queue-task': job } });
  assert.deepEqual(queueTask(entry({ pipeline: 'demo-repo', prompt: 'look at it', priority: 'premium' }), { projectsPath }), { ok: true });
  const folder = path.join(pipelineDir, 'queue', 'adhoc');
  const [name] = fs.readdirSync(folder);
  const record = JSON.parse(fs.readFileSync(path.join(folder, name), 'utf8'));
  assert.deepEqual([record.title, record.promptContext.rawText, record.premiumPriority, record.raisedFrom],
    ['Scheduled job audit', 'look at it', true, 'schedule:audit']);
  assert.match(queueTask(entry({ pipeline: 'demo' }), { projectsPath }).error, /no "prompt"/);
  assert.match(queueTask(entry({ pipeline: 'other', prompt: 'p' }), { projectsPath }).error, /unknown pipeline "other"/);
  assert.equal(fs.readdirSync(folder).length, 1);
});

test('watchFolder calls once for a replaced file it matches, and not for another file', async (t) => {
  const dir = tempDir(t);
  let calls = 0;
  const watcher = watchFolder(dir, (name) => name === 'schedule.json', () => { calls++; }, (e) => { throw e; });
  t.after(() => watcher.close());
  fs.writeFileSync(path.join(dir, 'other.json'), 'x');
  await new Promise((r) => setTimeout(r, 900));
  assert.equal(calls, 0);
  fs.writeFileSync(path.join(dir, 'tmp'), '{}');
  fs.renameSync(path.join(dir, 'tmp'), path.join(dir, 'schedule.json'));
  fs.appendFileSync(path.join(dir, 'schedule.json'), ' ');
  await until(() => calls > 0);
  await new Promise((r) => setTimeout(r, 900));
  assert.equal(calls, 1);
});

test('a loaded module of this folder restarts the scheduler too; an unloaded module or a test file does not', () => {
  const loaded = [path.join(__dirname, 'queue-adhoc-task.js'), path.join(__dirname, 'scheduler.js')];
  assert.equal(codeChangeCounts('queue-adhoc-task.js', loaded), true);
  assert.equal(codeChangeCounts('some-other.js', loaded), false);
  assert.equal(codeChangeCounts('schedule-ledger.js', []), true);
  assert.equal(codeChangeCounts('scheduler.test.js', loaded), false);
  assert.equal(codeChangeCounts('queue-adhoc-task.test.js', [...loaded, path.join(__dirname, 'queue-adhoc-task.test.js')]), false);
});

test('a scheduler file of this folder counts even when nothing is loaded', () => {
  assert.equal(codeChangeCounts('scheduler.js', []), true);
});

test('a module of this folder the process has not loaded does not count', () => {
  assert.equal(codeChangeCounts('helper.js', []), false);
});

test('a loaded module of this folder counts', () => {
  assert.equal(codeChangeCounts('helper.js', [path.join(__dirname, 'helper.js')]), true);
});

test('a loaded non-js file never counts', () => {
  assert.equal(codeChangeCounts('notes.md', [path.join(__dirname, 'notes.md')]), false);
});

test('a loaded test file never counts', () => {
  assert.equal(codeChangeCounts('x.test.js', [path.join(__dirname, 'x.test.js')]), false);
});

test('the folder given is the one checked', () => {
  assert.equal(codeChangeCounts('helper.js', [path.join('/elsewhere', 'helper.js')], '/elsewhere'), true);
});

test('the source files whose change restarts the scheduler', () => {
  assert.deepEqual(['scheduler.js', 'schedule-ledger.js', 'schedule-next-due.js'].filter((n) => !OWN_CODE.test(n)), []);
  assert.deepEqual(['scheduler.test.js', 'schedule-ledger.test.js', 'apply-task.js', '.schedule-loader.js.swp'].filter((n) => OWN_CODE.test(n)), []);
});

// The real program, the real sweeper entry of schedule.json, scratch roots only.
test('src/scheduler.js runs the registry sweeper entry, wakes on a registry change, and stops cleanly', async (t) => {
  const dir = tempDir(t);
  const home = path.join(dir, 'home');
  const shm = path.join(dir, 'shm');
  fs.mkdirSync(home);
  fs.mkdirSync(shm);
  const old = path.join(shm, 'old-scratch');
  fs.writeFileSync(old, 'x');
  const past = new Date(Date.now() - 3 * DAY);
  fs.utimesSync(old, past, past);
  fs.writeFileSync(path.join(shm, 'new-scratch'), 'x');
  const sweeper = JSON.parse(fs.readFileSync(path.join(REPO, 'schedule.json'), 'utf8')).entries.find((e) => e.id === 'shm-scratch-sweep');
  const schedulePath = path.join(dir, 'schedule.json');
  fs.writeFileSync(schedulePath, JSON.stringify({ entries: [sweeper] }));
  const shmLedger = path.join(dir, 'shm-ledger.jsonl');
  const env = { PATH: process.env.PATH, HOME: home, SCHEDULE_PATH: schedulePath, AGENT_MANAGER_SHM_ROOT: shm, AGENT_MANAGER_SHM_LEDGER: shmLedger, AGENT_MANAGER_SCRATCH_ROOTS: '', AGENT_MANAGER_PROJECTS_PATH: path.join(home, 'projects.json'), AGENT_MANAGER_NOTIFY: 'false' };
  const child = spawn(process.execPath, [path.join(__dirname, 'scheduler.js')], { env, stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d; });
  t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
  const state = path.join(home, '.local', 'state', 'agent-manager');
  const ledger = () => { try { return JSON.parse(fs.readFileSync(path.join(state, 'schedule-ledger.json'), 'utf8')).entries; } catch { return {}; } };

  await until(() => ledger()['shm-scratch-sweep'] && ledger()['shm-scratch-sweep'].lastResult === 'ok');
  assert.deepEqual(fs.readdirSync(shm), ['new-scratch'], stderr);
  assert.equal(JSON.parse(fs.readFileSync(shmLedger, 'utf8').trim()).removed, 1);
  assert.equal(fs.readFileSync(path.join(state, 'pids', 'drain-scheduler.pid'), 'utf8'), String(child.pid));

  fs.writeFileSync(schedulePath, JSON.stringify({ entries: [sweeper, cmd('second')] }));
  await until(() => ledger().second && ledger().second.lastResult === 'ok');

  child.kill('SIGTERM');
  await new Promise((resolve) => child.once('exit', resolve));
  assert.equal(child.exitCode, 0, stderr);
  assert.equal(fs.existsSync(path.join(state, 'pids', 'drain-scheduler.pid')), false);
});

test('src/scheduler.js does nothing while the pipeline is stopped or with its switch off', (t) => {
  const dir = tempDir(t);
  const state = path.join(dir, '.local', 'state', 'agent-manager');
  const run = (env) => spawnSync(process.execPath, [path.join(__dirname, 'scheduler.js')], { env: { PATH: process.env.PATH, HOME: dir, ...env }, encoding: 'utf8', timeout: 20000 });
  assert.equal(run({ AGENT_MANAGER_SCHEDULER: 'off' }).status, 0);
  fs.mkdirSync(state, { recursive: true });
  fs.writeFileSync(path.join(state, 'pipeline-stopped'), '');
  assert.equal(run({}).status, 0);
  assert.equal(fs.existsSync(path.join(state, 'pids')), false);
});

// The start hook, with a stand-in "node" first on PATH: it records what it was asked to run and starts no scheduler.
function hookWorld(t, { watchdog = true, stopped = false } = {}) {
  const dir = tempDir(t);
  const bin = path.join(dir, 'bin');
  const state = path.join(dir, '.local', 'state', 'agent-manager');
  fs.mkdirSync(bin);
  fs.mkdirSync(path.join(state, 'pids'), { recursive: true });
  const seen = path.join(dir, 'seen.txt');
  fs.writeFileSync(path.join(bin, 'node'), `#!/bin/sh\necho "$@" >> ${seen}\n`, { mode: 0o755 });
  if (watchdog) fs.writeFileSync(path.join(state, 'pids', 'queue-watchdog.pid'), String(process.pid));
  if (stopped) fs.writeFileSync(path.join(state, 'pipeline-stopped'), '');
  const env = { PATH: `${bin}:${process.env.PATH}`, HOME: dir };
  const run = (script, extra = {}) => spawnSync('bash', [path.join(REPO, 'scripts', script)], { env: { ...env, ...extra }, encoding: 'utf8', timeout: 30000 });
  const ran = (re) => (fs.existsSync(seen) ? fs.readFileSync(seen, 'utf8') : '').split('\n').filter((l) => re.test(l));
  return { run, started: () => ran(/src\/scheduler\.js$/), watched: () => ran(/src\/schedule-watch\.js$/) };
}

test('the watchdog helper starts src/scheduler.js when a pipeline is running', async (t) => {
  const w = hookWorld(t);
  const r = w.run('run-plugin-watchdog-scripts.sh', { AGENT_MANAGER_PLUGIN_WATCHDOG_SCRIPTS: 'off' });
  assert.equal(r.status, 0);
  await until(() => w.started().length === 1 && w.watched().length === 1);
  assert.equal(r.stderr, '');
});

test('the start hook starts nothing without a running watchdog, while stopped, or switched off', async (t) => {
  for (const [name, world, extra] of [['no watchdog', { watchdog: false }, {}], ['stopped', { stopped: true }, {}], ['off', {}, { AGENT_MANAGER_SCHEDULER: 'off' }]]) {
    const w = hookWorld(t, world);
    assert.equal(w.run('scheduler-ensure.sh', extra).status, 0, name);
    await new Promise((r) => setTimeout(r, 500));
    assert.deepEqual([w.started(), w.watched()], [[], []], name);
  }
});
