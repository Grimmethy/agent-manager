'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { sendGap, blockRecord } = require('./node-send-gate');

const base = { id: 'T-1', title: 't' };

test('a record with a diff is sendable', () => {
  assert.equal(sendGap({ ...base, rawDiff: 'diff --git a b', implementResponse: 'did it' }), '');
});

test('text but no diff and no accepted outcome is NOT sendable: this is the draft wok refused with HTTP 400', () => {
  assert.match(sendGap({ ...base, implementResponse: 'did it', rawDiff: '' }), /intake would refuse.*rawDiff must be a non-empty string/);
  assert.match(sendGap({ ...base, implementResponse: 'did it' }), /intake would refuse/);
  assert.match(sendGap({ ...base, adhocResolution: 'implemented', rawDiff: '' }), /intake would refuse/);
});

test('the empty-diff outcomes wok accepts stay sendable: stop record, no-changes-needed, decompose parent', () => {
  assert.equal(sendGap({ ...base, needsClarification: { reason: 'which file?' } }), '');
  assert.equal(sendGap({ ...base, adhocResolution: 'no-changes-needed', rawDiff: '' }), '');
  assert.equal(sendGap({ ...base, adhocResolution: 'decompose', rawDiff: '', subTaskProposals: [{ title: 'a', rawText: 'b' }] }), '');
});

test('a decompose resolution with no proposals is not sendable; an empty record has no draft', () => {
  assert.match(sendGap({ ...base, adhocResolution: 'decompose', rawDiff: '', subTaskProposals: [] }), /intake would refuse/);
  assert.match(sendGap({ ...base }), /intake would refuse.*no draft/);
});

test('bad input never throws', () => {
  assert.match(sendGap(null), /not an object/);
  assert.match(sendGap([]), /not an object/);
  assert.match(sendGap({ title: 'no id', rawDiff: 'x' }), /no id/);
});

test('blockRecord sets status, reason and one blocked history entry and keeps earlier history', () => {
  const out = blockRecord({ ...base, history: [{ stage: 'created', at: 'x' }] }, 'why', Date.parse('2026-12-05T09:00:00Z'));
  assert.equal(out.status, 'blocked');
  assert.equal(out.blockedReason, 'why');
  assert.deepEqual(out.history.map((h) => h.stage), ['created', 'blocked']);
  assert.equal(out.history[1].at, '2026-12-05T09:00:00.000Z');
});

test('the CLI: check prints the reason or nothing, block rewrites the file', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'send-gate-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const run = (...a) => spawnSync(process.execPath, [path.join(__dirname, 'node-send-gate.js'), ...a], { encoding: 'utf8' });
  const ok = path.join(dir, 'ok.json'); fs.writeFileSync(ok, JSON.stringify({ ...base, rawDiff: 'd' }));
  const bad = path.join(dir, 'bad.json'); fs.writeFileSync(bad, JSON.stringify({ ...base, implementResponse: 'x' }));
  assert.equal(run('check', ok).stdout.trim(), '');
  assert.match(run('check', bad).stdout, /intake would refuse/);
  assert.match(run('check', path.join(dir, 'missing.json')).stdout, /unreadable/);
  assert.equal(run('block', bad, 'not', 'sendable').status, 0);
  const rec = JSON.parse(fs.readFileSync(bad, 'utf8'));
  assert.equal(rec.status, 'blocked');
  assert.equal(rec.blockedReason, 'not sendable');
  assert.equal(run('nonsense', ok).status, 2);
});

test('scripts/local-worker.sh uses the gate and blocks an unsendable record instead of leaving it', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'local-worker.sh'), 'utf8');
  const check = src.indexOf('node-send-gate.js" check');
  const block = src.indexOf('node-send-gate.js" block', check);
  const mv = src.indexOf('${QUEUE_DIR}/blocked/${name}', block);
  const outbox = src.indexOf('${QUEUE_DIR}/node-outbox', block);
  assert.ok(check > 0 && block > check && mv > block && mv < outbox, 'check, then block, then the move to blocked, all before the outbox branch');
});
