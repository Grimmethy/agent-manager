'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { drainStep, finishDrain, readLanes, readLaneStatuses, workerUnits } = require('./node-code-drain.js');
const { PENDING_FILE } = require('./node-code-restart.js');

const NEW_SHA = `aaaaaaaa${'b'.repeat(32)}`;
const NOW = Date.parse('2026-11-16T12:00:00.000Z');

function withDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'node-code-drain-'));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function writeRecord(dir, overrides = {}) {
  fs.mkdirSync(path.join(dir, 'instances'), { recursive: true });
  const record = {
    oldSha: 'c'.repeat(40),
    newSha: NEW_SHA,
    units: true,
    pipeline: true,
    matched: { units: [], pipeline: [] },
    since: new Date(NOW - 60000).toISOString(),
    alerted: false,
    ...overrides,
  };
  fs.writeFileSync(path.join(dir, 'instances', PENDING_FILE), JSON.stringify(record));
  return record;
}

function readRecordFile(dir) {
  return JSON.parse(fs.readFileSync(path.join(dir, 'instances', PENDING_FILE), 'utf8'));
}

function fakes({ pause = null, lanes = ['idle'], draft = false } = {}) {
  const calls = { readPause: 0, setPause: [], clearPause: 0, notify: [], lanes: 0, drafts: 0 };
  return {
    calls,
    pauses: {
      readPause: () => {
        calls.readPause += 1;
        return pause;
      },
      setPause: (scope, opts) => {
        calls.setPause.push({ scope, ...opts });
        return null;
      },
      clearPause: () => {
        calls.clearPause += 1;
        return true;
      },
    },
    lanes: () => {
      calls.lanes += 1;
      return lanes;
    },
    drafts: () => {
      calls.drafts += 1;
      return draft;
    },
    notify: (message) => {
      calls.notify.push(message);
      return { sent: true };
    },
  };
}

test('no record means none and no calls', () => {
  withDir((dir) => {
    const f = fakes();
    assert.strictEqual(drainStep({ pipelineDir: dir, env: {}, now: NOW, ...f }), 'none');
    assert.strictEqual(f.calls.readPause, 0);
    assert.strictEqual(f.calls.setPause.length, 0);
    assert.strictEqual(f.calls.clearPause, 0);
    assert.strictEqual(f.calls.notify.length, 0);
    assert.strictEqual(f.calls.lanes, 0);
    assert.strictEqual(f.calls.drafts, 0);
  });
});

test('foreign pause is never written over or cleared, one notice over five calls', () => {
  withDir((dir) => {
    writeRecord(dir);
    const f = fakes({ pause: { source: 'operator', reason: 'manual' } });
    for (let i = 0; i < 5; i += 1) {
      assert.strictEqual(drainStep({ pipelineDir: dir, env: {}, now: NOW, ...f }), 'blocked');
    }
    assert.strictEqual(f.calls.setPause.length, 0);
    assert.strictEqual(f.calls.clearPause, 0);
    assert.strictEqual(f.calls.notify.length, 1);
    assert.strictEqual(f.calls.notify[0].key, 'code-restart-blocked:aaaaaaaa');
    assert.strictEqual(readRecordFile(dir).alerted, true);
  });
});

test('busy lane waits and the own pause is set with newSha8 in the reason', () => {
  withDir((dir) => {
    writeRecord(dir);
    const f = fakes({ lanes: ['busy'] });
    assert.strictEqual(drainStep({ pipelineDir: dir, env: {}, now: NOW, ...f, lanes: () => [{ laneId: 'worker-busy', status: 'working' }], laneIds: () => ['worker-busy'] }), 'waiting');
    assert.strictEqual(f.calls.setPause.length, 1);
    assert.strictEqual(f.calls.setPause[0].scope, 'node');
    assert.strictEqual(f.calls.setPause[0].source, 'code-sync');
    assert.ok(f.calls.setPause[0].reason.includes('aaaaaaaa'));
    assert.strictEqual(f.calls.setPause[0].ttlMin, 5);
    assert.strictEqual(f.calls.clearPause, 0);
  });
});

test('in-flight draft waits even when every lane is idle', () => {
  withDir((dir) => {
    writeRecord(dir);
    const f = fakes({ lanes: ['idle', 'disabled'], draft: true });
    assert.strictEqual(drainStep({ pipelineDir: dir, env: {}, now: NOW, ...f }), 'waiting');
  });
});

test('idle lanes with no draft are restarted at the second heartbeat, then the node is ready', () => {
  withDir((dir) => {
    writeRecord(dir);
    const f = fakes({ draft: false });
    const restarts = [];
    const run = (cmd, args) => { restarts.push(args[2]); return ''; };
    const step = () => drainStep({ pipelineDir: dir, env: {}, now: NOW, ...f, lanes: () => [{ laneId: 'worker-a', status: 'idle' }], laneIds: () => ['worker-a'], run });
    assert.strictEqual(step(), 'waiting');
    assert.strictEqual(step(), 'ready');
    assert.deepStrictEqual(restarts, ['am-node-pull.service', 'am-node-worker-a.service']);
  });
});

