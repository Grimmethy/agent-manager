'use strict';

// Clean-shutdown announcement (FF-2/2e): run by wok's crash-recover unit as ExecStop (scripts/systemd/agent-manager-crash-recover.service), so it fires
// at the moment wok stops. One POST /event {id, event: 'shutting-down'} to the node registry (src/node-registry-server.js), with that node's own
// Bearer token, the same auth as every node route. Nodes then hold back SSH / Wake-on-LAN recovery (src/node-pull.js recoveryAllowed).
//
// Settings: AGENT_MANAGER_EVENT_URL (POST target; default: AGENT_MANAGER_CLAIM_URL with /claim swapped for /event, else
// http://127.0.0.1:<AGENT_MANAGER_NODES_PORT or 7471>/event), AGENT_MANAGER_NODE_ID, AGENT_MANAGER_NODE_TOKEN_FILE.
// Always exits 0: a failed announcement must never hold up the shutdown; it only means nodes treat the stop as a crash (the safe direction).
// No retry and no loop. The token is never printed.

const fs = require('fs');

const TIMEOUT_MS = 5000;

function eventUrl(env = process.env) {
  const explicit = String(env.AGENT_MANAGER_EVENT_URL || '').trim();
  if (explicit) return explicit;
  const claim = String(env.AGENT_MANAGER_CLAIM_URL || '').trim();
  if (claim && /\/claim$/.test(claim)) return claim.replace(/\/claim$/, '/event');
  const port = Number(env.AGENT_MANAGER_NODES_PORT) || 7471;
  return 'http://127.0.0.1:' + port + '/event';
}

async function announce({ env = process.env, fetchFn = (...a) => fetch(...a), readFile = (f) => fs.readFileSync(f, 'utf8'), err = (s) => process.stderr.write(s + '\n') } = {}) {
  const id = String(env.AGENT_MANAGER_NODE_ID || '').trim();
  if (!id) { err('shutting-down announce skipped: AGENT_MANAGER_NODE_ID is not set'); return { sent: false, reason: 'no-id' }; }
  let token = '';
  try { token = String(readFile(String(env.AGENT_MANAGER_NODE_TOKEN_FILE || '').trim())).trim(); } catch (e) { token = ''; }
  if (!token) { err('shutting-down announce skipped: cannot read node token file'); return { sent: false, reason: 'no-token' }; }
  try {
    const res = await fetchFn(eventUrl(env), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ id, event: 'shutting-down' }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res || !res.ok) { err(`shutting-down announce failed: ${res ? res.status : 'no response'}`); return { sent: false, reason: 'http' }; }
    return { sent: true };
  } catch (e) {
    err(`shutting-down announce failed: ${e && e.message ? e.message : e}`);
    return { sent: false, reason: 'error' };
  }
}

if (require.main === module) {
  announce().finally(() => { process.exitCode = 0; });
}

module.exports = { announce, eventUrl };
