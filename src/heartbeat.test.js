'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// Unit tests for heartbeat.js -- the JS-side write_heartbeat_file equivalent used to
// restore the "queued" vs "working" distinction inside local-draft.js's own lock-wait
// (see that file's own header for the full incident).

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const path = require('path');
const fs = require('fs');
const { writeHeartbeatFile, APPROVED_PASS_SET } = require('./heartbeat.js');

function withTempInstancesDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'heartbeat-test-'));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function readHb(dir, instanceId) {
  return JSON.parse(fs.readFileSync(path.join(dir, `${instanceId}.json`), 'utf8'));
}

test('writeHeartbeatFile writes the expected shape, including the real process pid', () => {
  withTempInstancesDir((dir) => {
    writeHeartbeatFile(dir, 'worker-reasoning', 'queued', 'qwen3.8:27b-q4_K_M', 'task-1', 'plan');
    const hb = readHb(dir, 'worker-reasoning');
    assert.equal(hb.instanceId, 'worker-reasoning');
    assert.equal(hb.pid, process.pid);
    assert.equal(hb.model, 'qwen3.8:27b-q4_K_M');
    assert.equal(hb.status, 'queued');
    assert.equal(hb.currentTaskId, 'task-1');
    assert.equal(hb.currentPass, 'plan');
    assert.ok(hb.lastHeartbeat);
    assert.ok(hb.stateSince);
  });
});

test('writeHeartbeatFile preserves stateSince across writes with the same status|pass|taskId|pid', () => {
  withTempInstancesDir((dir) => {
    writeHeartbeatFile(dir, 'worker-reasoning', 'working', 'm', 'task-1', 'plan');
    const first = readHb(dir, 'worker-reasoning');
    writeHeartbeatFile(dir, 'worker-reasoning', 'working', 'm', 'task-1', 'plan');
    const second = readHb(dir, 'worker-reasoning');
    assert.equal(second.stateSince, first.stateSince);
  });
});

test('writeHeartbeatFile resets stateSince when the pass changes (queued -> working transition)', () => {
  // Asserts stateSince === this write's own lastHeartbeat rather than comparing two
  // separate real-clock reads across calls -- two writes executed back to back in a unit
  // test can legitimately land in the same millisecond, which would make a cross-call
  // inequality check flaky without actually testing the real invariant (a key change
  // must NOT inherit the previous entry's stateSince, i.e. this write computed its own
  // fresh timestamp rather than copying the old one).
  withTempInstancesDir((dir) => {
    writeHeartbeatFile(dir, 'worker-reasoning', 'queued', 'm', 'task-1', 'plan');
    writeHeartbeatFile(dir, 'worker-reasoning', 'working', 'm', 'task-1', 'plan');
    const working = readHb(dir, 'worker-reasoning');
    assert.equal(working.stateSince, working.lastHeartbeat, 'a key change must produce a fresh stateSince, not an inherited one');
  });
});

test('writeHeartbeatFile carries startedAt forward from a prior write when not passed explicitly', () => {
  withTempInstancesDir((dir) => {
    writeHeartbeatFile(dir, 'worker-reasoning', 'idle', 'm', '', '', '2026-08-25T00:00:00.000Z');
    writeHeartbeatFile(dir, 'worker-reasoning', 'queued', 'm', 'task-1', 'plan');
    const hb = readHb(dir, 'worker-reasoning');
    assert.equal(hb.startedAt, '2026-08-25T00:00:00.000Z');
  });
});

// daemonPid (2026-09-07, Grimmethy: "the p40 has 2 tasks running on it and the gtx is
// idle" -- root-caused live to a real duplicate-daemon incident: check_instance_liveness
// used to trust plain `pid`, which this function overwrites with process.pid on every
// call -- once that child exits and the parent bash daemon has not yet written its own
// next "idle" heartbeat, the file showed a dead child pid, and a second daemon was
// allowed to start under the same instanceId). agent-manager-common.sh's
// write_heartbeat_file is the only ever WRITER of a fresh daemonPid value (this JS
// function never has the daemon's own pid to write); this function must only ever carry
// forward whatever value is already on disk.
test('writeHeartbeatFile carries daemonPid forward from a prior write, never sets it from its own process.pid', () => {
  withTempInstancesDir((dir) => {
    const hbPath = path.join(dir, 'worker-reasoning.json');
    fs.writeFileSync(hbPath, JSON.stringify({ instanceId: 'worker-reasoning', pid: 999999, daemonPid: 999999, status: 'idle' }));
    writeHeartbeatFile(dir, 'worker-reasoning', 'working', 'm', 'task-1', 'plan');
    const hb = readHb(dir, 'worker-reasoning');
    assert.equal(hb.daemonPid, 999999, 'daemonPid must be carried forward from the prior (daemon-written) value');
    assert.equal(hb.pid, process.pid, 'pid itself still reflects the currently-writing process, exactly as before');
    assert.notEqual(hb.daemonPid, hb.pid, 'this test only proves something if the two values actually differ');
  });
});