test('own pause is refreshed on every non-foreign call', () => {
  withDir((dir) => {
    writeRecord(dir);
    const f = fakes({ lanes: ['busy'] });
    for (let i = 0; i < 3; i += 1) drainStep({ pipelineDir: dir, env: {}, now: NOW, ...f, lanes: () => [{ laneId: 'worker-busy', status: 'working' }], laneIds: () => ['worker-busy'] });
    assert.strictEqual(f.calls.setPause.length, 3);
  });
});

test('past the default limit returns stuck, alerts once, clears nothing', () => {
  withDir((dir) => {
    writeRecord(dir, { since: new Date(NOW - 31 * 60 * 1000).toISOString() });
    const f = fakes({ lanes: ['busy'] });
    for (let i = 0; i < 3; i += 1) {
      assert.strictEqual(drainStep({ pipelineDir: dir, env: {}, now: NOW, ...f }), 'stuck');
    }
    assert.strictEqual(f.calls.clearPause, 0);
    assert.strictEqual(f.calls.setPause.length, 0);
    assert.strictEqual(f.calls.notify.length, 1);
    assert.strictEqual(f.calls.notify[0].key, 'code-restart-stuck:aaaaaaaa');
    assert.strictEqual(readRecordFile(dir).stuckAlerted, true);
  });
});

test('custom AGENT_MANAGER_CODE_DRAIN_MAX_MIN is honoured', () => {
  withDir((dir) => {
    writeRecord(dir, { since: new Date(NOW - 11 * 60 * 1000).toISOString() });
    const f = fakes({ lanes: ['busy'] });
    assert.strictEqual(drainStep({ pipelineDir: dir, env: { AGENT_MANAGER_CODE_DRAIN_MAX_MIN: '10' }, now: NOW, ...f }), 'stuck');
    const g = fakes({ lanes: ['busy'] });
    assert.strictEqual(drainStep({ pipelineDir: dir, env: { AGENT_MANAGER_CODE_DRAIN_MAX_MIN: '20' }, now: NOW, ...g, lanes: () => [{ laneId: 'worker-busy', status: 'working' }], laneIds: () => ['worker-busy'] }), 'waiting');
  });
});

test('readLaneStatuses ignores non-heartbeat JSON and the pending record', () => {
  withDir((dir) => {
    writeRecord(dir);
    const instances = path.join(dir, 'instances');
    fs.writeFileSync(path.join(instances, 'worker-1.json'), JSON.stringify({ status: 'idle' }));
    fs.writeFileSync(path.join(instances, 'other.json'), JSON.stringify({ foo: 1 }));
    assert.deepStrictEqual(readLaneStatuses(dir), ['idle']);
  });
});

test('lane name in the stuck notice comes from laneId, then instanceId, then the file name', () => {
  withDir((dir) => {
    writeRecord(dir, { since: new Date(NOW - 31 * 60 * 1000).toISOString() });
    const instances = path.join(dir, 'instances');
    fs.writeFileSync(path.join(instances, 'file-a.json'), JSON.stringify({ status: 'busy', laneId: 'lane-alpha' }));
    fs.writeFileSync(path.join(instances, 'file-b.json'), JSON.stringify({ status: 'busy', instanceId: 'inst-beta' }));
    fs.writeFileSync(path.join(instances, 'file-c.json'), JSON.stringify({ status: 'busy' }));
    const notices = [];
    const result = drainStep({
      pipelineDir: dir,
      env: {},
      now: NOW,
      drafts: () => false,
      notify: (message) => {
        notices.push(message);
        return { sent: true };
      },
    });
    assert.strictEqual(result, 'stuck');
    assert.strictEqual(notices.length, 1);
    assert.ok(notices[0].text.includes('lane-alpha: busy'), notices[0].text);
    assert.ok(notices[0].text.includes('inst-beta: busy'), notices[0].text);
    assert.ok(notices[0].text.includes('file-c: busy'), notices[0].text);
    assert.ok(!notices[0].text.includes('file-a: busy'), notices[0].text);
    assert.ok(!notices[0].text.includes('file-b: busy'), notices[0].text);
  });
});

test('readLaneStatuses reports disabled for a gone owner and keeps working for a live one', () => {
  withDir((dir) => {
    const instances = path.join(dir, 'instances');
    fs.mkdirSync(instances, { recursive: true });
    fs.writeFileSync(path.join(instances, 'gone-lane.json'), JSON.stringify({ status: 'working', pid: 4242, laneId: 'gone' }));
    fs.writeFileSync(path.join(instances, 'live-lane.json'), JSON.stringify({ status: 'working', pid: 4343, laneId: 'live', lastHeartbeat: '2026-11-16T11:59:00.000Z' }));
    const reader = {
      readStat: (pid) => {
        if (pid === 4242) {
          const e = new Error('no such process');
          e.code = 'ENOENT';
          throw e;
        }
        return { startTicks: 0 };
      },
      readBootTime: () => 0,
      readCmdline: () => '',
    };
    assert.deepStrictEqual(readLaneStatuses(dir, reader).sort(), ['disabled', 'working']);
    const onlyLive = fs.mkdtempSync(path.join(os.tmpdir(), 'node-code-drain-live-'));
    try {
      fs.mkdirSync(path.join(onlyLive, 'instances'));
      fs.writeFileSync(path.join(onlyLive, 'instances', 'live-lane.json'), JSON.stringify({ status: 'working', pid: 4343, laneId: 'live', lastHeartbeat: '2026-11-16T11:59:00.000Z' }));
      assert.deepStrictEqual(readLaneStatuses(onlyLive, reader), ['working']);
    } finally {
      fs.rmSync(onlyLive, { recursive: true, force: true });
    }
  });
});

