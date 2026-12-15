'use strict';
require('../test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runItemsStage, checkItem, toProposal, namedPaths, createdPaths, namedTestCommands } = require('./items-stage.js');

const SLUG = 'grid-render';
const EXISTING = new Set(['src/board.js', 'src/board.test.js']);
const pathExists = (p) => EXISTING.has(p);

const GOOD = {
  title: 'Board renders the grid view',
  body: 'Repo: agent-manager\nWANTED: in src/board.js add renderGrid; create `src/grid.js`.\nACCEPTANCE: `node --test src/board.test.js` passes.\nDo NOT decompose.',
};
const MISSING = {
  title: 'Board exports the grid',
  body: 'Repo: agent-manager\nWANTED: edit src/grid-export.js.\nACCEPTANCE: `node --test src/board.test.js` passes.',
};

function fixture(decisions = '- D1 render the grid\n') {
  const featuresRoot = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'grill-items-'));
  const dir = path.join(featuresRoot, SLUG, 'grill');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'decisions.md'), decisions);
  fs.writeFileSync(path.join(dir, 'facts.md'), '## CURRENT STATE\nThe board renders through src/board.js.\n');
  return { featuresRoot, dir };
}

test('a body naming a missing file is flagged, not dropped', () => {
  const check = checkItem(MISSING, { pathExists });
  assert.equal(check.problems.length, 1);
  assert.match(check.problems[0], /src\/grid-export\.js, which does not exist/);
  const proposal = toProposal([MISSING], [check]);
  assert.equal(proposal.ops.length, 1, 'the item stays in the proposal');
  assert.match(proposal.ops[0].body, /CHECK: names src\/grid-export\.js/);
  assert.equal(proposal.flags.length, 1);
});

test('a valid body passes: existing files and files it creates are fine', () => {
  const check = checkItem(GOOD, { pathExists });
  assert.deepEqual(check.problems, []);
  assert.deepEqual(check.tests, [{ cmd: 'node --test src/board.test.js', result: 'not run' }]);
});

test('a test command is run when a runner is given, and a failing one is flagged', () => {
  const ok = checkItem(GOOD, { pathExists, runTest: () => ({ ok: true }) });
  assert.deepEqual(ok.tests, [{ cmd: 'node --test src/board.test.js', result: 'passed' }]);
  const bad = checkItem(GOOD, { pathExists, runTest: () => ({ ok: false, detail: 'exit 1' }) });
  assert.match(bad.problems.join('\n'), /test command fails/);
});

test('a title over 120 characters and a body without a test command are flagged', () => {
  const long = { title: 'x'.repeat(121), body: 'Repo: a\nWANTED: in src/board.js add one line.' };
  const problems = checkItem(long, { pathExists }).problems.join('\n');
  assert.match(problems, /title is 121 characters/);
  assert.match(problems, /names no test command/);
});

test('the proposal matches the checklist-diff format Feature Forge applies', async () => {
  const { featuresRoot, dir } = fixture();
  const written = [];
  const model = async () => JSON.stringify({ items: [{ ...GOOD, repo: 'agent-manager' }, { ...MISSING, repo: 'agent-manager', premium: true }] });
  const out = await runItemsStage({ slug: SLUG, featuresRoot, model, pathExists, writeProposal: async (s, p) => written.push([s, p]) });
  assert.equal(out.items, 2);
  assert.equal(out.flags.length, 1);
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'items-proposal.json'), 'utf8'));
  assert.deepEqual(Object.keys(saved), ['ops']);
  for (const op of saved.ops) {
    assert.deepEqual(Object.keys(op).sort(), ['body', 'op', 'premium', 'title']);
    assert.equal(op.op, 'add');
  }
  assert.equal(saved.ops[1].premium, true);
  assert.deepEqual(written, [[SLUG, saved]]);
  fs.rmSync(featuresRoot, { recursive: true, force: true });
});

test('no decisions means no items stage run', async () => {
  const { featuresRoot } = fixture('');
  await assert.rejects(runItemsStage({ slug: SLUG, featuresRoot, model: async () => '{}' }), /decisions\.md is empty/);
  fs.rmSync(featuresRoot, { recursive: true, force: true });
});

test('helpers: named paths, created paths and test commands', () => {
  assert.deepEqual(namedPaths('see `src/a.js` and python/dashboard/b.py.'), ['src/a.js', 'python/dashboard/b.py']);
  assert.deepEqual([...createdPaths('create `src/n.js`; also web/x.html (create)')], ['src/n.js', 'web/x.html']);
  assert.deepEqual(namedTestCommands('Run: python3 -m unittest discover -s tests\nand `node --test src/a.test.js`').sort(), ['node --test src/a.test.js', 'python3 -m unittest discover -s tests']);
});
