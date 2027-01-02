'use strict';
// Tests scripts/watchdog-service.sh with a stand-in systemctl first on PATH and a scratch state folder.
// No test runs launch.sh or stop.sh, and no test signals a process it did not start.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const REPO = path.join(__dirname, '..');
const SCRIPT = path.join(REPO, 'scripts', 'watchdog-service.sh');
const UNIT_FILE = path.join(REPO, 'scripts', 'systemd', 'agent-manager-queue-watchdog.service');
const UNIT_NAME = 'agent-manager-queue-watchdog.service';

function scratch() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-service-'));
  const bin = path.join(root, 'bin');
  const state = path.join(root, 'state');
  const home = path.join(root, 'home');
  const calls = path.join(root, 'systemctl-calls.log');
  fs.mkdirSync(bin);
  fs.mkdirSync(home);
  // Stand-in systemctl: records every call; the unit counts as active only after a start.
  fs.writeFileSync(path.join(bin, 'systemctl'), `#!/usr/bin/env bash
echo "$*" >> "${calls}"
case "$*" in
  "--user show-environment") exit 0 ;;
  "--user is-active"*) if [[ -f "${root}/active" ]]; then exit 0; fi; exit 3 ;;
  "--user start "*) : > "${root}/active"; exit 0 ;;
  "--user stop "*) rm -f "${root}/active"; exit 0 ;;
  *) exit 0 ;;
esac
`, { mode: 0o755 });
  return { root, bin, state, home, calls };
}

function envFor(s, extra) {
  return {
    ...process.env,
    PATH: `${s.bin}:${process.env.PATH}`,
    HOME: s.home,
    WATCHDOG_STATE_DIR: s.state,
    WATCHDOG_UNIT_DIR: path.join(s.root, 'units'),
    ...(extra || {}),
  };
}

function run(s, args, extra) {
  return spawnSync('bash', [SCRIPT, ...args], { env: envFor(s, extra), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 20000 });
}

function callLines(s) {
  return fs.existsSync(s.calls) ? fs.readFileSync(s.calls, 'utf8').split('\n').filter(Boolean) : [];
}

function logText(s) {
  const file = path.join(s.state, 'logs', 'queue-watchdog.log');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
}

function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

test('start asks the service manager to start the unit once; a second start asks nothing', () => {
  const s = scratch();
  try {
    const first = run(s, ['start']);
    assert.equal(first.status, 0, first.stderr);
    const startsAfterFirst = callLines(s).filter((l) => l === `--user start ${UNIT_NAME}`).length;
    assert.equal(startsAfterFirst, 1);
    assert.ok(fs.existsSync(path.join(s.root, 'units', UNIT_NAME)), 'unit file not installed');
    const second = run(s, ['start']);
    assert.equal(second.status, 0, second.stderr);
    const startsAfterSecond = callLines(s).filter((l) => l.startsWith('--user start')).length;
    assert.equal(startsAfterSecond, 1);
  } finally {
    fs.rmSync(s.root, { recursive: true, force: true });
  }
});

test('a start while the recorded watchdog pid is live does nothing', () => {
  const s = scratch();
  const child = spawn('sleep', ['30'], { stdio: 'ignore' });
  try {
    fs.mkdirSync(path.join(s.state, 'pids'), { recursive: true });
    fs.writeFileSync(path.join(s.state, 'pids', 'queue-watchdog.pid'), String(child.pid));
    const r = run(s, ['start']);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(callLines(s).length, 0, 'service manager was asked while a watchdog was running');
    assert.match(logText(s), /already running/);
  } finally {
    child.kill();
    fs.rmSync(s.root, { recursive: true, force: true });
  }
});

test('stop asks the service manager to stop the unit and writes the stop marker', () => {
  const s = scratch();
  try {
    assert.equal(run(s, ['start']).status, 0);
    const r = run(s, ['stop']);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(callLines(s).includes(`--user stop ${UNIT_NAME}`));
    assert.ok(fs.existsSync(path.join(s.state, 'watchdog-stop-requested')), 'stop marker missing');
  } finally {
    fs.rmSync(s.root, { recursive: true, force: true });
  }
});

test('with no user service manager, start runs the old way and the log says so', () => {
  const s = scratch();
  const fallback = path.join(s.root, 'fake-watchdog.sh');
  const ran = path.join(s.root, 'ran');
  fs.writeFileSync(fallback, `echo "$1" > "${ran}"\n`);
  try {
    const r = run(s, ['start'], { WATCHDOG_SYSTEMCTL: '/nonexistent/systemctl', WATCHDOG_FALLBACK_SCRIPT: fallback });
    assert.equal(r.status, 0, r.stderr);
    assert.match(logText(s), /no user service manager here -- started the queue watchdog the old way/);
    for (let i = 0; i < 25 && !fs.existsSync(ran); i++) sleepMs(200);
    assert.equal(fs.readFileSync(ran, 'utf8').trim(), 'watchdog');
    assert.equal(callLines(s).length, 0);
  } finally {
    fs.rmSync(s.root, { recursive: true, force: true });
  }
});

