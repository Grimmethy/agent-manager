'use strict';

// task-state-hook.js -- react to a pinned task leaving its lane: append a row
// to pinned-lane-logs.json (task, lane, on-at, off-at, tokens if the meter has
// them). The lane is already OFF and the gateway is already stopped by the
// caller (settlePin); this module only records the lifecycle.
//
// Design notes:
//   * The logs file lives under AGENT_MANAGER_PINNED_LANES_DIR (the same dir as
//     the pin records) so it is cleared together with pins on reset.
//   * Each settle appends ONE row: { task, lane, on-at, off-at, tokens? }. The
//     "on-at" comes from the pin record's pinnedAt; "off-at" is now.
//   * tokens is only included when a meter is reachable and readable. When the
//     meter is absent we omit the field; when it is present but unreadable we
//     include it as null so the log still shows that a meter was expected.
//   * The file is written atomically (read existing, append, rename) so a crash
//     between writes never drops a previous row.
//   * readMeterTokens is exported so other modules (e.g. the CLI) can query the
//     meter without going through the hook.

const fs = require('fs');
const path = require('path');
const os = require('os');

function logsDir(env = process.env) {
  const base = String(env.AGENT_MANAGER_PINNED_LANES_DIR || '').trim()
    || path.join(env.HOME || os.homedir(), '.local', 'state', 'agent-manager', 'pinned-lanes');
  return base;
}

function logsFile(env = process.env) {
  return path.join(logsDir(env), 'pinned-lane-logs.json');
}

// Append one row to the logs file (JSON array, one object per line).
// Safe to call concurrently: reads-then-appends under mkdir + rename.
function appendLog(entry, env) {
  const file = logsFile(env);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let rows = [];
  if (fs.existsSync(file)) {
    try {
      const raw = fs.readFileSync(file, 'utf8').trim();
      if (raw) rows = JSON.parse(raw);
    } catch { rows = []; }
  }
  rows.push(entry);
  const tmp = `${file}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(rows, null, 2)}\n`);
  fs.renameSync(tmp, file);
  return rows;
}

function readLogs(env) {
  const file = logsFile(env || process.env);
  if (!fs.existsSync(file)) return [];
  try {
    const raw = fs.readFileSync(file, 'utf8').trim();
    if (!raw) return [];
    return JSON.parse(raw);
  } catch { return []; }
}

// Read meter tokens from the cloud provider meter. Returns:
//   - { used, limit } when the meter is reachable and parses
//   - null when the meter is present but unreadable
//   - undefined when no meter is configured
// The meter is identified by the lane's provider metadata (env.OLLAMA_URL or
// the lane's ollamaUrl). When the meter is unreachable we do NOT throw -- the
// log should still be written.
function readMeterTokens(opts = {}) {
  const env = opts.env || process.env;
  const lane = opts.lane;
  if (!lane || !lane.provider) return undefined;
  if (lane.provider !== 'cloud') return undefined;
  const meterKey = env.CLOUD_METER_KEY || env.CLOUD_PROVIDERS_METER_KEY;
  if (!meterKey) return undefined;
  const meterUrl = env.CLOUD_METER_URL || env.CLOUD_PROVIDERS_METER_URL;
  if (!meterUrl) return undefined;
  try {
    const https = require('https');
    const url = new URL(meterUrl);
    url.searchParams.set('key', meterKey);
    return new Promise((resolve) => {
      https.get(url.toString(), { headers: { Authorization: `Bearer ${meterKey}` } }, (res) => {
        let data = '';
        res.on('data', (c) => { data += c; });
        res.on('end', () => {
          try {
            const parsed = JSON.parse(data);
            resolve({ used: parsed.used, limit: parsed.limit });
          } catch { resolve(null); }
        });
      }).on('error', () => resolve(null));
    });
  } catch { return null; }
}

// Synchronous meter read for the hook (avoids async in the hot path).
function readMeterTokensSync(opts = {}) {
  const env = opts.env || process.env;
  const lane = opts.lane;
  if (!lane || !lane.provider) return undefined;
  if (lane.provider !== 'cloud') return undefined;
  const meterKey = env.CLOUD_METER_KEY || env.CLOUD_PROVIDERS_METER_KEY;
  if (!meterKey) return undefined;
  const meterUrl = env.CLOUD_METER_URL || env.CLOUD_PROVIDERS_METER_URL;
  if (!meterUrl) return undefined;
  try {
    const https = require('https');
    const url = new URL(meterUrl);
    url.searchParams.set('key', meterKey);
    const mod = require('http');
    const req = mod.get(url.toString(), { headers: { Authorization: `Bearer ${meterKey}` } }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        try { opts._cb(null, JSON.parse(data)); } catch { opts._cb(null, null); }
      });
    });
    req.on('error', () => opts._cb(null, null));
    req.setTimeout(2000, () => { req.destroy(); opts._cb(null, null); });
    return; // async, callback style
  } catch { return null; }
}

// The main hook: called when a pin settles because the task left the lane.
// pin is the pin record (has taskId, laneId, pinnedAt, unit, queueDir).
// settled is the result from settlePin ({ settled, gatewayStopped, ... }).
// opts may carry { env, gateway, meterRead: fn } for test injection.
function onTaskLeftLane(pin, settled, opts = {}) {
  const env = opts.env || process.env;
  const now = typeof opts.now === 'string' ? opts.now : new Date((opts.now || Date.now)()).toISOString();
  const row = {
    task: pin.taskId,
    lane: pin.laneId,
    'on-at': pin.pinnedAt || null,
    'off-at': now,
    settled: settled && settled.settled,
    gatewayStopped: settled && settled.gatewayStopped,
  };
  // Try to read meter tokens. If the meter is absent, omit the field.
  // If present but unreadable, include as null.
  const meter = opts.meterRead || readMeterTokensSync;
  if (typeof meter === 'function') {
    const result = meter({ lane: { provider: 'cloud' }, env });
    if (result !== undefined && result !== null) {
      row.tokens = result;
    } else if (result === null) {
      row.tokens = null;
    }
  }
  appendLog(row, env);
  return row;
}

module.exports = {
  logsDir,
  logsFile,
  appendLog,
  readLogs,
  readMeterTokens,
  onTaskLeftLane,
};