function onEnv(extra = {}) {
  return { AGENT_MANAGER_CODE_PULL: 'on', AGENT_MANAGER_REPO_ROOT: '/repo', ...extra };
}

function finishFakes({ pause = null, failUnit = null } = {}) {
  const calls = { run: [], clearPause: 0, notify: [] };
  return {
    calls,
    run: (cmd, args) => {
      calls.run.push([cmd, ...args]);
      if (failUnit && args.includes(failUnit)) throw new Error('unit failed');
      return '';
    },
    notify: (message) => {
      calls.notify.push(message);
      return { sent: true };
    },
    pauses: {
      readPause: () => pause,
      setPause: () => null,
      clearPause: () => {
        calls.clearPause += 1;
        return true;
      },
    },
  };
}

test('finishDrain runs units before launch.sh and clears our own pause', () => {
  withDir((dir) => {
    writeRecord(dir);
    const f = finishFakes({ pause: { source: 'code-sync' } });
    const result = finishDrain({ pipelineDir: dir, env: onEnv(), now: NOW, run: f.run, notify: f.notify, pauses: f.pauses });
    assert.strictEqual(result, 'restarted');
    assert.deepStrictEqual(f.calls.run, [
      ['systemctl', '--user', 'restart', 'am-node-pull.service'],
      ['/repo/scripts/launch.sh'],
    ]);
    assert.strictEqual(f.calls.clearPause, 1);
    assert.strictEqual(f.calls.notify.length, 0);
    assert.strictEqual(fs.existsSync(path.join(dir, 'instances', PENDING_FILE)), false);
    const audit = fs.readFileSync(path.join(dir, 'instances', 'code-restart.log'), 'utf8').trim().split('\n');
    assert.strictEqual(audit.length, 2);
  });
});

test('finishDrain with units false skips systemctl', () => {
  withDir((dir) => {
    writeRecord(dir, { units: false });
    const f = finishFakes();
    finishDrain({ pipelineDir: dir, env: onEnv(), now: NOW, run: f.run, notify: f.notify, pauses: f.pauses });
    assert.deepStrictEqual(f.calls.run, [['/repo/scripts/launch.sh']]);
  });
});

test('finishDrain with pipeline false skips launch.sh', () => {
  withDir((dir) => {
    writeRecord(dir, { pipeline: false });
    const f = finishFakes();
    finishDrain({ pipelineDir: dir, env: onEnv(), now: NOW, run: f.run, notify: f.notify, pauses: f.pauses });
    assert.deepStrictEqual(f.calls.run, [['systemctl', '--user', 'restart', 'am-node-pull.service']]);
  });
});

test('finishDrain leaves a foreign pause in place', () => {
  withDir((dir) => {
    writeRecord(dir);
    const f = finishFakes({ pause: { source: 'operator' } });
    finishDrain({ pipelineDir: dir, env: onEnv(), now: NOW, run: f.run, notify: f.notify, pauses: f.pauses });
    assert.strictEqual(f.calls.clearPause, 0);
  });
});

test('one failing unit does not stop launch.sh and notifies once; the pause is still cleared', () => {
  withDir((dir) => {
    writeRecord(dir);
    const f = finishFakes({ pause: { source: 'code-sync' }, failUnit: 'bad.service' });
    const env = onEnv({ AGENT_MANAGER_CODE_RESTART_UNITS: 'bad.service, good.service' });
    assert.strictEqual(finishDrain({ pipelineDir: dir, env, now: NOW, run: f.run, notify: f.notify, pauses: f.pauses }), 'failed');
    assert.ok(f.calls.run.some((c) => c[0] === '/repo/scripts/launch.sh'));
    assert.strictEqual(f.calls.notify.length, 1);
    assert.ok(f.calls.notify[0].key.startsWith('code-restart-failed:'));
    assert.strictEqual(f.calls.notify[0].key, 'code-restart-failed:aaaaaaaa');
    assert.strictEqual(f.calls.clearPause, 1);
    assert.strictEqual(readRecordFile(dir).restartAttempted, true);
  });
});

test('finishDrain does not repeat a failed restart on the next call', () => {
  withDir((dir) => {
    writeRecord(dir);
    const f = finishFakes({ failUnit: 'am-node-pull.service' });
    finishDrain({ pipelineDir: dir, env: onEnv(), now: NOW, run: f.run, notify: f.notify, pauses: f.pauses });
    const before = f.calls.run.length;
    assert.strictEqual(finishDrain({ pipelineDir: dir, env: onEnv(), now: NOW, run: f.run, notify: f.notify, pauses: f.pauses }), 'none');
    assert.strictEqual(f.calls.run.length, before);
    assert.strictEqual(f.calls.notify.length, 1);
  });
});

