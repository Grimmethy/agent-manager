'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// queueAdhocTask `replaces` (HUB1087-01): the ids of tasks a filing supersedes. Normalised, every id must exist in some queue folder (live states and the archived
// done folders, including dated subfolders), checked before anything is written, and recorded only when non-empty.
// Run: node --test src/queue-adhoc-task-replaces.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { queueAdhocTask, normalizeReplaces, resolveReplaces } = require('./queue-adhoc-task.js');

function world() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'adhoc-replaces-'));
  fs.writeFileSync(path.join(dir, 'task-domains.json'), JSON.stringify({ default: {}, adhoc: {} }));
  const put = (...p) => { const f = path.join(dir, ...p); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, '{}'); };
  const file = (extra = {}) => queueAdhocTask({ title: 'Replacement', promptContext: { rawText: 'x', raisedFrom: 't' }, ...extra }, { pipelineDir: dir, domainsPath: path.join(dir, 'task-domains.json') });
  return { dir, put, file, adhocExists: () => fs.existsSync(path.join(dir, 'queue', 'adhoc')) };
}

test('normalizeReplaces: array or comma string, trimmed, empties dropped, deduplicated in first-seen order; other types and path-like ids refused', () => {
  assert.deepEqual(normalizeReplaces('a, b,,a'), ['a', 'b']);
  assert.deepEqual(normalizeReplaces([' x ', 'y', 'x', '']), ['x', 'y']);
  assert.deepEqual(normalizeReplaces(undefined), []);
  assert.deepEqual(normalizeReplaces(null), []);
  assert.throws(() => normalizeReplaces(5), /array or comma-separated string/);
  assert.throws(() => normalizeReplaces([5]), /array or comma-separated string/);
  assert.throws(() => normalizeReplaces('../evil'), /not a plain task id/);
  assert.throws(() => normalizeReplaces(['a/b']), /not a plain task id/);
});

test('a target that sits only in a DATED archive subfolder, or in coordinating, is found (not reported missing)', () => {
  const w = world();
  w.put('queue', 'done', '_archived', '2026-11', 'old-one.json');
  w.put('queue', 'coordinating', 'hub-parent.json');
  w.put('queue', 'done', '_archived_no_action', 'noaction.json');
  const { record } = w.file({ replaces: ['old-one', 'hub-parent', 'noaction'] });
  assert.deepEqual(record.replaces, ['old-one', 'hub-parent', 'noaction']);
  const onDisk = JSON.parse(fs.readFileSync(path.join(w.dir, 'queue', 'adhoc', `${record.id}.json`), 'utf8'));
  assert.deepEqual(onDisk.replaces, ['old-one', 'hub-parent', 'noaction']);
});

test('every missing id is named in ONE error, none short-circuits, and a refused filing creates no adhoc folder or file', () => {
  const w = world();
  w.put('queue', 'pending', 'real.json');
  assert.throws(() => w.file({ replaces: 'ghost-1, real, ghost-2' }), (e) => /ghost-1, ghost-2/.test(e.message) && !/real,/.test(e.message));
  assert.equal(w.adhocExists(), false, 'nothing was written');
});

test('a filing with no replaces, or an empty one, has no replaces key and is unchanged', () => {
  const w = world();
  const plain = w.file();
  assert.equal('replaces' in plain.record, false);
  assert.equal('replaces' in w.file({ replaces: '' }).record, false);
  assert.equal('replaces' in w.file({ replaces: [] }).record, false);
});

test('resolveReplaces with no ids returns without touching the disk', () => {
  assert.equal(resolveReplaces([], { pipelineDir: '/nonexistent-dir-for-test' }), undefined);
});

test('--replaces on the command line reaches the record, and a waiting or drafting task can be replaced', () => {
  const w = world();
  w.put('queue', 'adhoc', 'waiting-1.json');
  w.put('queue', 'drafting', 'worker-1', 'drafting-1.json');
  w.put('queue', 'awaiting-confirm', 'confirm-1.json');
  const { record } = w.file({ replaces: 'waiting-1,drafting-1,confirm-1' });
  assert.deepEqual(record.replaces, ['waiting-1', 'drafting-1', 'confirm-1']);
});

test('the command line files --replaces on the record', () => {
  const { execFileSync } = require('node:child_process');
  const w = world();
  w.put('queue', 'adhoc', 'old-1.json');
  const context = path.join(w.dir, 'context.json');
  fs.writeFileSync(context, JSON.stringify({ rawText: 'x', raisedFrom: 't' }));
  const env = { ...process.env, AGENT_MANAGER_PIPELINE_DIR: w.dir, AGENT_MANAGER_REPO_ROOT: w.dir, AGENT_MANAGER_DOMAINS_PATH: path.join(w.dir, 'task-domains.json') };
  const out = execFileSync(process.execPath, [path.join(__dirname, 'queue-adhoc-task.js'), '--title', 'T', '--prompt-context-file', context, '--domain', 'adhoc', '--replaces', 'old-1'], { env, encoding: 'utf8' });
  const file = out.match(/queued adhoc task:\s*(\S+\.json)/)[1];
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).replaces, ['old-1']);
});
