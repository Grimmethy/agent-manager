'use strict';

// Trust count for question kinds (FF-7). A kind is trusted once it has had QUESTION_TRUST_THRESHOLD clean checks in a row (default 3).
// One correction (ok !== true) resets that kind's count to zero and touches no other kind. This module does not judge answer quality;
// the caller's check supplies `ok`. The trust file holds kind names and integer counts only, never answer text.
//
// Settings, read on each call: QUESTION_TRUST_FILE (default $HOME/.claude/question-trust.json), QUESTION_TRUST_THRESHOLD (default 3).
// Nothing here runs on a timer: recordCheck runs when a check result exists, and isTrusted runs when a question arrives.

const fs = require('fs');
const os = require('os');
const path = require('path');

const DEFAULT_THRESHOLD = 3;

function trustFilePath() {
  if (process.env.QUESTION_TRUST_FILE) return process.env.QUESTION_TRUST_FILE;
  return path.join(process.env.HOME || os.homedir(), '.claude', 'question-trust.json');
}

function threshold() {
  const raw = process.env.QUESTION_TRUST_THRESHOLD;
  if (raw === undefined || raw === '') return DEFAULT_THRESHOLD;
  const n = Number(raw);
  if (Number.isInteger(n) && n >= 1) return n;
  process.stderr.write(`question-trust: QUESTION_TRUST_THRESHOLD=${raw} is not a positive integer; using ${DEFAULT_THRESHOLD}\n`);
  return DEFAULT_THRESHOLD;
}

// Returns {} when the file is missing (no kind has a count yet). Throws on any other read or parse failure.
function readCounts(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return {};
    throw err;
  }
  const parsed = JSON.parse(text);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('trust file is not a JSON object');
  }
  return parsed;
}

// Writes via a temp file and rename, so a half-written file is never read. A failed write throws.
function writeCounts(file, counts) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(counts) + '\n');
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch (_) { /* best effort */ }
    throw err;
  }
}

// True only when the kind's clean-check count is at least the threshold. An unreadable trust file means not trusted for every kind.
function isTrusted(kind) {
  if (typeof kind !== 'string' || kind === '') return false;
  const file = trustFilePath();
  let counts;
  try {
    counts = readCounts(file);
  } catch (err) {
    process.stderr.write(`question-trust: cannot read ${file} (${err.message}); every kind counts as not trusted\n`);
    return false;
  }
  const n = counts[kind];
  return Number.isInteger(n) && n >= threshold();
}

// ok === true adds one clean check for this kind; anything else is a correction and resets only this kind to zero.
function recordCheck(kind, ok) {
  if (typeof kind !== 'string' || kind === '') throw new Error('recordCheck: kind must be a non-empty string');
  const file = trustFilePath();
  // readCounts throws on a corrupt file, so a corrupt file is never overwritten with a fresh count.
  const counts = readCounts(file);
  const prev = Number.isInteger(counts[kind]) ? counts[kind] : 0;
  counts[kind] = ok === true ? prev + 1 : 0;
  writeCounts(file, counts);
  return counts[kind];
}

module.exports = { isTrusted, recordCheck, trustFilePath, threshold };