test('finishDrain is off unless AGENT_MANAGER_CODE_PULL is on or dry-run', () => {
  withDir((dir) => {
    writeRecord(dir);
    const f = finishFakes({ pause: { source: 'code-sync' } });
    assert.strictEqual(finishDrain({ pipelineDir: dir, env: {}, now: NOW, run: f.run, notify: f.notify, pauses: f.pauses }), 'off');
    assert.strictEqual(f.calls.run.length, 0);
    assert.strictEqual(f.calls.clearPause, 0);
    assert.strictEqual(fs.existsSync(path.join(dir, 'instances', PENDING_FILE)), true);
  });
});

test('finishDrain dry-run audits only and changes nothing', () => {
  withDir((dir) => {
    writeRecord(dir);
    const f = finishFakes({ pause: { source: 'code-sync' } });
    assert.strictEqual(finishDrain({ pipelineDir: dir, env: onEnv({ AGENT_MANAGER_CODE_PULL: 'dry-run' }), now: NOW, run: f.run, notify: f.notify, pauses: f.pauses }), 'dry-run');
    assert.strictEqual(f.calls.run.length, 0);
    assert.strictEqual(f.calls.clearPause, 0);
    assert.strictEqual(f.calls.notify.length, 0);
    assert.strictEqual(readRecordFile(dir).restartAttempted, undefined);
    assert.ok(fs.existsSync(path.join(dir, 'instances', 'code-restart.log')));
  });
});

test('finishDrain with AGENT_MANAGER_REPO_ROOT unset audits launch.sh as a failure', () => {
  withDir((dir) => {
    writeRecord(dir, { units: false });
    const f = finishFakes();
    const env = { AGENT_MANAGER_CODE_PULL: 'on' };
    assert.strictEqual(finishDrain({ pipelineDir: dir, env, now: NOW, run: f.run, notify: f.notify, pauses: f.pauses }), 'failed');
    assert.strictEqual(f.calls.run.length, 0);
    assert.strictEqual(f.calls.notify.length, 1);
  });
});

// --- node code sync: no-pipeline node, dead-lane heartbeat, named failed step (HUB1183, carried) ---
const { checkNoPipeline } = require('./node-code-drain-no-pipeline.js');
const { isPidAlive } = require('./pid-check.js');

test('checkNoPipeline needs a node id AND the explicit off switch', () => {
  assert.strictEqual(checkNoPipeline({ env: { AGENT_MANAGER_NODE_ID: 'grimm', AGENT_MANAGER_CODE_RESTART_PIPELINE: 'off' } }), true);
  assert.strictEqual(checkNoPipeline({ env: { AGENT_MANAGER_NODE_ID: 'grimm' } }), false);
  assert.strictEqual(checkNoPipeline({ env: { AGENT_MANAGER_CODE_RESTART_PIPELINE: 'off' } }), false);
  assert.strictEqual(checkNoPipeline({ env: { AGENT_MANAGER_NODE_ID: '', AGENT_MANAGER_CODE_RESTART_PIPELINE: 'off' } }), false);
  assert.strictEqual(checkNoPipeline({ env: { AGENT_MANAGER_NODE_ID: '0', AGENT_MANAGER_CODE_RESTART_PIPELINE: 'off' } }), false);
  assert.strictEqual(checkNoPipeline({ env: { AGENT_MANAGER_NODE_ID: 'grimm', AGENT_MANAGER_CODE_RESTART_PIPELINE: 'on' } }), false);
});

test('isPidAlive: this process is alive, an impossible pid and junk are not', () => {
  assert.strictEqual(isPidAlive(process.pid), true);
  assert.strictEqual(isPidAlive(2 ** 22 + 12345), false);
  for (const junk of [null, undefined, 0, -5, 1.5, 'abc', NaN]) assert.strictEqual(isPidAlive(junk), false);
});

