'use strict';

// record-claim.js -- an atomic per-record claim, so two reviewers can never take the same record at once.
//
// It reuses the existing review-claims convention of scripts/review-runner.sh claim_review_item, so it is not a second mechanism:
//   * a claim is the directory <instancesDir>/review-claims/<name>.d
//   * the directory holds an `owner` file "<pid> <instance id>\n", byte-compatible with the shell's printf '%s %s\n' "$$" "$INSTANCE_ID"
//   * src/review-unclaimed.js reads both kinds the same way
// This module adds a `started` file (ISO-8601 time) beside `owner`. It does not change the `owner` format.
//
// Acquire (exclusive create). The claim is built in a staging directory .<name>.d.stage-<pid>-<rand> holding `owner` and `started`, then
// renamed onto <name>.d. rename() onto an existing non-empty directory fails with EEXIST or ENOTEMPTY, so exactly one caller wins. A claim
// never appears without its owner file. Losers get { status: 'already-claimed' }.
// Caveat (narrowed, not closed): on Linux, rename() onto an EMPTY directory succeeds. tryInstall now checks for an existing empty <name>.d
// before the rename and treats it as taken. A check-then-rename race remains if another process creates the empty directory between the check and the rename.
// The remaining source is the shell's mkdir-before-owner ordering in claim_review_item (scripts/review-runner.sh), which needs a separate fix.
//
// Takeover of a dead owner is checked ONLY when someone calls claimRecord. There is no timer, no timeout and no age rule.
//   1. Read the owner. If its pid is alive, or the owner is missing or unparseable, the claim is treated as live.
//   2. Exclusively create <name>.d/.takeover. If it already exists, another caller is taking the claim over: already-claimed.
//   3. Re-read the owner. If it changed, or its pid is now alive, drop the marker: already-claimed.
//   4. Rename <name>.d to a tombstone. ENOENT means something else acted on the record: already-claimed, with no retry.
//   5. Remove the tombstone and run the acquire once. Its EEXIST/ENOTEMPTY means already-claimed. There is no loop.
// The marker lives inside the claim, so it goes away with the tombstone. A caller killed between steps 2 and 4 leaves the dead claim
// marked. That claim then needs a manual `rm -rf`, which is deliberate: removing a marker after a delay would be an age rule.
// The shell still takes over claims 3 h old (scripts/review-runner.sh claim_review_item), and it can take over a JS claim after 3 h
// until the last step of this chain removes that path.
//
// Nothing uses this module yet (step 2 of 5).

const nodeFs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { sharedInstancesDir } = require('./instances-dir.js');

// The same semantics as src/review-unclaimed.js pidAlive, which is not exported. EPERM means alive but owned by another user.
function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return !!e && e.code === 'EPERM';
  }
}

// Parse "<pid> <instance id>". Returns { pid, instanceId }, or null when the first token is not a positive integer.
function parseOwner(text) {
  const s = String(text == null ? '' : text).trim();
  if (!s) return null;
  const m = /^(\S+)(?:\s+([\s\S]*))?$/.exec(s);
  if (!m || !/^\d+$/.test(m[1])) return null;
  const pid = parseInt(m[1], 10);
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  return { pid, instanceId: (m[2] || '').trim() };
}

function validateName(name) {
  if (typeof name !== 'string' || name === '' || name.includes('/') || name.includes('\\') || name.includes('\0') || name.startsWith('.')) {
    throw new TypeError(`record-claim: invalid record name ${JSON.stringify(name)} (one path segment, not starting with ".")`);
  }
}

function claimsDirFor(opts = {}) {
  if (opts.claimsDir) return opts.claimsDir;
  const pipelineDir = opts.pipelineDir || process.env.AGENT_MANAGER_PIPELINE_DIR || process.cwd();
  return path.join(sharedInstancesDir(pipelineDir), 'review-claims');
}

function claimDirFor(name, opts = {}) {
  validateName(name);
  return path.join(claimsDirFor(opts), `${name}.d`);
}

function context(name, opts = {}) {
  validateName(name);
  const claimsDir = claimsDirFor(opts);
  const pid = opts.pid === undefined ? process.pid : opts.pid;
  const instanceId = opts.instanceId === undefined ? (String(process.env.INSTANCE_ID || '').trim() || 'node') : String(opts.instanceId);
  return {
    name,
    claimsDir,
    final: path.join(claimsDir, `${name}.d`),
    pid,
    instanceId,
    fs: opts.fs || nodeFs,
    pidAlive: opts.pidAlive || pidAlive,
    now: opts.now || (() => new Date()),
  };
}

function scratchPath(ctx, kind) {
  return path.join(ctx.claimsDir, `.${ctx.name}.d.${kind}-${ctx.pid}-${crypto.randomBytes(6).toString('hex')}`);
}

function removeQuietly(ctx, p) {
  // Cleanup after the real error is already being reported. A failed cleanup must not hide that error.
  try { ctx.fs.rmSync(p, { recursive: true, force: true }); } catch (_) { /* the original error is rethrown by the caller */ }
}

const isCode = (e, ...codes) => !!e && codes.includes(e.code);