test('record-pid writes the service main pid to queue-watchdog.pid', () => {
  const s = scratch();
  try {
    const r = run(s, ['record-pid'], { MAINPID: '4242' });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(fs.readFileSync(path.join(s.state, 'pids', 'queue-watchdog.pid'), 'utf8').trim(), '4242');
  } finally {
    fs.rmSync(s.root, { recursive: true, force: true });
  }
});

test('the unit file holds the restart rule, KillMode and OOMPolicy, and no start-limit or restart-delay', () => {
  const text = fs.readFileSync(UNIT_FILE, 'utf8');
  assert.match(text, /^Restart=on-failure$/m);
  assert.match(text, /^KillMode=process$/m);
  assert.match(text, /^OOMPolicy=continue$/m);
  assert.doesNotMatch(text, /StartLimit/);
  assert.doesNotMatch(text, /RestartSec/);
});

test('on-end sends exactly one owner message for an unexpected end, and none after a stop', () => {
  const s = scratch();
  const stub = path.join(s.root, 'notify-stub.js');
  const record = path.join(s.root, 'notify-record.txt');
  fs.writeFileSync(stub, `require('fs').appendFileSync(process.env.NOTIFY_RECORD, process.argv.slice(2).join(' ') + String.fromCharCode(10));\n`);
  const extra = { WATCHDOG_NOTIFY_SCRIPT: stub, NOTIFY_RECORD: record, SERVICE_RESULT: 'exit-code', EXIT_STATUS: '137' };
  try {
    const unexpected = run(s, ['on-end'], extra);
    assert.equal(unexpected.status, 0, unexpected.stderr);
    const lines = fs.readFileSync(record, 'utf8').split('\n').filter(Boolean);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /--level urgent/);
    fs.mkdirSync(s.state, { recursive: true });
    fs.writeFileSync(path.join(s.state, 'watchdog-stop-requested'), '');
    fs.rmSync(record);
    const stopped = run(s, ['on-end'], extra);
    assert.equal(stopped.status, 0, stopped.stderr);
    assert.equal(fs.existsSync(record), false, 'a message was sent after a stop');
  } finally {
    fs.rmSync(s.root, { recursive: true, force: true });
  }
});

test('a stop without a start through the service manager never talks to it', () => {
  const s = scratch();
  try {
    const r = run(s, ['stop']);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(callLines(s), []);
    assert.ok(fs.existsSync(path.join(s.state, 'watchdog-stop-requested')), 'stop marker missing');
  } finally {
    fs.rmSync(s.root, { recursive: true, force: true });
  }
});

test('start writes what launch.sh exports to an owner-only file, and orc-common.sh loads with only the unit\'s two env files', () => {
  const s = scratch();
  try {
    const odd = 'a "b" $HOME `c` \\d';
    const r = run(s, ['start'], {
      MODEL_URL: 'http://model.invalid', OLLAMA_URL: 'http://127.0.0.1:9', AGENT_MANAGER_HOST_LOCAL_MODEL: odd,
      AGENT_MANAGER_REPO_ROOT: path.join(s.root, 'repo'), AGENT_MANAGER_PIPELINE_DIR: path.join(s.root, 'pipeline'),
    });
    assert.equal(r.status, 0, r.stderr);
    const envFile = path.join(s.state, 'watchdog.env');
    assert.equal(fs.statSync(envFile).mode & 0o777, 0o600);
    // Only what the unit gives: an empty environment plus the env file (HOME and USER come from the service manager).
    const loaded = spawnSync('env', ['-i', `HOME=${s.home}`, 'PATH=/usr/bin:/bin', 'bash', '-c',
      'set -a; . "$1"; set +a; printf "%s\\n" "$AGENT_MANAGER_HOST_LOCAL_MODEL" "$OLLAMA_URL"; source "$2"; echo sourced', 'x',
      envFile, path.join(REPO, 'scripts', 'orc-common.sh')], { encoding: 'utf8', timeout: 20000 });
    assert.equal(loaded.status, 0, loaded.stderr);
    assert.deepEqual(loaded.stdout.split('\n').filter(Boolean), [odd, 'http://127.0.0.1:9', 'sourced']);
  } finally {
    fs.rmSync(s.root, { recursive: true, force: true });
  }
});

test('both units are installed filled in, with output appended to the watchdog log and the failure hook', () => {
  const s = scratch();
  try {
    assert.equal(run(s, ['start']).status, 0);
    const log = path.join(s.state, 'logs', 'queue-watchdog.log');
    const unit = fs.readFileSync(path.join(s.root, 'units', UNIT_NAME), 'utf8');
    const failed = fs.readFileSync(path.join(s.root, 'units', 'agent-manager-queue-watchdog-failed.service'), 'utf8');
    for (const text of [unit, failed]) {
      assert.doesNotMatch(text, /@(REPO|STATE|LOG)@/);
      assert.ok(text.includes(`StandardOutput=append:${log}\n`));
      assert.ok(text.includes(`StandardError=append:${log}\n`));
      assert.ok(text.includes(`EnvironmentFile=-${path.join(s.state, 'watchdog.env')}\n`));
    }
    assert.match(unit, /^OnFailure=agent-manager-queue-watchdog-failed\.service$/m);
    assert.match(unit, /^RestartMode=direct$/m);
    assert.match(failed, /watchdog-service\.sh on-failed$/m);
  } finally {
    fs.rmSync(s.root, { recursive: true, force: true });
  }
});