test('finishDrain on a node with no pipeline still restarts the units, skips only launch.sh and audits it as skipped', () => {
  withDir((dir) => {
    writeRecord(dir);
    const f = finishFakes({ pause: { source: 'code-sync' } });
    const env = onEnv({ AGENT_MANAGER_NODE_ID: 'grimm', AGENT_MANAGER_CODE_RESTART_PIPELINE: 'off' });
    delete env.AGENT_MANAGER_REPO_ROOT;
    assert.strictEqual(finishDrain({ pipelineDir: dir, env, now: NOW, run: f.run, notify: f.notify, pauses: f.pauses }), 'restarted');
    assert.deepStrictEqual(f.calls.run, [['systemctl', '--user', 'restart', 'am-node-pull.service']]);
    assert.strictEqual(f.calls.notify.length, 0);
    assert.strictEqual(f.calls.clearPause, 1);
    assert.strictEqual(fs.existsSync(path.join(dir, 'instances', PENDING_FILE)), false);
    const audit = fs.readFileSync(path.join(dir, 'instances', 'code-restart.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.strictEqual(audit.length, 2);
    assert.strictEqual(audit[1].step, 'launch.sh');
    assert.strictEqual(audit[1].result, 'skipped');
    assert.strictEqual(audit[1].reason, 'no pipeline on this node');
  });
});

test('finishDrain without the off switch still fails launch.sh when the repo root is unset, even on a node', () => {
  withDir((dir) => {
    writeRecord(dir, { units: false });
    const f = finishFakes();
    const env = { AGENT_MANAGER_CODE_PULL: 'on', AGENT_MANAGER_NODE_ID: 'grimm' };
    assert.strictEqual(finishDrain({ pipelineDir: dir, env, now: NOW, run: f.run, notify: f.notify, pauses: f.pauses }), 'failed');
    assert.strictEqual(f.calls.notify.length, 1);
  });
});

test('finishDrain on a no-pipeline node still reports a failed unit restart', () => {
  withDir((dir) => {
    writeRecord(dir);
    const f = finishFakes({ pause: { source: 'code-sync' }, failUnit: 'bad.service' });
    const env = onEnv({ AGENT_MANAGER_NODE_ID: 'grimm', AGENT_MANAGER_CODE_RESTART_PIPELINE: 'off', AGENT_MANAGER_CODE_RESTART_UNITS: 'bad.service' });
    assert.strictEqual(finishDrain({ pipelineDir: dir, env, now: NOW, run: f.run, notify: f.notify, pauses: f.pauses }), 'failed');
    assert.strictEqual(f.calls.notify.length, 1);
  });
});

test('finishDrain dry-run on a no-pipeline node audits launch.sh as skipped and runs nothing', () => {
  withDir((dir) => {
    writeRecord(dir);
    const f = finishFakes();
    const env = onEnv({ AGENT_MANAGER_CODE_PULL: 'dry-run', AGENT_MANAGER_NODE_ID: 'grimm', AGENT_MANAGER_CODE_RESTART_PIPELINE: 'off' });
    assert.strictEqual(finishDrain({ pipelineDir: dir, env, now: NOW, run: f.run, notify: f.notify, pauses: f.pauses }), 'dry-run');
    assert.strictEqual(f.calls.run.length, 0);
    const audit = fs.readFileSync(path.join(dir, 'instances', 'code-restart.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.strictEqual(audit.find((l) => l.step === 'launch.sh').result, 'skipped');
  });
});

test('finishDrain on a no-pipeline node with a pipeline-rule match restarts the worker units and skips launch.sh', () => {
  withDir((dir) => {
    writeRecord(dir, { units: false, pipeline: true });
    const f = finishFakes({ pause: { source: 'code-sync' } });
    const env = { AGENT_MANAGER_CODE_PULL: 'on', AGENT_MANAGER_REPO_ROOT: '/repo', AGENT_MANAGER_NODE_ID: 'grimm', AGENT_MANAGER_CODE_RESTART_PIPELINE: 'off', AGENT_MANAGER_CODE_RESTART_WORKER_UNITS: 'am-node-worker-cloud4.service, am-node-worker-cloud5.service' };
    assert.strictEqual(finishDrain({ pipelineDir: dir, env, now: NOW, run: f.run, notify: f.notify, pauses: f.pauses }), 'restarted');
    assert.deepStrictEqual(f.calls.run, [
      ['systemctl', '--user', 'restart', 'am-node-worker-cloud4.service'],
      ['systemctl', '--user', 'restart', 'am-node-worker-cloud5.service'],
    ]);
    assert.strictEqual(f.calls.clearPause, 1);
    const audit = fs.readFileSync(path.join(dir, 'instances', 'code-restart.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.strictEqual(audit.find((l) => l.step === 'launch.sh').result, 'skipped');
  });
});

test('finishDrain on a node with a pipeline runs launch.sh and adds no worker restarts', () => {
  withDir((dir) => {
    writeRecord(dir, { units: false });
    const f = finishFakes();
    const env = onEnv({ AGENT_MANAGER_CODE_RESTART_WORKER_UNITS: 'am-node-worker-cloud4.service' });
    finishDrain({ pipelineDir: dir, env, now: NOW, run: f.run, notify: f.notify, pauses: f.pauses });
    assert.deepStrictEqual(f.calls.run, [['/repo/scripts/launch.sh']]);
  });
});

test('finishDrain on a no-pipeline node with the worker setting unset restarts no workers', () => {
  withDir((dir) => {
    writeRecord(dir, { units: false, pipeline: true });
    const f = finishFakes();
    const env = { AGENT_MANAGER_CODE_PULL: 'on', AGENT_MANAGER_NODE_ID: 'grimm', AGENT_MANAGER_CODE_RESTART_PIPELINE: 'off' };
    assert.strictEqual(finishDrain({ pipelineDir: dir, env, now: NOW, run: f.run, notify: f.notify, pauses: f.pauses }), 'restarted');
    assert.deepStrictEqual(f.calls.run, []);
    assert.strictEqual(f.calls.notify.length, 0);
  });
});

test('workerUnits reads the comma-separated setting and defaults to none', () => {
  assert.deepStrictEqual(workerUnits({}), []);
  assert.deepStrictEqual(workerUnits({ AGENT_MANAGER_CODE_RESTART_WORKER_UNITS: ' a.service , ,b.service' }), ['a.service', 'b.service']);
});

test('the failed-restart notice names the step that failed', () => {
  withDir((dir) => {
    writeRecord(dir);
    const f = finishFakes({ pause: { source: 'code-sync' }, failUnit: 'bad.service' });
    const env = onEnv({ AGENT_MANAGER_CODE_RESTART_UNITS: 'bad.service, good.service' });
    finishDrain({ pipelineDir: dir, env, now: NOW, run: f.run, notify: f.notify, pauses: f.pauses });
    assert.match(f.calls.notify[0].text, /restart bad\.service/);
    assert.doesNotMatch(f.calls.notify[0].text, /restart good\.service/);
  });
});

function writeBeat(dir, name, beat) {
  fs.mkdirSync(path.join(dir, 'instances'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'instances', name), JSON.stringify(beat));
}

test('readLaneStatuses reports a lane whose process is gone as disabled, however it was left', () => {
  withDir((dir) => {
    writeBeat(dir, 'worker-gone.json', { status: 'working', pid: 2 ** 22 + 777, daemonPid: 2 ** 22 + 778, lastHeartbeat: '2026-12-03T01:01:26.334Z' });
    assert.deepStrictEqual(readLaneStatuses(dir), ['disabled']);
  });
});

test('readLaneStatuses never touches a live lane, even with a very old heartbeat', () => {
  withDir((dir) => {
    writeBeat(dir, 'worker-live.json', { status: 'working', pid: 4242, lastHeartbeat: '2020-01-01T00:00:00.000Z' });
    const proc = procTable({ 4242: { startMs: Date.parse('2019-12-31T00:00:00.000Z') } });
    assert.deepStrictEqual(readLaneStatuses(dir, proc), ['working']);
  });
});

test('readLaneStatuses keeps a lane busy while its wrapper (daemonPid) is alive even if its pid is gone', () => {
  withDir((dir) => {
    writeBeat(dir, 'worker-wrapped.json', { status: 'working', pid: 2 ** 22 + 779, daemonPid: process.pid });
    assert.deepStrictEqual(readLaneStatuses(dir), ['working']);
  });
});

test('readLaneStatuses leaves a heartbeat with no pid exactly as it reports', () => {
  withDir((dir) => {
    writeBeat(dir, 'worker-nopid.json', { status: 'working' });
    assert.deepStrictEqual(readLaneStatuses(dir), ['working']);
  });
});

test('a drain blocked only by a dead lane heartbeat becomes ready', () => {
  withDir((dir) => {
    writeRecord(dir);
    writeBeat(dir, 'worker-gone.json', { status: 'working', pid: 2 ** 22 + 777 });
    writeBeat(dir, 'worker-idle.json', { status: 'idle', pid: process.pid });
    const f = fakes({ draft: false });
    const step = () => drainStep({ pipelineDir: dir, env: onEnv(), now: NOW, pauses: f.pauses, drafts: f.drafts, notify: f.notify, laneIds: () => ['worker-gone', 'worker-idle'], run: () => '' });
    assert.strictEqual(step(), 'waiting');
    assert.strictEqual(step(), 'ready');
  });
});

test('isPidAlive counts a process we may not signal (EPERM) as alive and any other error as gone', () => {
  const real = process.kill;
  try {
    process.kill = () => { const e = new Error('not permitted'); e.code = 'EPERM'; throw e; };
    assert.strictEqual(isPidAlive(4242), true);
    process.kill = () => { const e = new Error('no such process'); e.code = 'ESRCH'; throw e; };
    assert.strictEqual(isPidAlive(4242), false);
  } finally {
    process.kill = real;
  }
});

// --- lane owner check (checkLaneOwner) through an injected process table: reused pid, live lane, stuck notice ---
const BOOT_SEC = Date.parse('2026-11-01T00:00:00.000Z') / 1000;

// A fake /proc: table maps pid -> { startMs, cmd }. A pid not in the table reads as ENOENT (the process has exited).
function procTable(table) {
  const gone = (pid) => {
    const e = new Error(`no /proc/${pid}`);
    e.code = 'ENOENT';
    return e;
  };
  return {
    readStat: (pid) => {
      if (!table[pid]) throw gone(pid);
      return { startTicks: (table[pid].startMs / 1000 - BOOT_SEC) * 100 };
    },
    readCmdline: (pid) => {
      if (!table[pid]) throw gone(pid);
      return table[pid].cmd || '';
    },
    readBootTime: () => BOOT_SEC,
  };
}

test('a lane whose pid was reused by a later process does not block the drain', () => {
  withDir((dir) => {
    writeRecord(dir);
    writeBeat(dir, 'worker-reused.json', { status: 'working', pid: 4242, lastHeartbeat: new Date(NOW - 60000).toISOString() });
    const proc = procTable({ 4242: { startMs: NOW - 30000 } });
    assert.deepStrictEqual(readLaneStatuses(dir, proc), ['disabled']);
    const f = fakes({ draft: false });
    const step = () => drainStep({ pipelineDir: dir, env: onEnv(), now: NOW, pauses: f.pauses, drafts: f.drafts, notify: f.notify, procReader: proc, laneIds: () => ['worker-reused'], run: () => '' });
    assert.strictEqual(step(), 'waiting');
    assert.strictEqual(step(), 'ready');
  });
});

test('a live lane whose process started before its heartbeat holds the drain at waiting', () => {
  withDir((dir) => {
    writeRecord(dir);
    writeBeat(dir, 'worker-live.json', { status: 'working', pid: 4242, lastHeartbeat: new Date(NOW - 60000).toISOString() });
    const proc = procTable({ 4242: { startMs: NOW - 3600000 } });
    assert.deepStrictEqual(readLaneStatuses(dir, proc), ['working']);
    const f = fakes({ draft: false });
    assert.strictEqual(drainStep({ pipelineDir: dir, env: onEnv(), now: NOW, pauses: f.pauses, drafts: f.drafts, notify: f.notify, procReader: proc, laneIds: () => ['worker-live'] }), 'waiting');
  });
});

test('the stuck notice names the blocking lane and its status', () => {
  withDir((dir) => {
    writeRecord(dir, { since: new Date(NOW - 31 * 60 * 1000).toISOString() });
    writeBeat(dir, 'worker-stuck.json', { status: 'working', pid: 4242, lastHeartbeat: new Date(NOW - 60000).toISOString() });
    const proc = procTable({ 4242: { startMs: NOW - 3600000 } });
    const f = fakes({ draft: false });
    assert.strictEqual(drainStep({ pipelineDir: dir, env: onEnv(), now: NOW, pauses: f.pauses, drafts: f.drafts, notify: f.notify, procReader: proc }), 'stuck');
    assert.strictEqual(f.calls.notify.length, 1);
    assert.match(f.calls.notify[0].text, /worker-stuck: working/);
  });
});

// Lane names: laneId, then instanceId, then the file name (laneIdOf). Each step is pinned so a swapped type check is caught.
test('readLanes names a lane by its laneId, not by its file name', () => {
  withDir((dir) => {
    writeRecord(dir);
    writeBeat(dir, 'worker-file.json', { status: 'working', laneId: 'lane-alpha', pid: 4242, lastHeartbeat: new Date(NOW - 60000).toISOString() });
    const proc = procTable({ 4242: { startMs: NOW - 3600000 } });
    assert.deepStrictEqual(readLanes(dir, proc), [{ laneId: 'lane-alpha', status: 'working' }]);
  });
});

test('readLanes falls back to instanceId when there is no string laneId', () => {
  withDir((dir) => {
    writeRecord(dir);
    writeBeat(dir, 'worker-file.json', { status: 'busy', instanceId: 'inst-beta', pid: 4242, lastHeartbeat: new Date(NOW - 60000).toISOString() });
    writeBeat(dir, 'worker-numeric.json', { status: 'busy', laneId: 7, instanceId: 'inst-gamma', pid: 4242, lastHeartbeat: new Date(NOW - 60000).toISOString() });
    const proc = procTable({ 4242: { startMs: NOW - 3600000 } });
    const lanes = readLanes(dir, proc);
    assert.deepStrictEqual(lanes.find((l) => l.status === 'busy' && l.laneId === 'inst-beta'), { laneId: 'inst-beta', status: 'busy' });
    assert.deepStrictEqual(lanes.find((l) => l.laneId === 'inst-gamma'), { laneId: 'inst-gamma', status: 'busy' });
  });
});

test('readLanes falls back to the file name when laneId and instanceId are not strings', () => {
  withDir((dir) => {
    writeRecord(dir);
    writeBeat(dir, 'worker-plain.json', { status: 'working', laneId: 7, instanceId: 9, pid: 4242, lastHeartbeat: new Date(NOW - 60000).toISOString() });
    const proc = procTable({ 4242: { startMs: NOW - 3600000 } });
    assert.deepStrictEqual(readLanes(dir, proc), [{ laneId: 'worker-plain', status: 'working' }]);
  });
});

// --- finishDrain records restartAttemptedAt on the rollback marker through the REAL rollback module (carried): the wiring no test covered ---

test('every name node-code-drain imports from node-code-rollback is exported there', () => {
  const src = fs.readFileSync(path.join(__dirname, 'node-code-drain.js'), 'utf8');
  const m = /const \{([^}]+)\} = require\('\.\/node-code-rollback\.js'\);/.exec(src);
  assert.ok(m, 'the import line was not found');
  const rollback = require('./node-code-rollback.js');
  for (const name of m[1].split(',').map((x) => x.trim()).filter(Boolean)) assert.notEqual(rollback[name], undefined, `node-code-rollback does not export ${name}`);
});

test('finishDrain writes restartAttemptedAt on a real rollback marker before the first command runs, and still runs every step', () => {
  withDir((dir) => {
    writeRecord(dir);
    const marker = { previous: 'a'.repeat(40), target: NEW_SHA, deadline: '2026-11-16T12:10:00.000Z', restartDone: false, state: 'applying' };
    fs.writeFileSync(path.join(dir, 'instances', 'code-rollback.json'), JSON.stringify(marker));
    const f = finishFakes({ pause: { source: 'code-sync' } });
    const seen = [];
    const run = (cmd, args) => {
      seen.push(JSON.parse(fs.readFileSync(path.join(dir, 'instances', 'code-rollback.json'), 'utf8')).restartAttemptedAt || null);
      return f.run(cmd, args);
    };
    assert.strictEqual(finishDrain({ pipelineDir: dir, env: onEnv(), now: NOW, run, notify: f.notify, pauses: f.pauses }), 'restarted');
    assert.deepStrictEqual(f.calls.run, [['systemctl', '--user', 'restart', 'am-node-pull.service'], ['/repo/scripts/launch.sh']]);
    const after = JSON.parse(fs.readFileSync(path.join(dir, 'instances', 'code-rollback.json'), 'utf8'));
    assert.strictEqual(after.restartAttemptedAt, new Date(NOW).toISOString());
    assert.deepStrictEqual(seen, [new Date(NOW).toISOString(), new Date(NOW).toISOString()], 'the time is on the marker before each command');
    assert.strictEqual(after.target, NEW_SHA, 'the rest of the marker is untouched');
    assert.strictEqual(after.restartDone, false);
  });
});

test('finishDrain with no rollback marker still runs every step and returns restarted', () => {
  withDir((dir) => {
    writeRecord(dir);
    const f = finishFakes({ pause: { source: 'code-sync' } });
    assert.strictEqual(finishDrain({ pipelineDir: dir, env: onEnv(), now: NOW, run: f.run, notify: f.notify, pauses: f.pauses }), 'restarted');
    assert.strictEqual(f.calls.run.length, 2);
    assert.strictEqual(fs.existsSync(path.join(dir, 'instances', 'code-rollback.json')), false, 'no marker is created out of nothing');
  });
});

test('finishDrain survives an unreadable rollback marker (best effort) and still runs the steps', () => {
  withDir((dir) => {
    writeRecord(dir);
    fs.writeFileSync(path.join(dir, 'instances', 'code-rollback.json'), '{not json');
    const f = finishFakes({ pause: { source: 'code-sync' } });
    assert.strictEqual(finishDrain({ pipelineDir: dir, env: onEnv(), now: NOW, run: f.run, notify: f.notify, pauses: f.pauses }), 'restarted');
    assert.strictEqual(f.calls.run.length, 2);
  });
});

test('a rollback marker that cannot be written (best effort) never stops the restart', () => {
  withDir((dir) => {
    writeRecord(dir);
    const marker = { previous: 'a'.repeat(40), target: NEW_SHA, deadline: '2026-11-16T12:10:00.000Z', restartDone: false, state: 'applying' };
    fs.writeFileSync(path.join(dir, 'instances', 'code-rollback.json'), JSON.stringify(marker));
    fs.mkdirSync(path.join(dir, 'instances', 'code-rollback.json.tmp')); // the marker write goes through this name: a directory there makes it throw
    const f = finishFakes({ pause: { source: 'code-sync' } });
    assert.strictEqual(finishDrain({ pipelineDir: dir, env: onEnv(), now: NOW, run: f.run, notify: f.notify, pauses: f.pauses }), 'restarted');
    assert.strictEqual(f.calls.run.length, 2);
  });
});

// Lane-free rule for a held lane (laneDraftBusy): a missing drafting folder is empty, so the lane is free and its unit restarts.
// A folder that holds a task keeps the lane busy: it is not restarted and the drain waits.
function heldLaneDrain(dir, runs) {
  return drainStep({
    pipelineDir: dir,
    env: {},
    now: NOW,
    laneIds: () => [],
    lanes: () => [{ laneId: 'worker-alpha', status: 'idle' }],
    pauses: { readPause: () => null, setPause: () => null, clearPause: () => true },
    notify: () => ({ sent: true }),
    run: (cmd, args) => {
      runs.push([cmd, ...args]);
      return '';
    },
  });
}

test('a held lane with no drafting folder is free and its unit is restarted', () => {
  withDir((dir) => {
    writeRecord(dir, { units: false, pipeline: false, lanesLeft: ['worker-alpha'] });
    const runs = [];
    assert.strictEqual(heldLaneDrain(dir, runs), 'ready');
    assert.deepStrictEqual(runs, [['systemctl', '--user', 'restart', 'am-node-worker-alpha.service']]);
    assert.strictEqual(readRecordFile(dir).restartAttempted, true);
  });
});

test('a held lane whose drafting folder holds a task waits and is not restarted', () => {
  withDir((dir) => {
    writeRecord(dir, { units: false, pipeline: false, lanesLeft: ['worker-alpha'] });
    fs.mkdirSync(path.join(dir, 'queue', 'drafting', 'worker-alpha'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'queue', 'drafting', 'worker-alpha', 'task.md'), 'draft');
    const runs = [];
    assert.strictEqual(heldLaneDrain(dir, runs), 'waiting');
    assert.deepStrictEqual(runs, []);
    assert.deepStrictEqual(readRecordFile(dir).lanesLeft, ['worker-alpha']);
  });
});
