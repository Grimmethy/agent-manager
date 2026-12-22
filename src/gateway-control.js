'use strict';

// gateway-control.js -- start and stop the cloud-providers gateway that serves ONE cloud lane.
//
// A cloud lane (lanes.js provider 'cloud') talks to a cloud-providers gateway: a systemd USER unit (cloud-providers-gw<N>.service, or am-cloud-gateway<N>.service on a node) listening on the port in
// the lane's OLLAMA_URL. The pin feature (src/pinned-lane.js) switches a lane's gateway on for one task and off again. This module only knows how to find
// the unit for a lane and how to start / stop / ask it; it never touches the lane's own switch (src/worker-switch.js).
//
// The unit is found by PORT: the lane's OLLAMA_URL port must equal the CLOUD_PROVIDERS_PORT written in a unit file in the systemd user directory
// (default ~/.config/systemd/user, override AGENT_MANAGER_SYSTEMD_USER_DIR). A lane with no matching unit has no gateway to control: the caller is told
// (gatewayUnitFor returns null) and refuses to pin, instead of starting something else.
//
// Commands run through `systemctl --user <verb> <unit>` with execFileSync (no shell). `run` is injectable so a test can use a real fake `systemctl` on PATH.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

// The two names a gateway unit has in this suite: cloud-providers-gw<N>.service (wok) and am-cloud-gateway<N>.service (a node such as grimm, where the number is
// left off for the first lane). Anything else in the unit dir is not a gateway and is ignored, whatever it contains.
const UNIT_RE = /^(?:cloud-providers-gw[0-9]+|am-cloud-gateway[0-9]*)\.service$/;

function unitDir(env = process.env) {
  const o = String(env.AGENT_MANAGER_SYSTEMD_USER_DIR || '').trim();
  return o || path.join(env.HOME || os.homedir(), '.config', 'systemd', 'user');
}

function portOfUrl(url) {
  try { const p = new URL(String(url)).port; return p ? Number(p) : null; } catch { return null; }
}

// The unit that serves this lane, by port, or null.
function gatewayUnitFor(lane, env = process.env) {
  // Check the lane-to-gateway mapping first (e.g. for lanes without a URL yet, or when port discovery fails).
  const { LANE_GATEWAY_MAP } = require('./lane-gateway-map.js');
  const laneId = typeof lane === 'string' ? lane : (lane && lane.id);
  if (laneId && LANE_GATEWAY_MAP[laneId]) return LANE_GATEWAY_MAP[laneId];
  const url = lane && (lane.ollamaUrl || (lane.env && lane.env.OLLAMA_URL));
  const port = portOfUrl(url);
  if (!port) return null;
  let names;
  try { names = fs.readdirSync(unitDir(env)).filter((n) => UNIT_RE.test(n)).sort(); } catch { return null; }
  for (const name of names) {
    let text;
    try { text = fs.readFileSync(path.join(unitDir(env), name), 'utf8'); } catch { continue; }
    const m = text.match(/^\s*Environment=CLOUD_PROVIDERS_PORT=(\d+)\s*$/m);
    if (m && Number(m[1]) === port) return name;
  }
  return null;
}

function systemctl(args, env = process.env) {
  return execFileSync('systemctl', ['--user', ...args], { env: { ...process.env, ...env }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

// Is the unit active? `systemctl is-active` exits non-zero for anything else, which is "not active".
function isGatewayActive(unit, { run = systemctl, env = process.env } = {}) {
  try { return String(run(['is-active', unit], env)).trim() === 'active'; } catch { return false; }
}

// Start / stop: returns { ok, active, error? }. Never throws; the caller decides what a failure means. `active` is what `is-active` says AFTERWARDS.
function startGateway(unit, { run = systemctl, env = process.env } = {}) {
  try { run(['start', unit], env); } catch (e) { return { ok: false, active: isGatewayActive(unit, { run, env }), error: String((e && e.stderr) || (e && e.message) || e).trim() }; }
  const active = isGatewayActive(unit, { run, env });
  return active ? { ok: true, active } : { ok: false, active, error: `${unit} did not become active` };
}

function stopGateway(unit, { run = systemctl, env = process.env } = {}) {
  try { run(['stop', unit], env); } catch (e) { return { ok: false, active: isGatewayActive(unit, { run, env }), error: String((e && e.stderr) || (e && e.message) || e).trim() }; }
  const active = isGatewayActive(unit, { run, env });
  return active ? { ok: false, active, error: `${unit} is still active after stop` } : { ok: true, active };
}

module.exports = { unitDir, gatewayUnitFor, isGatewayActive, startGateway, stopGateway };