test('writeHeartbeatFile omits daemonPid entirely when no prior heartbeat ever set one (pre-fix file, or a fresh instance)', () => {
  withTempInstancesDir((dir) => {
    writeHeartbeatFile(dir, 'worker-reasoning', 'working', 'm', 'task-1', 'plan');
    const hb = readHb(dir, 'worker-reasoning');
    assert.equal('daemonPid' in hb, false);
  });
});

test('writeHeartbeatFile does not throw when the instances directory does not exist yet', () => {
  const dir = path.join(os.tmpdir(), `heartbeat-test-missing-${Date.now()}`);
  try {
    assert.doesNotThrow(() => writeHeartbeatFile(dir, 'worker-1', 'idle', null, '', ''));
    assert.ok(fs.existsSync(path.join(dir, 'worker-1.json')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('writeHeartbeatFile carries the borrowed-project label only while AGENT_MANAGER_BORROWING_FROM is set', () => {
  const fs2 = require('fs'); const os2 = require('os'); const path2 = require('path');
  const { writeHeartbeatFile } = require('./heartbeat.js');
  const dir = fs2.mkdtempSync(path2.join(os2.tmpdir(), 'hb-project-'));
  process.env.AGENT_MANAGER_BORROWING_FROM = 'agent-manager-hygiene';
  try { writeHeartbeatFile(dir, 'worker-x', 'working', 'm', 't1', 'plan', null); } finally { delete process.env.AGENT_MANAGER_BORROWING_FROM; }
  assert.equal(JSON.parse(fs2.readFileSync(path2.join(dir, 'worker-x.json'), 'utf8')).project, 'agent-manager-hygiene');
  writeHeartbeatFile(dir, 'worker-x', 'idle', 'm', '', '', null);
  assert.equal(JSON.parse(fs2.readFileSync(path2.join(dir, 'worker-x.json'), 'utf8')).project, undefined);
});

test('writeHeartbeatFile writes an approved currentPass value', () => {
  withTempInstancesDir((dir) => {
    writeHeartbeatFile(dir, 'worker-pass', 'working', 'm', 'task-1', 'plan');
    const hb = readHb(dir, 'worker-pass');
    assert.ok('currentPass' in hb, 'currentPass must be present');
    assert.ok(APPROVED_PASS_SET.has(hb.currentPass), `currentPass ${hb.currentPass} must be approved`);
  });
});

test('writeHeartbeatFile rejects an unapproved currentPass and writes no heartbeat file', () => {
  withTempInstancesDir((dir) => {
    assert.throws(() => writeHeartbeatFile(dir, 'worker-pass', 'working', 'm', 'task-1', 'not-a-real-pass'), /not-a-real-pass/);
    assert.equal(fs.existsSync(path.join(dir, 'worker-pass.json')), false);
  });
});

test('writeHeartbeatFile leaves no temp file behind after a successful write', () => {
  withTempInstancesDir((dir) => {
    writeHeartbeatFile(dir, 'worker-atomic', 'working', 'm', 't1', 'plan');
    writeHeartbeatFile(dir, 'worker-atomic', 'idle', 'm', '', '');
    assert.deepEqual(fs.readdirSync(dir).filter((f) => f !== 'lane-state.jsonl'), ['worker-atomic.json']);
  });
});

test('writeHeartbeatFile never leaves a partial heartbeat when the write dies before the rename', () => {
  withTempInstancesDir((dir) => {
    writeHeartbeatFile(dir, 'worker-atomic', 'working', 'm', 't1', 'plan');
    const before = fs.readFileSync(path.join(dir, 'worker-atomic.json'), 'utf8');
    const realRename = fs.renameSync;
    fs.renameSync = () => { throw new Error('simulated crash before rename'); };
    try {
      assert.throws(() => writeHeartbeatFile(dir, 'worker-atomic', 'idle', 'm', '', ''), /simulated crash/);
    } finally {
      fs.renameSync = realRename;
    }
    // The visible heartbeat is still the previous, fully-valid one -- never truncated or half-written.
    assert.equal(fs.readFileSync(path.join(dir, 'worker-atomic.json'), 'utf8'), before);
    assert.equal(JSON.parse(before).status, 'working');
  });
});

// FF-2: lane state ledger -- one row per status change in lane-state.jsonl.
function readLedger(dir) {
  const p = path.join(dir, 'lane-state.jsonl');
  if (!fs.existsSync(p)) return [];
  return fs.readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

test('writeHeartbeatFile appends exactly one ledger row when the status changes', () => {
  withTempInstancesDir((dir) => {
    writeHeartbeatFile(dir, 'worker-ledger', 'idle', 'm', '', '');
    writeHeartbeatFile(dir, 'worker-ledger', 'working', 'm', 'task-1', 'plan');
    const rows = readLedger(dir);
    assert.equal(rows.length, 2, 'first write plus one status change = two rows');
    const last = rows[1];
    assert.deepEqual(Object.keys(last).sort(), ['at', 'lane', 'pass', 'status', 'taskId']);
    assert.equal(last.lane, 'worker-ledger');
    assert.equal(last.status, 'working');
    assert.equal(last.taskId, 'task-1');
    assert.equal(last.pass, 'plan');
  });
});

test('writeHeartbeatFile appends nothing when the same status is written again', () => {
  withTempInstancesDir((dir) => {
    writeHeartbeatFile(dir, 'worker-ledger', 'working', 'm', 'task-1', 'plan');
    writeHeartbeatFile(dir, 'worker-ledger', 'working', 'm', 'task-1', 'plan');
    assert.equal(readLedger(dir).length, 1);
  });
});

test('an unwritable ledger does not stop the heartbeat file being written', () => {
  withTempInstancesDir((dir) => {
    fs.mkdirSync(path.join(dir, 'lane-state.jsonl'));
    assert.doesNotThrow(() => writeHeartbeatFile(dir, 'worker-ledger', 'working', 'm', 'task-1', 'plan'));
    assert.equal(readHb(dir, 'worker-ledger').status, 'working');
  });
});

// 2026-10-18 (brain-dump 1905): reader-side opt-out for a worker-* heartbeat that never claims.
test('isNonAssignableHeartbeat is true only for assignable === false', () => {
  const { isNonAssignableHeartbeat } = require('./heartbeat.js');
  assert.equal(isNonAssignableHeartbeat({ instanceId: 'worker-kaggle-p40', assignable: false }), true);
  assert.equal(isNonAssignableHeartbeat({ instanceId: 'worker-3090' }), false);
  assert.equal(isNonAssignableHeartbeat({ instanceId: 'worker-3090', assignable: true }), false);
  assert.equal(isNonAssignableHeartbeat({ instanceId: 'worker-3090', assignable: null }), false);
  assert.equal(isNonAssignableHeartbeat({ instanceId: 'worker-3090', assignable: 'false' }), false, 'only the boolean opts out');
  assert.equal(isNonAssignableHeartbeat(null), false);
  assert.equal(isNonAssignableHeartbeat('worker-3090'), false);
});

// FF-5: the shell writer (agent-manager-common.sh write_heartbeat_file) appends ledger rows too.
const { execFileSync } = require('child_process');
const COMMON_SH = path.join(__dirname, '..', 'scripts', 'agent-manager-common.sh');
function bashWrite(dir, instanceId, status, taskId, pass) {
  execFileSync('bash', ['-c', 'source "$1"; INSTANCES_DIR="$2"; write_heartbeat_file "$3" "$4" "m" "$5" "$6" ""', 'bash', COMMON_SH, dir, instanceId, status, taskId || '', pass || ''], { stdio: 'pipe' });
}

test('bash writer appends a ledger row on idle then working (two rows)', () => {
  withTempInstancesDir((dir) => {
    bashWrite(dir, 'worker-bash-a', 'idle', '', '');
    bashWrite(dir, 'worker-bash-a', 'working', 'task-1', 'plan');
    const rows = readLedger(dir);
    assert.equal(rows.length, 2);
    assert.equal(rows[1].status, 'working');
    assert.equal(rows[1].lane, 'worker-bash-a');
    assert.equal(rows[1].taskId, 'task-1');
    assert.equal(rows[1].pass, 'plan');
  });
});

test('bash writer appends nothing when the same status is written twice (one row)', () => {
  withTempInstancesDir((dir) => {
    bashWrite(dir, 'worker-bash-b', 'idle', '', '');
    bashWrite(dir, 'worker-bash-b', 'idle', '', '');
    assert.equal(readLedger(dir).length, 1);
  });
});

test('bash writer still writes the heartbeat when the ledger is unwritable', () => {
  withTempInstancesDir((dir) => {
    fs.mkdirSync(path.join(dir, 'lane-state.jsonl'));
    bashWrite(dir, 'worker-bash-c', 'working', 'task-1', 'plan');
    assert.equal(readHb(dir, 'worker-bash-c').status, 'working');
  });
});

test('a JS working write followed by a bash idle write appends both rows', () => {
  withTempInstancesDir((dir) => {
    writeHeartbeatFile(dir, 'worker-mixed', 'working', 'm', 'task-1', 'plan');
    bashWrite(dir, 'worker-mixed', 'idle', '', '');
    const rows = readLedger(dir);
    assert.equal(rows.length, 2);
    assert.equal(rows[0].status, 'working');
    assert.equal(rows[1].status, 'idle');
  });
});
