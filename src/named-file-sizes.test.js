require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { namedFileSizes, stackedFileReader } = require('./named-file-sizes.js');
const { adhocPlanSizeBlock } = require('./prompts.js');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sizes-'));
fs.mkdirSync(path.join(root, 'src'));
fs.writeFileSync(path.join(root, 'src/big.js'), `function huge() {\n${'  x();\n'.repeat(600)}}\n`);
fs.writeFileSync(path.join(root, 'src/small.js'), 'const a = 1;\n');
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

test('a large file with a long function is listed with both sizes', () => {
  const r = namedFileSizes(['Change `src/big.js` and src/small.js', 'also src/gone.js, create `src/new.js`'], { repoRoot: root });
  assert.match(r.lines[0], /^src\/big\.js: 602 lines; long functions: huge 602 lines/);
  assert.equal(r.lines[1], 'src/small.js: 1 lines');
  assert.equal(r.lines[2], 'src/gone.js: not found');
  assert.equal(r.lines.length, 3, 'a file to be created is not reported missing');
  assert.deepEqual(r.large, [r.lines[0]]);
  assert.match(adhocPlanSizeBlock({ _fileSizes: r.lines }).join('\n'), /src\/big\.js: 602 lines/);
});

test('no named file, or a path outside the repo, gives nothing', () => {
  assert.deepEqual(namedFileSizes(['make it faster', '../../etc/x.sh'], { repoRoot: root }), { lines: [], large: [] });
  assert.deepEqual(adhocPlanSizeBlock({}), []);
});

test('a piece of a stacked hub is sized from the stacked branch: files only that branch has are measured, not reported missing', () => {
  const { execFileSync } = require('child_process');
  const git = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd, encoding: 'utf8' });
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'sizes-stack-'));
  try {
    git(base, 'init', '-q', '--bare', 'origin.git');
    git(base, 'clone', '-q', 'origin.git', 'work');
    const work = path.join(base, 'work');
    fs.mkdirSync(path.join(work, 'src'));
    fs.writeFileSync(path.join(work, 'src/main-file.js'), 'const m = 1;\n');
    git(work, 'add', '-A'); git(work, 'commit', '-q', '-m', 'main'); git(work, 'push', '-q', 'origin', 'HEAD:main');
    git(work, 'checkout', '-q', '-b', 'agent/stack');
    fs.writeFileSync(path.join(work, 'src/list-view.js'), 'a();\nb();\nc();\n');
    git(work, 'add', '-A'); git(work, 'commit', '-q', '-m', 'sibling'); git(work, 'push', '-q', 'origin', 'agent/stack');
    git(work, 'checkout', '-q', 'main');   // the checkout the draft sees: no list-view.js
    const text = ['edit src/list-view.js and src/main-file.js and src/nowhere.js'];
    const stacked = { stacked: { branch: 'agent/stack' } };
    assert.deepEqual(namedFileSizes(text, { repoRoot: work }).lines, ['src/list-view.js: not found', 'src/main-file.js: 1 lines', 'src/nowhere.js: not found']);
    const reader = stackedFileReader(stacked, work);
    assert.deepEqual(namedFileSizes(text, { repoRoot: work, readFile: reader }).lines, ['src/list-view.js: 3 lines', 'src/main-file.js: 1 lines', 'src/nowhere.js: not found']);
    assert.equal(stackedFileReader({}, work), null, 'a task that is not stacked keeps the checkout read');
    assert.equal(stackedFileReader({ stacked: { branch: 'agent/gone' } }, work), null, 'a stacked branch that is not on origin falls back to the checkout');
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

test('the plan pass in local-draft.js sizes the named files through the stacked reader', () => {
  const src = fs.readFileSync(path.join(__dirname, 'local-draft.js'), 'utf8');
  assert.match(src, /namedFileSizes\(\[task\.title, task\.promptContext && task\.promptContext\.rawText\], \{ repoRoot: sizeRepo, readFile: stackedFileReader\(task, sizeRepo\) \}\)/);
});
