'use strict';

// Tests for candidate-dedupe.js. Incident (2026-09-26): AC-187 re-appended AC-51's finding
// (`api_task_requeue`, python/dashboard/routes/task.py) because nothing compared file + function.

const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { candidateKey, entriesIn, findDuplicateCandidate, fallbackTitleIdentifier } = require('./candidate-dedupe.js');

const doc = (entries) => '# Candidates\n\n' + entries.map((e) => {
  const [id, title, files, symbol, snippet] = Array.isArray(e) ? e : [e.id, e.title, e.files, e.symbol, e.snippet];
  const head = [`### ${id} · ${title}`, 'Strength: Strong'];
  if (files) head.push(`Files: ${files}`);
  if (symbol) head.push(`Symbol: ${symbol}`);
  if (snippet) head.push('Snippet:', '```', snippet, '```');
  return [...head, '', 'Problem:', 'p'].join('\n');
}).join('\n\n') + '\n';

const cand = (title, files) => ({ title, files });

test('same function twice -> duplicate of the existing AC id', () => {
  const text = doc([['AC-51', 'Decompose `api_task_requeue` into helpers', 'python/dashboard/routes/task.py']]);
  const hit = findDuplicateCandidate(cand('Decompose `api_task_requeue` into four single-purpose helpers', 'python/dashboard/routes/task.py'), [{ ref: 'master', text }]);
  assert.deepEqual(hit, { duplicateOf: 'AC-51', ref: 'master', matchedBy: 'identifier' });
});

test('a moved function (different line in the snippet/title suffix) still matches: line numbers never enter the key', () => {
  assert.equal(
    candidateKey(cand('Split `runReview` (L120)', 'src/review-task.js:120')),
    candidateKey(cand('Split `runReview` (L340)', 'src/review-task.js:340-410')),
  );
});

test('match found only on an unmerged branch ref', () => {
  const master = doc([['AC-1', 'Other `foo`', 'src/a.js']]);
  const branch = doc([['AC-9', 'Decompose `bar`', 'src/b.js']]);
  const hit = findDuplicateCandidate(cand('Decompose `bar` again', 'src/b.js'), [{ ref: 'master', text: master }, { ref: 'agent/triage-queue', text: branch }]);
  assert.deepEqual(hit, { duplicateOf: 'AC-9', ref: 'agent/triage-queue', matchedBy: 'identifier' });
});

test('different function in the same file, or same function name in a different file, is not a duplicate', () => {
  const text = doc([['AC-1', 'Decompose `foo`', 'src/a.js']]);
  assert.equal(findDuplicateCandidate(cand('Decompose `bar`', 'src/a.js'), [{ ref: 'master', text }]), null);
  assert.equal(findDuplicateCandidate(cand('Decompose `foo`', 'src/other.js'), [{ ref: 'master', text }]), null);
});

test('no backticked identifier or no files -> no key, never matches (fail-open)', () => {
  const text = doc([['AC-1', 'Consolidate the retry logic', 'src/a.js']]);
  assert.equal(candidateKey(cand('Consolidate the retry logic', 'src/a.js')), null);
  assert.equal(findDuplicateCandidate(cand('Consolidate the retry logic', 'src/a.js'), [{ ref: 'master', text }]), null);
  assert.equal(candidateKey(cand('Decompose `foo`', '')), null);
  assert.equal(findDuplicateCandidate(null, []), null);
  assert.deepEqual(entriesIn(null), []);
});

test('multi-file Files: lines match regardless of order and formatting', () => {
  assert.equal(
    candidateKey(cand('Fix `f`', './src/b.js, src/a.js')),
    candidateKey(cand('Fix `f()`', 'src/a.js src/b.js')),
  );
});

// --- 2026-10-03: the key no longer depends on the model backticking the symbol (AC-199 re-appended AC-52) ---

