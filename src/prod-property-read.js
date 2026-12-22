'use strict';

// FF-2: the one gated read path for pipeline workers that need Property Forager production
// data (property by id, its county source fields, county comparison, mapping checks).
//
// Guarantees, all enforced here rather than by convention:
//   - taskId and caller are required; a missing value is refused before any read.
//   - every op takes an explicit limit, capped at the configured ceiling
//     AGENT_MANAGER_PROD_READ_MAX_ROWS (no default: an unset or invalid ceiling refuses every read).
//     One extra row is fetched so truncation is reported, not silently dropped.
//   - owner_name, mailing_address, phone and email are masked as '[masked]' unless the caller
//     passes unmask AND a non-empty reason. A reason that contains a masked value is refused.
//   - one NDJSON line is appended to <sharedInstancesDir>/prod-read-audit.log for every call.
//     If that append fails the call fails closed: no rows are returned and the CLI exits non-zero.
//
// The data source is injected: source.fetch(op, { id, limit }) returns an array of row objects,
// synchronously. The default source is not wired to any connection yet (no read-only role or
// connection key is configured in this repo), so the default source refuses with an error.
//
// Only reads are exposed. The module has no write path and no scheduler of any kind.
//
// CLI: node src/prod-property-read.js <op> --task <id> --caller <name> --id <propertyId> --limit N
//        [--unmask --reason <text>]

const fs = require('fs');
const path = require('path');
const { sharedInstancesDir } = require('./instances-dir.js');

const OPS = ['property-by-id', 'county-source', 'county-compare', 'mapping-check'];
const MASKED_FIELDS = ['owner_name', 'mailing_address', 'phone', 'email'];
const MASK = '[masked]';
const AUDIT_FILENAME = 'prod-read-audit.log';

function parseCeiling(env) {
  const raw = String(env.AGENT_MANAGER_PROD_READ_MAX_ROWS || '').trim();
  if (!/^[0-9]+$/.test(raw)) return null;
  const n = Number(raw);
  return n > 0 ? n : null;
}

function defaultSource() {
  throw new Error('no read-only production connection is configured for this checkout');
}

function appendAudit(logDir, entry) {
  const file = path.join(logDir, AUDIT_FILENAME);
  fs.mkdirSync(logDir, { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`);
}

function maskRow(row) {
  const out = { ...row };
  for (const f of MASKED_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(out, f)) out[f] = MASK;
  }
  return out;
}

function queryProperty(opts = {}) {
  const { taskId, caller, op, id, limit, unmask, reason } = opts;
  const env = opts.env || process.env;
  const logDir = opts.logDir || sharedInstancesDir(env.AGENT_MANAGER_PIPELINE_DIR || env.AGENT_MANAGER_REPO_ROOT || '.');
  const base = {
    taskId: taskId || null,
    caller: caller || null,
    op: op || null,
    unmask: !!unmask,
    reason: reason || null,
  };

  // Every exit path goes through here: write the audit line, and if that fails, report the
  // failure instead of the outcome so no data can slip out unlogged.
  function finish(outcome, extra, msg) {
    try {
      appendAudit(logDir, { ...base, rowCount: 0, truncated: false, outcome, ...(extra || {}) });
    } catch (e) {
      return { ok: false, outcome: 'error', error: `audit log write failed, no data returned: ${e.message}` };
    }
    return { ok: false, outcome, error: msg };
  }

  if (!taskId || !caller) return finish('refused', {}, 'taskId and caller are required');
  if (!OPS.includes(op)) return finish('refused', {}, `op must be one of: ${OPS.join(', ')}`);
  if (!id) return finish('refused', {}, 'id is required');
  const ceiling = parseCeiling(env);
  if (ceiling === null) return finish('refused', {}, 'AGENT_MANAGER_PROD_READ_MAX_ROWS must be a positive integer');
  if (!Number.isInteger(limit) || limit < 1 || limit > ceiling) {
    return finish('refused', {}, `limit must be an integer from 1 to ${ceiling}`);
  }
  if (unmask && !(typeof reason === 'string' && reason.trim())) {
    return finish('refused', {}, 'unmask requires a non-empty reason');
  }

  let raw;
  try {
    raw = (opts.source || defaultSource()).fetch(op, { id, limit: limit + 1 });
  } catch (e) {
    return finish('error', {}, e.message);
  }
  const all = Array.isArray(raw) ? raw : [];
  const truncated = all.length > limit;
  const rows = all.slice(0, limit);

  if (unmask) {
    for (const row of rows) {
      for (const f of MASKED_FIELDS) {
        const v = row[f];
        if (v != null && String(v).length > 0 && reason.includes(String(v))) {
          return finish('refused', { truncated }, 'reason must not contain a masked field value');
        }
      }
    }
  }

  const shaped = unmask ? rows : rows.map(maskRow);
  try {
    appendAudit(logDir, { ...base, rowCount: shaped.length, truncated, outcome: 'ok' });
  } catch (e) {
    return { ok: false, outcome: 'error', error: `audit log write failed, no data returned: ${e.message}` };
  }
  return { ok: true, outcome: 'ok', rowCount: shaped.length, truncated, rows: shaped };
}

function parseArgv(argv) {
  const args = { op: argv[0] };
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--unmask') args.unmask = true;
    else if (a === '--task') args.taskId = argv[++i];
    else if (a === '--caller') args.caller = argv[++i];
    else if (a === '--id') args.id = argv[++i];
    else if (a === '--reason') args.reason = argv[++i];
    else if (a === '--limit') args.limit = Number(argv[++i]);
    else return { error: `unknown argument: ${a}` };
  }
  return { args };
}

function main(argv) {
  const parsed = parseArgv(argv);
  if (parsed.error) {
    process.stderr.write(`${parsed.error}\n`);
    return 2;
  }
  const result = queryProperty({ ...parsed.args, taskId: parsed.args.taskId, caller: parsed.args.caller });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  return result.ok ? 0 : 1;
}

module.exports = { OPS, MASKED_FIELDS, MASK, queryProperty, maskRow, parseCeiling };

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}
