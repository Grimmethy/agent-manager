'use strict';

// Operator/agent CLI for profession state: list, switch <p> <on|off>, count <p> <n>.
// Every change goes through the setters in profession-state.js. The CLI prints JSON and
// returns; it has no timers and no polling.
const path = require('path');
const { worker_lane_defs } = require('./lanes.js');
const { setProfessionSwitch, setProfessionCount, laneStillOn, readProfessionState } = require('./profession-state.js');
const { sharedInstancesDir } = require('./instances-dir.js');

// One entry per profession, taken from the lanes in definition order (the first lane that
// declares a profession names it). A lane without a profession field gets no row.
function laneByProfession() {
  const byProfession = new Map();
  for (const lane of worker_lane_defs()) {
    if (lane.profession && !byProfession.has(lane.profession)) byProfession.set(lane.profession, lane);
  }
  return byProfession;
}

// Same heartbeat location capability-routing.js reads: <instancesDir>/<laneId>.json.
function heartbeatPathFor(laneId) {
  const dir = String(process.env.AGENT_MANAGER_INSTANCES_DIR || '').trim()
    || sharedInstancesDir(process.env.AGENT_MANAGER_PIPELINE_DIR || process.cwd());
  return path.join(dir, `${laneId}.json`);
}

function out(obj, exitCode = 0) {
  return { output: JSON.stringify(obj), exitCode };
}

function setterOutput(r) {
  const body = { ok: r.ok };
  if (r.reason) body.reason = r.reason;
  body.lastGoodCount = r.lastGoodCount;
  return out(body, 0);
}

// run(argv) -> { output, exitCode }. Reads AGENT_MANAGER_PROFESSION_STATE_PATH from the environment.
function run(argv) {
  if (!process.env.AGENT_MANAGER_PROFESSION_STATE_PATH) {
    return out({ ok: false, reason: 'AGENT_MANAGER_PROFESSION_STATE_PATH is not set' }, 1);
  }
  const [cmd, name, value] = argv;
  const lanes = laneByProfession();

  if (cmd === 'list') {
    let records;
    try {
      records = readProfessionState();
    } catch (e) {
      return out({ ok: false, reason: `could not read profession state: ${e.message}` }, 1);
    }
    const rows = [];
    for (const [profession, lane] of lanes) {
      const rec = records[profession] || {};
      const on = typeof rec.on === 'boolean' ? rec.on : true;
      const entry = {
        on,
        count: Number.isInteger(rec.count) ? rec.count : 0,
        lastGoodCount: Number.isInteger(rec.lastGoodCount) ? rec.lastGoodCount : 0,
        updatedAt: typeof rec.updatedAt === 'number' ? rec.updatedAt : null,
      };
      const row = {
        profession,
        on: entry.on,
        count: entry.count,
        lastGoodCount: entry.lastGoodCount,
        updatedAt: entry.updatedAt,
        laneStillOn: laneStillOn(entry, heartbeatPathFor(lane.id)),
      };
      if (rec.lastRefusal && typeof rec.lastRefusal.reason === 'string') row.reason = rec.lastRefusal.reason;
      rows.push(row);
    }
    return out(rows, 0);
  }

  if (cmd === 'switch' || cmd === 'count') {
    if (!name || !lanes.has(name)) {
      return out({ ok: false, reason: `unknown profession: ${name === undefined ? '(none)' : name}` }, 1);
    }
    if (cmd === 'switch') {
      // on/off map to booleans; anything else reaches the setter, which refuses and records lastRefusal.
      const on = value === 'on' ? true : value === 'off' ? false : value;
      return setterOutput(setProfessionSwitch(name, on));
    }
    // whole numbers become integers; anything else reaches the setter, which refuses.
    const n = value === undefined ? undefined : (/^-?\d+$/.test(value) ? Number(value) : value);
    return setterOutput(setProfessionCount(name, n));
  }

  return out({ ok: false, reason: 'usage: profession-cli.js list | switch <profession> <on|off> | count <profession> <n>' }, 1);
}

module.exports = { run, heartbeatPathFor };

if (require.main === module) {
  const { output, exitCode } = run(process.argv.slice(2));
  console.log(output);
  process.exitCode = exitCode;
}
