'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { readFileTool, writeFileTool, editFileTool, listDirectoryTool } = require('./local-tool-fs-tools.js');

function setup(t) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'file-tool-links-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, 'checkout');
  const outside = path.join(base, 'outside');
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'note'), 'host only\n');
  fs.writeFileSync(path.join(root, '.git'), 'gitdir: somewhere\n');
  return { root, outside };
}

test('a link that leaves the checkout is refused by every file tool', (t) => {
  const { root, outside } = setup(t);
  fs.symlinkSync(outside, path.join(root, 'out'));
  fs.symlinkSync(path.join(outside, 'not-there-yet'), path.join(root, 'dangling'));
  assert.ok(readFileTool([root], { path: 'out/note' }).error);
  assert.ok(listDirectoryTool([root], { path: 'out' }).error);
  assert.ok(writeFileTool([root], { path: 'out/new', content: 'x' }).error);
  assert.ok(writeFileTool([root], { path: 'dangling', content: 'x' }).error);
  assert.ok(editFileTool([root], { path: 'out/note', find: 'host', replace: 'x' }).error);
  assert.deepEqual(fs.readdirSync(outside), ['note']);
  assert.equal(fs.readFileSync(path.join(outside, 'note'), 'utf8'), 'host only\n');
});

test("git's own data cannot be written or edited, directly or through a link", (t) => {
  const { root } = setup(t);
  fs.symlinkSync('.git', path.join(root, 'alias'));
  for (const p of ['.git', 'alias', 'sub/.git/config']) {
    assert.ok(writeFileTool([root], { path: p, content: 'x' }).error, p);
  }
  assert.ok(editFileTool([root], { path: '.git', find: 'somewhere', replace: 'x' }).error);
  assert.equal(fs.readFileSync(path.join(root, '.git'), 'utf8'), 'gitdir: somewhere\n');
});

test('ordinary paths and links that stay inside the checkout still work', async (t) => {
  const { root } = setup(t);
  await writeFileTool([root], { path: 'src/a.js', content: 'one\n' });
  await writeFileTool([root], { path: 'new/deeper/b.js', content: 'two\n' });
  fs.symlinkSync('src', path.join(root, 'link'));
  assert.equal(readFileTool([root], { path: 'link/a.js' }).error, undefined);
  assert.equal(fs.readFileSync(path.join(root, 'new/deeper/b.js'), 'utf8'), 'two\n');
});
