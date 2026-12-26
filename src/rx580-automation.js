'use strict';

// RX 580 failover: when a Claude weekly plan limit is in force on a gateway, switch the worker-rx580 lane on. When the limit ends, switch it off again,
// but only if this automation switched it on. Run `node src/rx580-automation.js check` once per event: the systemd path unit
// scripts/systemd/rx580-on-limit.path fires on a change to a gateway plan-limit.json. There is no timer and no loop here.
//
// Limited = a gw<N>/plan-limit.json under the gateway state folder whose window is 'weekly' and whose resetsAt is in the future.
// A five-hour window, a past reset, or a missing, unreadable or malformed file = not limited. If several gateways are limited, the latest resetsAt counts.
//
// Settings:
//   RX580_GATEWAY_STATE_DIR   gateway state folder (default $HOME/.local/state/cloud-providers)
//   RX580_STATE_FILE          the automation's own record (default <gateway state folder>/rx580-on-limit.json)
//
// The lane switch goes only through src/worker-switch.js, the same marker the Workers tab and scripts/local-worker.sh use.
// The record is written only after a successful switch on, and removed only after a successful switch off. A failing switch throws: the CLI exits 1,
// the record is not changed, and the next run tries again.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { writeJsonAtomicSync } = require('./atomic-write.js');
const { isSwitchedOff, setDisabled } = require('./worker-switch.js');

const LANE_ID = 'worker-rx580';
const LIMIT_WINDOW = 'weekly';
const GW_DIR_RE = /^gw\d+$/;

function gatewayRoot(env) {
  return env.RX580_GATEWAY_STATE_DIR || path.join(env.HOME || os.homedir(), '.local', 'state', 'cloud-providers');
}

function stateFile(env) {
  return env.RX580_STATE_FILE || path.join(gatewayRoot(env), 'rx580-on-limit.json');
}

// The latest resetsAt (ms) among weekly limits still in force, as an ISO string, or null when none is in force.
function findWeeklyLimit(env, now) {
  let names;
  try {
    names = fs.readdirSync(gatewayRoot(env)).filter((n) => GW_DIR_RE.test(n)).sort();
  } catch (e) {
    return null;
  }
  let latest = null;
  for (const name of names) {
    let data;
    try {
      data = JSON.parse(fs.readFileSync(path.join(gatewayRoot(env), name, 'plan-limit.json'), 'utf8'));
    } catch (e) {
      continue; // missing, unreadable or malformed = not limited
    }
    if (!data || typeof data !== 'object' || data.window !== LIMIT_WINDOW || typeof data.resetsAt !== 'string') continue;
    const reset = Date.parse(data.resetsAt);
    if (!Number.isFinite(reset) || reset <= now) continue;
    if (latest === null || reset > latest) latest = reset;
  }
  return latest === null ? null : new Date(latest).toISOString();
}

// The automation's record, or null when there is none. A file that exists but cannot be read or parsed throws: the caller must not guess.
function readState(env) {
  const file = stateFile(env);
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw new Error(`cannot read ${file}: ${e.message}`);
  }
  let rec;
  try {
    rec = JSON.parse(text);
  } catch (e) {
    throw new Error(`malformed ${file}`);
  }
  if (!rec || typeof rec !== 'object' || rec.switchedOn !== true || typeof rec.resetsAt !== 'string') throw new Error(`malformed ${file}`);
  return rec;
}

function writeState(env, rec) {
  writeJsonAtomicSync(stateFile(env), rec);
}

function clearState(env) {
  try {
    fs.unlinkSync(stateFile(env));
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
}

// One pass. Returns { action, resetsAt }. Throws when a switch or the record cannot be written.
function check(env = process.env, now = Date.now()) {
  const limit = findWeeklyLimit(env, now);
  const record = readState(env);
  const laneOn = !isSwitchedOff(LANE_ID, env, now);

  if (limit) {
    if (record && record.resetsAt === limit) return { action: 'none', resetsAt: limit }; // this limit is already handled
    if (!laneOn) {
      setDisabled(LANE_ID, false, env); // throws on failure: nothing is recorded
      writeState(env, { switchedOn: true, resetsAt: limit, setAt: new Date(now).toISOString() });
      return { action: 'switched-on', resetsAt: limit };
    }
    if (record) writeState(env, { ...record, resetsAt: limit }); // the automation owns the on-state; follow the new reset time
    return { action: 'none', resetsAt: limit };
  }

  if (record) {
    setDisabled(LANE_ID, true, env); // throws on failure: the record stays, so the next run retries
    clearState(env);
    return { action: 'switched-off', resetsAt: null };
  }
  return { action: 'none', resetsAt: null };
}

module.exports = { check, findWeeklyLimit, readState, LANE_ID, LIMIT_WINDOW };

if (require.main === module) {
  const [cmd] = process.argv.slice(2);
  if (cmd !== 'check') {
    console.error('usage: node src/rx580-automation.js check');
    process.exit(2);
  }
  try {
    console.log(JSON.stringify(check()));
  } catch (e) {
    console.error(`rx580-automation: ${e.message}`);
    process.exit(1);
  }
}
