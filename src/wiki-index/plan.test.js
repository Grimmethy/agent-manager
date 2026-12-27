'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { planPages } = require('./plan.js');

const f = (path, kind = 'text') => ({ path, folder: path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '', kind });
const listedBy = (plan) => plan.pages.flatMap((p) => (p.kind === 'map' ? p.files : p.sections.flatMap((s) => s.files)));
const coveredBy = (plan) => plan.pages.reduce((n, p) => n + (p.kind === 'map' ? p.folderRows.reduce((m, r) => m + r.count, 0) : p.covered), 0);

const FILES = [
  f('readme.md'), f('src/local-a.js'), f('src/local-b.js'), f('src/other.js'), f('src/deep/x.js'), f('src-deep/y.js'),
  f('img/1.png', 'binary'), f('img/2.png', 'binary'), f('src/blob.bin', 'binary'), f('___/odd.js'), f('___/odd.bin', 'binary'),
];

test('each file is listed once, on a page one link from the map', () => {
  const plan = planPages('Sample Repo', FILES);
  const [map, ...areas] = plan.pages;
  assert.strictEqual(map.path, 'docs/index/sample-repo.md');
  assert.deepStrictEqual(listedBy(plan).sort(), FILES.filter((x) => x.kind === 'text').map((x) => x.path).sort());
  assert.strictEqual(coveredBy(plan), FILES.filter((x) => x.kind !== 'text').length);
  assert.deepStrictEqual(map.areas.map((a) => a.slug).sort(), areas.map((p) => p.slug).sort(), 'every page is linked from the map: no page is deeper');
  assert.ok(areas.every((p) => p.path === `docs/index/${p.name}.md` && p.slug === `doc/index/${p.name}` && p.mapSlug === map.slug));
});

test('folders that give the same page name both keep a distinct one', () => {
  const plan = planPages('sample', [f('src/deep/x.js'), f('src-deep/y.js'), f('Src-Deep/z.js')]);
  const names = plan.pages.slice(1).map((p) => p.name);
  assert.deepStrictEqual(names, ['sample-src-deep', 'sample-src-deep-2', 'sample-src-deep-3']);
});

test('files whose folder gives no page name are listed on the map; a binary-only folder is one row there', () => {
  const [map] = planPages('sample', FILES).pages;
  assert.deepStrictEqual(map.files, ['___/odd.js']);
  assert.deepStrictEqual(map.folderRows, [{ folder: '___', count: 1 }, { folder: 'img', count: 2 }]);
});

test('an area page has a section per file-name group and counts its binary files', () => {
  const src = planPages('sample', FILES).pages.find((p) => p.folder === 'src');
  assert.deepStrictEqual(src.sections, [{ title: 'local', files: ['src/local-a.js', 'src/local-b.js'] }, { title: 'other', files: ['src/other.js'] }]);
  assert.strictEqual(src.covered, 1);
});

test('the pages the plan writes are not listed again; other files beside them are', () => {
  const first = planPages('sample', [f('readme.md'), f('src/a.js')]);
  const written = first.pages.map((p) => f(p.path));
  assert.deepStrictEqual(planPages('sample', [f('readme.md'), f('src/a.js'), ...written]), first, 'a second run after publishing plans the same');
  const stale = planPages('sample', [f('src/a.js'), ...written]);
  const area = stale.pages.find((p) => p.folder === 'docs/index');
  assert.deepStrictEqual(area.sections.flatMap((s) => s.files), ['docs/index/sample-root.md'], 'a page no longer planned is an ordinary file');
});

test('a repo name that gives no page name is refused', () => {
  assert.throws(() => planPages('___', []), /no page name/);
});