// True when ctx.final exists as an empty directory. rename() onto an empty directory succeeds on Linux, so this is checked before the rename.
function isEmptyDir(ctx) {
  let st;
  try {
    st = ctx.fs.lstatSync(ctx.final);
  } catch (e) {
    if (isCode(e, 'ENOENT')) return false;
    throw e;
  }
  if (!st.isDirectory()) return false;
  return ctx.fs.readdirSync(ctx.final).length === 0;
}

// One exclusive install attempt. True when this caller now owns the claim, false when the claim already exists. Any other error throws.
function tryInstall(ctx) {
  const { fs } = ctx;
  const stage = scratchPath(ctx, 'stage');
  try {
    fs.mkdirSync(stage);
  } catch (e) {
    if (!isCode(e, 'ENOENT')) throw e;
    fs.mkdirSync(ctx.claimsDir, { recursive: true }); // one bounded retry, after creating the claims dir
    fs.mkdirSync(stage);
  }
  try {
    fs.writeFileSync(path.join(stage, 'owner'), `${ctx.pid} ${ctx.instanceId}\n`);
    fs.writeFileSync(path.join(stage, 'started'), `${ctx.now().toISOString()}\n`);
  } catch (e) {
    removeQuietly(ctx, stage);
    throw e;
  }
  try {
    if (isEmptyDir(ctx)) throw Object.assign(new Error('claim directory exists and is empty'), { code: 'EEXIST' });
    fs.renameSync(stage, ctx.final);
    return true;
  } catch (e) {
    removeQuietly(ctx, stage);
    if (isCode(e, 'EEXIST', 'ENOTEMPTY')) return false;
    throw e;
  }
}

// Read <name>.d/owner. Returns the text, or null when the claim or its owner file is missing.
function readOwnerText(ctx) {
  try {
    return String(ctx.fs.readFileSync(path.join(ctx.final, 'owner'), 'utf8'));
  } catch (e) {
    if (isCode(e, 'ENOENT', 'ENOTDIR')) return null;
    throw e;
  }
}

function taken(owner) {
  return { status: 'already-claimed', owner: owner || null };
}

// The claim exists. Take it over only if its owner pid is dead (see the header).
function contend(ctx) {
  const { fs } = ctx;
  const text = readOwnerText(ctx);
  if (text === null) return taken(null); // the claim vanished, or it is half-written: treat it as live
  const owner = parseOwner(text);
  if (!owner) return taken(null); // unparseable: treat it as live
  if (ctx.pidAlive(owner.pid)) return taken(owner);

  const marker = path.join(ctx.final, '.takeover');
  try {
    fs.mkdirSync(marker);
  } catch (e) {
    if (isCode(e, 'EEXIST', 'ENOENT', 'ENOTDIR')) return taken(owner); // someone else is taking it over, or it vanished
    throw e;
  }
  let tomb;
  try {
    fs.writeFileSync(path.join(marker, 'owner'), `${ctx.pid} ${ctx.instanceId}\n`);
    const again = readOwnerText(ctx);
    if (again !== text) {
      removeQuietly(ctx, marker);
      return taken(parseOwner(again));
    }
    if (ctx.pidAlive(owner.pid)) {
      removeQuietly(ctx, marker);
      return taken(owner);
    }
    tomb = scratchPath(ctx, 'tomb');
    try {
      fs.renameSync(ctx.final, tomb);
    } catch (e) {
      if (isCode(e, 'ENOENT')) {
        // Something else moved the claim away. Do not reclaim: another caller is acting on this record.
        removeQuietly(ctx, marker);
        return taken(owner);
      }
      throw e;
    }
  } catch (e) {
    // Nothing after a successful tombstone rename throws inside this block, so the marker is still inside <name>.d here.
    removeQuietly(ctx, marker);
    throw e;
  }
  fs.rmSync(tomb, { recursive: true, force: true });
  if (tryInstall(ctx)) return { status: 'claimed', dir: ctx.final };
  return taken(parseOwner(readOwnerText(ctx)));
}

// Claim a record. Returns { status: 'claimed', dir } or { status: 'already-claimed', owner }.
// opts: { claimsDir, pipelineDir, pid, instanceId, fs, pidAlive, now }
function claimRecord(name, opts = {}) {
  const ctx = context(name, opts);
  if (tryInstall(ctx)) return { status: 'claimed', dir: ctx.final };
  return contend(ctx);
}

// Release a record this caller owns. Returns 'released', 'not-owner' (nothing touched) or 'not-claimed'.
function releaseRecord(name, opts = {}) {
  const ctx = context(name, opts);
  const text = readOwnerText(ctx);
  if (text === null) return 'not-claimed';
  const owner = parseOwner(text);
  if (!owner || owner.pid !== ctx.pid || owner.instanceId !== ctx.instanceId) return 'not-owner';
  const tomb = scratchPath(ctx, 'tomb');
  try {
    ctx.fs.renameSync(ctx.final, tomb);
  } catch (e) {
    if (isCode(e, 'ENOENT')) return 'not-claimed';
    throw e;
  }
  ctx.fs.rmSync(tomb, { recursive: true, force: true });
  return 'released';
}

module.exports = { claimRecord, releaseRecord, parseOwner, claimDirFor, claimsDirFor, pidAlive };
