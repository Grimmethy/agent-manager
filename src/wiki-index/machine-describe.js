'use strict';

// One-line descriptions for the files of this machine outside its repos (FF-30).
// Uses describeFiles (describe.js): the local model through the GPU arbiter, a cloud or non-private address refused,
// a file asked again only when its sha changed. Rows the name-only gate (machine-secrets.js) does not allow are never read or sent.
// Nothing here starts a timer: the caller runs it once per machine walk, after the pages are written, so navigation never waits.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { mayDescribeContents } = require('./machine-secrets.js');
const { describeFiles } = require('./describe.js');

// A file is "changed" when its size or modified time changed; no content is read to decide that.
function shaOf(row) {
  return crypto.createHash('sha1').update(`${row.size}:${row.mtimeMs}`).digest('hex');
}

function loadStore(storePath) {
  try { return JSON.parse(fs.readFileSync(storePath, 'utf8')); } catch { return {}; }
}

function saveStore(storePath, lines) {
  const tmp = `${storePath}.${process.pid}.tmp`;
  fs.mkdirSync(path.dirname(storePath), { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify(lines));
  fs.renameSync(tmp, storePath);
}

// rows: walkMachine entries. options: { previous?, storePath?, call?, env?, now? }
// -> { lines, described, waiting, refused, reason }. Never throws: a failure leaves rows waiting until the next run.
async function describeMachine({ rows = [], options = {} } = {}) {
  const previous = options.previous || (options.storePath ? loadStore(options.storePath) : {});
  const allowed = rows
    .filter((r) => r && r.kind === 'file' && r.contentsMayBeDescribed !== false && mayDescribeContents(r.path).mayDescribe)
    .map((r) => ({ path: r.path, sha: shaOf(r) }));
  let lines = {};
  let refused = false;
  let reason = null;
  try {
    const res = await describeFiles(allowed, previous, {
      repoRoot: '', localOnly: true, call: options.call, env: options.env, now: options.now,
    });
    lines = res.lines;
    if (res.ok === false) { refused = true; reason = res.reason; }
  } catch (e) {
    reason = `describe failed: ${String((e && e.message) || e).slice(0, 200)}`;
    for (const f of allowed) lines[f.path] = (previous[f.path] && previous[f.path].sha === f.sha) ? previous[f.path] : { sha: f.sha, reason };
  }
  const described = allowed.filter((f) => lines[f.path] && lines[f.path].line).length;
  if (options.storePath) {
    try { saveStore(options.storePath, lines); } catch (e) { reason = reason || `store not written: ${e.message}`; }
  }
  return { lines, described, waiting: allowed.length - described, refused, reason };
}

module.exports = { describeMachine, shaOf };
