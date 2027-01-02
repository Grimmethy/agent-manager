'use strict';

// Single-instance lock helper. acquireLock(lockPath) takes the lock for this process,
// or reports the live process that already holds it. It never sets a timer and never
// polls: it makes one attempt, plus one retry only when the lock vanishes mid-check.

const fs = require('fs');
const path = require('path');
const { isPidAlive } = require('./pid-check');

function parsePid(text) {
  const t = String(text == null ? '' : text).trim();
  if (!/^[0-9]+$/.test(t)) return null;
  const n = Number(t);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function tempPath(lockPath, tag) {
  return `${lockPath}.${process.pid}.${tag}.tmp`;
}

function removeQuietly(p) {
  try { fs.unlinkSync(p); } catch (e) { /* already gone */ }
}

// Replace a stale lock with this process's pid, then re-read to settle any race.
function takeOver(lockPath) {
  const tmp = tempPath(lockPath, 'takeover');
  fs.writeFileSync(tmp, String(process.pid) + '\n');
  try {
    fs.renameSync(tmp, lockPath);
  } finally {
    removeQuietly(tmp);
  }
  const owner = parsePid(fs.readFileSync(lockPath, 'utf8'));
  if (owner === process.pid) return { acquired: true };
  return { acquired: false, holderPid: owner == null ? undefined : owner };
}

function acquireLock(lockPath, retried) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });

  // Write the pid to a temp file first, then hard-link it into place.
  // link() fails with EEXIST if the lock exists, and the lock is never visible empty.
  const tmp = tempPath(lockPath, 'create');
  fs.writeFileSync(tmp, String(process.pid) + '\n');
  try {
    fs.linkSync(tmp, lockPath);
    return { acquired: true };
  } catch (e) {
    if (!e || e.code !== 'EEXIST') throw e;
  } finally {
    removeQuietly(tmp);
  }

  let content;
  try {
    content = fs.readFileSync(lockPath, 'utf8');
  } catch (e) {
    // Lock vanished between the EEXIST and the read: one retry only.
    if (e && e.code === 'ENOENT' && !retried) return acquireLock(lockPath, true);
    throw e;
  }

  const holder = parsePid(content);
  if (holder != null && isPidAlive(holder)) {
    return { acquired: false, holderPid: holder };
  }
  // Dead pid, or unparseable content (the lock is written atomically, so this is corruption).
  return takeOver(lockPath);
}

module.exports = { acquireLock };