test('on-failed says stopped for good only when the unit has failed and no stop asked for it', () => {
  const s = scratch();
  const stub = path.join(s.root, 'notify-stub.js');
  const record = path.join(s.root, 'notify-record.txt');
  fs.writeFileSync(stub, `require('fs').appendFileSync(process.env.NOTIFY_RECORD, process.argv.slice(2).join(' ') + String.fromCharCode(10));\n`);
  const ask = (state) => {
    const ctl = path.join(s.bin, `ctl-${state}`);
    fs.writeFileSync(ctl, `#!/usr/bin/env bash\necho ${state}\n`, { mode: 0o755 });
    const r = run(s, ['on-failed'], { WATCHDOG_NOTIFY_SCRIPT: stub, NOTIFY_RECORD: record, WATCHDOG_SYSTEMCTL: ctl });
    assert.equal(r.status, 0, r.stderr);
    return fs.existsSync(record) ? fs.readFileSync(record, 'utf8').split('\n').filter(Boolean) : [];
  };
  try {
    assert.deepEqual(ask('activating'), []);
    const sent = ask('failed');
    assert.equal(sent.length, 1);
    assert.match(sent[0], /--key queue-watchdog-start-limit --title Queue watchdog stopped for good/);
    fs.writeFileSync(path.join(s.state, 'watchdog-stop-requested'), '');
    fs.rmSync(record);
    assert.deepEqual(ask('failed'), []);
  } finally {
    fs.rmSync(s.root, { recursive: true, force: true });
  }
});

test('an end with success is not announced as being restarted', () => {
  const s = scratch();
  const stub = path.join(s.root, 'notify-stub.js');
  const record = path.join(s.root, 'notify-record.txt');
  fs.writeFileSync(stub, `require('fs').appendFileSync(process.env.NOTIFY_RECORD, process.argv.slice(2).join(' ') + String.fromCharCode(10));\n`);
  try {
    const r = run(s, ['on-end'], { WATCHDOG_NOTIFY_SCRIPT: stub, NOTIFY_RECORD: record, SERVICE_RESULT: 'success', EXIT_STATUS: '0' });
    assert.equal(r.status, 0, r.stderr);
    const sent = fs.readFileSync(record, 'utf8');
    assert.match(sent, /will not be restarted/);
    assert.doesNotMatch(sent, /restarts it|restarting/);
  } finally {
    fs.rmSync(s.root, { recursive: true, force: true });
  }
});

test('the watchdog ends a SIGTERM with a failure status only as the main process of its service', () => {
  // Runs only the three lines of queue-watcher.sh that set the trap, never the watchdog itself; the signal goes to that shell alone.
  const text = fs.readFileSync(path.join(REPO, 'scripts', 'queue-watcher.sh'), 'utf8');
  const block = text.slice(text.indexOf('WATCHDOG_TERM_STATUS=0'), text.indexOf("' TERM INT", text.indexOf('WATCHDOG_TERM_STATUS=0')) + "' TERM INT".length);
  const statusWith = (prefix) => spawnSync('bash', ['-c', `${prefix}\n${block}\nkill -TERM $$\nsleep 1\nexit 7`], { encoding: 'utf8', timeout: 20000, env: { PATH: process.env.PATH } }).status;
  assert.equal(statusWith('SYSTEMD_EXEC_PID=$$'), 143);
  assert.equal(statusWith('SYSTEMD_EXEC_PID=1'), 0);
  assert.equal(statusWith(':'), 0);
});

test('stop.sh calls watchdog-service.sh stop before its first signal, and launch.sh calls start instead of the old start_bg', () => {
  const stopText = fs.readFileSync(path.join(REPO, 'scripts', 'stop.sh'), 'utf8');
  const callAt = stopText.indexOf('watchdog-service.sh" stop');
  const firstSignal = stopText.indexOf('kill -TERM "$pid"');
  const pidDirCheck = stopText.indexOf('if [[ ! -d "$PID_DIR" ]]; then');
  assert.ok(callAt >= 0, 'stop.sh does not call watchdog-service.sh stop');
  assert.ok(callAt < pidDirCheck, 'watchdog stop call is after the early-exit branches');
  assert.ok(callAt < firstSignal, 'watchdog stop call is after the first signal');
  const launchText = fs.readFileSync(path.join(REPO, 'scripts', 'launch.sh'), 'utf8');
  assert.equal(launchText.includes('start_bg "queue-watchdog"'), false);
  assert.ok(launchText.includes('watchdog-service.sh" start'), 'launch.sh does not call watchdog-service.sh start');
});
