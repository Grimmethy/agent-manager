const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { namedFileSizes } = require('./named-file-sizes.js');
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
