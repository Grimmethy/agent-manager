'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const { check, LANE_ID } = require('../src/rx580-automation.js');
const { setDisabled, isSwitchedOff } = require('../src/worker-switch.js');

const SCRIPT = path.join(__dirname, '..', 'src', 'rx580-automation.js');
const NOW = Date.parse('2026-12-24T12:00:00Z');
const WEEK_RESET = new Date(NOW + 3 * 24 * 3600 * 1000).toISOString();
const PAST_RESET = new Date(NOW - 3600 * 1000).toISOString();

// A temp gateway folder, a temp marker folder and the env that points the code at them. Never the live lane.
function withSandbox(fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rx580-test-'));
  const gw = path.join(root, 'cloud-providers');
  const sw = path.join(root, 'disabled-workers');
  fs.mkdirSync(gw, { recursive: true });
  fs.mkdirSync(sw, { recursive: true });
  const env = { HOME: root, RX580_GATEWAY_STATE_DIR: gw, AGENT_MANAGER_DISABLED_WORKERS_DIR: sw };
  try {
    return fn({ root, gw, sw, env });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function limitFile(sb, gwName, data) {
  const dir = path.join(sb.gw, gwName);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'plan-limit.json'), typeof data === 'string' ? data : JSON.stringify(data));
}

function laneOn(sb) {
  return !isSwitchedOff(LANE_ID, sb.env, NOW);
}

function stateExists(sb) {
  return fs.existsSync(path.join(sb.gw, 'rx580-on-limit.json'));
}

// Makes the marker path a directory: the lane then reads as off, and removing it fails, so the switch on fails.
function blockSwitch(sb) {
  const marker = path.join(sb.sw, LANE_ID);
  fs.rmSync(marker, { force: true });
  fs.mkdirSync(marker);
}

function unblockSwitch(sb) {
  fs.rmSync(path.join(sb.sw, LANE_ID), { recursive: true, force: true });
  setDisabled(LANE_ID, true, sb.env);
}

