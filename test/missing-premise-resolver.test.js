const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { resolveMissingPremise } = require('../src/missing-premise-resolver.js');

function fixture(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mpr-'));
  for (const f of files) {
    const p = path.join(dir, f);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, 'x');
  }
  return dir;
}

function withFixture(files, fn) {
  const dir = fixture(files);
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('one basename match resolves to a relative target', () => {
  withFixture(['a/b/widget.js', 'c/other.js'], (dir) => {
    const r = resolveMissingPremise({ missingPath: 'x/widget.js' }, dir);
    assert.deepStrictEqual(r, { status: 'resolved', target: 'a/b/widget.js' });
  });
});

test('zero matches gives draft-against-repo with a note', () => {
  withFixture(['a.js'], (dir) => {
    const r = resolveMissingPremise({ missingPath: 'widget.js' }, dir);
    assert.strictEqual(r.status, 'draft-against-repo');
    assert.strictEqual(typeof r.note, 'string');
    assert.ok(r.note.length > 0);
  });
});

test('several matches give draft-against-repo and list both relative paths', () => {
  withFixture(['a/widget.js', 'b/widget.js'], (dir) => {
    const r = resolveMissingPremise({ missingPath: 'widget.js' }, dir);
    assert.strictEqual(r.status, 'draft-against-repo');
    assert.ok(r.note.includes('a/widget.js'), r.note);
    assert.ok(r.note.includes('b/widget.js'), r.note);
  });
});

test('.git directory is skipped', () => {
  withFixture(['.git/widget.js', 'src/widget.js'], (dir) => {
    const r = resolveMissingPremise({ missingPath: 'widget.js' }, dir);
    assert.deepStrictEqual(r, { status: 'resolved', target: 'src/widget.js' });
  });
});

test('empty, whitespace, null, undefined and non-string paths are uninterpretable', () => {
  withFixture(['widget.js'], (dir) => {
    for (const bad of ['', '   ', null, undefined, 42]) {
      assert.deepStrictEqual(
        resolveMissingPremise({ missingPath: bad }, dir),
        { status: 'uninterpretable' },
        `input ${JSON.stringify(bad)}`,
      );
    }
  });
});

test('the task object is not mutated', () => {
  withFixture(['a/widget.js'], (dir) => {
    const task = { missingPath: 'widget.js', id: 't1' };
    const before = JSON.parse(JSON.stringify(task));
    resolveMissingPremise(task, dir);
    assert.deepStrictEqual(task, before);
  });
});
