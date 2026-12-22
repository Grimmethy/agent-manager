'use strict';
require('../test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runOrientStage } = require('./facts-stage.js');

const SLUG = 'grid-render';
const HEADINGS = ['## CURRENT STATE', '## KEY FILES/SYMBOLS', '## EXISTING ENTRIES/TASKS', '## PRIOR ART', '## OPEN UNKNOWNS'];

function fixture({ withRequest = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'grill-orient-'));
  const featuresRoot = path.join(root, 'features');
  const dir = path.join(featuresRoot, SLUG);
  fs.mkdirSync(dir, { recursive: true });
  if (withRequest) fs.writeFileSync(path.join(dir, 'request.md'), 'Grid render\n\nRender the `gridRender` view for the board.\n');
  fs.writeFileSync(path.join(dir, 'plan.md'), 'Touch `src/board.js` and `renderBoard`.\n');
  fs.writeFileSync(path.join(dir, 'checklist.md'), '- [ ] FF-1 grid\n');
  fs.writeFileSync(path.join(dir, 'prior-art.md'), 'searched: 2026-12-01 status: done\n');
  fs.mkdirSync(path.join(featuresRoot, 'grid-export'));
  const repoRoot = path.join(root, 'repo');
  fs.mkdirSync(path.join(repoRoot, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repoRoot, 'src', 'board.js'), 'function renderBoard() {}\nconst gridRender = 1;\n');
  fs.mkdirSync(path.join(repoRoot, 'node_modules', 'x'), { recursive: true });
  fs.writeFileSync(path.join(repoRoot, 'node_modules', 'x', 'index.js'), 'const gridRender = 2;\n');
  return { root, featuresRoot, repoRoot, dir };
}

function stubModel(calls) {
  return async (prompt) => {
    calls.push(prompt);
    return JSON.stringify({ currentState: 'The board renders through renderBoard.', openUnknowns: ['who owns grid-export?'] });
  };
}

test('complete fixture writes facts.md with all five sections', async () => {
  const f = fixture();
  const calls = [];
  const result = await runOrientStage({ slug: SLUG, featuresRoot: f.featuresRoot, repoRoot: f.repoRoot, model: stubModel(calls) });
  const file = path.join(f.dir, 'grill', 'facts.md');
  const text = fs.readFileSync(file, 'utf8');
  assert.equal(result.file, file);
  for (const h of HEADINGS) assert.ok(text.includes(h), `missing ${h}`);
  assert.equal(calls.length, 1);
  assert.match(calls[0], /Ask NO questions/);
  assert.ok(text.includes('src/board.js:1'));
  assert.ok(text.includes('src/board.js:2'));
  assert.ok(!text.includes('node_modules'));
  assert.ok(text.includes('Feature Forge entry grid-export'));
  assert.ok(text.includes('who owns grid-export?'));
});

test('missing request.md fails clearly and writes nothing', async () => {
  const f = fixture({ withRequest: false });
  const calls = [];
  await assert.rejects(
    runOrientStage({ slug: SLUG, featuresRoot: f.featuresRoot, repoRoot: f.repoRoot, model: stubModel(calls) }),
    (err) => err.message.includes('request.md') && err.message.includes(SLUG),
  );
  assert.equal(calls.length, 0);
  assert.equal(fs.existsSync(path.join(f.dir, 'grill', 'facts.md')), false);
});