describe('rx580 automation', () => {
  it('a weekly limit with a future reset switches worker-rx580 on once', () => withSandbox((sb) => {
    setDisabled(LANE_ID, true, sb.env);
    limitFile(sb, 'gw1', { window: 'weekly', resetsAt: WEEK_RESET });
    assert.equal(check(sb.env, NOW).action, 'switched-on');
    assert.equal(laneOn(sb), true);
    assert.equal(stateExists(sb), true);
    assert.equal(check(sb.env, NOW + 60e3).action, 'none', 'second run changes nothing');
    assert.equal(laneOn(sb), true);
  }));

  it('a five-hour, past, missing, unreadable or malformed limit does not switch the lane on', () => {
    const cases = {
      'five-hour window': (sb) => limitFile(sb, 'gw1', { window: 'five-hour', resetsAt: WEEK_RESET }),
      'past reset': (sb) => limitFile(sb, 'gw1', { window: 'weekly', resetsAt: PAST_RESET }),
      'missing file': () => {},
      'unreadable file': (sb) => fs.mkdirSync(path.join(sb.gw, 'gw1', 'plan-limit.json'), { recursive: true }),
      'malformed file': (sb) => limitFile(sb, 'gw1', 'not json'),
    };
    for (const [name, setup] of Object.entries(cases)) {
      withSandbox((sb) => {
        setDisabled(LANE_ID, true, sb.env);
        setup(sb);
        assert.equal(check(sb.env, NOW).action, 'none', name);
        assert.equal(laneOn(sb), false, `${name} must not switch on`);
        assert.equal(stateExists(sb), false, name);
      });
    }
  });

  it('when the limit ends the lane goes off only if the automation switched it on', () => {
    withSandbox((sb) => {
      setDisabled(LANE_ID, true, sb.env);
      limitFile(sb, 'gw1', { window: 'weekly', resetsAt: WEEK_RESET });
      check(sb.env, NOW);
      assert.equal(laneOn(sb), true);
      limitFile(sb, 'gw1', { window: 'weekly', resetsAt: PAST_RESET });
      assert.equal(check(sb.env, NOW).action, 'switched-off');
      assert.equal(laneOn(sb), false);
      assert.equal(stateExists(sb), false);
    });
    withSandbox((sb) => {
      // A person switched the lane on by hand: it is left on when the limit ends.
      limitFile(sb, 'gw1', { window: 'weekly', resetsAt: WEEK_RESET });
      assert.equal(check(sb.env, NOW).action, 'none');
      assert.equal(laneOn(sb), true);
      limitFile(sb, 'gw1', { window: 'weekly', resetsAt: PAST_RESET });
      assert.equal(check(sb.env, NOW).action, 'none');
      assert.equal(laneOn(sb), true, 'a lane a person switched on is left alone');
    });
  });

  it('a lane switched off by hand during the limit stays off', () => withSandbox((sb) => {
    setDisabled(LANE_ID, true, sb.env);
    limitFile(sb, 'gw1', { window: 'weekly', resetsAt: WEEK_RESET });
    check(sb.env, NOW);
    assert.equal(laneOn(sb), true);
    setDisabled(LANE_ID, true, sb.env); // the owner switches it off by hand
    assert.equal(check(sb.env, NOW + 60e3).action, 'none');
    assert.equal(laneOn(sb), false, 'still limited: not switched on again');
    assert.equal(stateExists(sb), true);
  }));

  it('a failing switch throws, records nothing, and the next run tries again', () => withSandbox((sb) => {
    setDisabled(LANE_ID, true, sb.env);
    limitFile(sb, 'gw1', { window: 'weekly', resetsAt: WEEK_RESET });
    blockSwitch(sb);
    assert.throws(() => check(sb.env, NOW));
    assert.equal(stateExists(sb), false, 'nothing recorded after a failed switch');
    unblockSwitch(sb);
    assert.equal(check(sb.env, NOW).action, 'switched-on');
    assert.equal(laneOn(sb), true);
    assert.equal(stateExists(sb), true);
  }));

  it('the command exits 1 on a failed switch and 0 on the retry', () => withSandbox((sb) => {
    setDisabled(LANE_ID, true, sb.env);
    limitFile(sb, 'gw1', { window: 'weekly', resetsAt: WEEK_RESET });
    const cliEnv = { ...process.env, ...sb.env };
    blockSwitch(sb);
    const failed = spawnSync(process.execPath, [SCRIPT, 'check'], { env: cliEnv, encoding: 'utf8' });
    assert.equal(failed.status, 1);
    assert.ok(failed.stderr.includes('rx580-automation'), failed.stderr);
    unblockSwitch(sb);
    const ok = spawnSync(process.execPath, [SCRIPT, 'check'], { env: cliEnv, encoding: 'utf8' });
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(JSON.parse(ok.stdout).action, 'switched-on');
  }));

  it('an unreadable record throws and changes nothing', () => withSandbox((sb) => {
    setDisabled(LANE_ID, true, sb.env);
    limitFile(sb, 'gw1', { window: 'weekly', resetsAt: WEEK_RESET });
    fs.writeFileSync(path.join(sb.gw, 'rx580-on-limit.json'), 'not json');
    assert.throws(() => check(sb.env, NOW), /malformed/);
    assert.equal(laneOn(sb), false);
  }));

  it('a gateway state folder that does not exist is not a limit: the lane stays off and nothing is written', () => withSandbox((sb) => {
    setDisabled(LANE_ID, true, sb.env);
    const env = { ...sb.env, RX580_GATEWAY_STATE_DIR: path.join(sb.root, 'no-such-gateway-folder') };
    assert.equal(check(env, NOW).action, 'none');
    assert.equal(isSwitchedOff(LANE_ID, env, NOW), true, 'lane stays off');
    assert.equal(fs.existsSync(path.join(env.RX580_GATEWAY_STATE_DIR, 'rx580-on-limit.json')), false, 'no state file written');
  }));

  it('the systemd units watch gw1 to gw14 and retry the check on failure', () => {
    const dir = path.join(__dirname, '..', 'scripts', 'systemd');
    const pathUnit = fs.readFileSync(path.join(dir, 'rx580-on-limit.path'), 'utf8');
    for (let n = 1; n <= 14; n++) {
      assert.ok(pathUnit.includes(`PathChanged=%h/.local/state/cloud-providers/gw${n}/plan-limit.json`), `gw${n}`);
    }
    assert.ok(pathUnit.includes('Unit=rx580-on-limit.service'));
    const service = fs.readFileSync(path.join(dir, 'rx580-on-limit.service'), 'utf8');
    assert.ok(service.includes('ExecStart=/usr/bin/env node src/rx580-automation.js check'));
    assert.ok(service.includes('Restart=on-failure'));
    assert.ok(service.includes('Type=oneshot'));
  });

  it('the automation no longer writes lanes.json or keeps in-memory state', () => {
    const src = fs.readFileSync(SCRIPT, 'utf8');
    assert.equal(src.includes('lanes.json'), false);
    assert.equal(src.includes('AGENT_MANAGER_LANES_PATH'), false);
  });
});