test('unbackticked verb-led titles dedupe on file + symbol (AC-199 vs AC-52 shape)', () => {
  const file = 'python/dashboard/static/js/branches-joblist-hardware-tabs.js';
  const text = doc([['AC-52', 'Decompose renderHardwareTab into per-section renderers', file]]);
  const hit = findDuplicateCandidate(cand('Decompose renderHardwareTab into per-section builders', file), [{ ref: 'master', text }]);
  assert.deepEqual(hit, { duplicateOf: 'AC-52', ref: 'master', matchedBy: 'identifier' });
});

test('same symbol in a different file is not a duplicate: a moved or same-named function is never matched on the symbol alone (AC-198 shape)', () => {
  const text = doc([['AC-10', 'Decompose applyBrainDumpSort guard-and-classify monolith', 'src/apply-group-a.js']]);
  assert.equal(findDuplicateCandidate(cand('Decompose applyBrainDumpSort into named helpers', 'src/apply-group-a-brain-dump.js'), [{ ref: 'master', text }]), null);
});

test('fallback only fires when the first word after the verb is itself identifier-like: prose titles stay keyless', () => {
  assert.equal(fallbackTitleIdentifier('Consolidate the retry logic'), '');
  assert.equal(fallbackTitleIdentifier('Extract repeated directory-traversal blocks in api_adhoc_task'), '');
  assert.equal(fallbackTitleIdentifier('Swallowed fetch error in loadProjectHistory'), '');
  assert.equal(fallbackTitleIdentifier('Decompose the api_queue_state graph logic'), 'api_queue_state');
  assert.equal(fallbackTitleIdentifier('Decompose renderHardwareTab into builders'), 'renderhardwaretab');
  assert.equal(candidateKey(cand('Consolidate the retry logic', 'src/a.js')), null);
});

test('an explicit symbol wins over the title, whatever the title says', () => {
  const k = (title, symbol) => candidateKey({ title, files: 'src/a.js', symbol });
  assert.equal(k('Decompose `foo`', 'bar'), k('no identifier here', 'bar()'));
  assert.notEqual(k('Decompose `foo`', 'bar'), k('Decompose `foo`', undefined));
});

test('entriesIn parses a hand-written fixture file', () => {
  const text = fs.readFileSync(path.join(__dirname, 'fixtures', 'candidate-dedupe-literal.md'), 'utf8');
  assert.deepEqual(entriesIn(text), [{
    id: 'AC-30',
    key: 'src/c.js::handleretry',
    snippetKey: 'snip:src/c.js::const delay = backoff(attempt);',
  }]);
});

test('a doc built with the helper round-trips through entriesIn', () => {
  const text = doc([{ id: 'AC-5', title: 'Tidy the thing', files: 'src/d.js', symbol: 'doThing', snippet: '  const x = doThing(1);' }]);
  assert.deepEqual(entriesIn(text), [{
    id: 'AC-5',
    key: 'src/d.js::dothing',
    snippetKey: 'snip:src/d.js::const x = dothing(1);',
  }]);
});

test('candidateKey ignores the title when files and symbol match', () => {
  assert.equal(
    candidateKey({ title: 'Decompose the first thing', files: 'src/a.js', symbol: 'fn' }),
    candidateKey({ title: 'Totally different wording', files: 'src/a.js', symbol: 'fn' }),
  );
});

test('entriesIn reads the symbol field, so an entry whose title has no identifier is still keyed', () => {
  const text = doc([{ id: 'AC-7', title: 'Tidy the retry logic', files: 'src/a.js', symbol: 'realFn' }]);
  assert.deepEqual(entriesIn(text), [{ id: 'AC-7', key: 'src/a.js::realfn' }]);
  assert.deepEqual(findDuplicateCandidate({ title: 'Something unrelated', files: 'src/a.js', symbol: 'realFn' }, [{ ref: 'master', text }]), { duplicateOf: 'AC-7', ref: 'master', matchedBy: 'identifier' });
});
