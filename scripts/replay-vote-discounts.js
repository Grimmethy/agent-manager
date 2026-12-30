'use strict';

// Usage: node scripts/replay-vote-discounts.js <store-dir>
//
// Reads every *.json task record in <store-dir> and prints each vote whose counted result changes when the passing-test rule
// (applyClaimVerification, src/review-claim-verdict.js) is applied on top of the discount rules (classifyVote, src/review-task.js,
// which calls discountReason, src/review-vote-discount.js). Output: one line per changed vote, "<id> vote #N: old=... new=...".
// A vote that is not counted is shown as "not counted".
//
// Record shape (one JSON file per task): { id, rawDiff, implementResponse?, adhocResolution?, repoRoot?, executedVerification?, testTexts?, votes: [{ verdict, response }] }.
// testTexts is read from the record when present, otherwise derived from repoRoot the same way src/review-vote-decision.js derives it.
//
// Read-only: it writes nothing and makes no model call.

const fs = require('node:fs');
const path = require('node:path');
const { classifyVote } = require('../src/review-task.js');
const { applyClaimVerification, testTextsFor } = require('../src/review-claim-verdict.js');

const NOT_COUNTED = 'not counted';

function label(marker) {
  return marker == null ? NOT_COUNTED : marker;
}

function replayRecord(rec, file) {
  const id = typeof rec.id === 'string' && rec.id ? rec.id : file;
  const diffText = typeof rec.rawDiff === 'string' && rec.rawDiff ? rec.rawDiff : String(rec.implementResponse || '');
  const votes = Array.isArray(rec.votes) ? rec.votes : [];
  const fileExists = (p) => {
    if (!p) return false;
    if (path.isAbsolute(p)) return fs.existsSync(p);
    return Boolean(rec.repoRoot) && fs.existsSync(path.join(rec.repoRoot, p));
  };
  const isSplit = rec.adhocResolution === 'decompose';
  const classify = (response) => classifyVote(['APPROVE', 'REJECT'], 20, { diffText, fileExists, isSplit, discounted: [] })(String(response ?? ''));

  let testTexts = {};
  if (rec.executedVerification) {
    testTexts = rec.testTexts && typeof rec.testTexts === 'object'
      ? rec.testTexts
      : testTextsFor(rec.executedVerification, rec.repoRoot, rec.rawDiff);
  }
  const claim = rec.executedVerification
    ? applyClaimVerification({ votes, executedVerification: rec.executedVerification, testTexts })
    : { votes };
  const kept = new Set(claim.votes);

  const out = [];
  votes.forEach((v, i) => {
    const before = classify(v && v.response);
    const after = kept.has(v) ? classify(v && v.response) : null;
    if (before !== after) out.push(`${id} vote #${i + 1}: old=${label(before)} new=${label(after)}`);
  });
  return out;
}

function main(argv) {
  const storeDir = argv[2];
  if (!storeDir) {
    console.error('usage: node scripts/replay-vote-discounts.js <store-dir>');
    return 1;
  }
  let names;
  try {
    names = fs.readdirSync(storeDir).filter((n) => n.endsWith('.json')).sort();
  } catch (e) {
    console.error(`cannot read store directory: ${storeDir} (${e.code || e.message})`);
    return 1;
  }
  const lines = [];
  for (const name of names) {
    let rec;
    try {
      rec = JSON.parse(fs.readFileSync(path.join(storeDir, name), 'utf8'));
    } catch (e) {
      console.error(`cannot parse vote record ${name}: ${e.message}`);
      return 2;
    }
    lines.push(...replayRecord(rec, name));
  }
  for (const l of lines) console.log(l);
  return 0;
}

if (require.main === module) process.exitCode = main(process.argv);

module.exports = { replayRecord };
