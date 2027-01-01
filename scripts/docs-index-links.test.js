'use strict';
// Checks that every link in the docs/index wiki pages resolves to a file that exists.
// Wiki-links ([[target]]) and markdown relative links (](target)) are both checked.
// Repo files are only read; the mutant case works in a temp copy under os.tmpdir().

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const INDEX_DIR = path.join(ROOT, 'docs', 'index');

const WIKI = /\[\[([^\]|#]+)(?:\|[^\]]*)?\]\]/g;
const MD = /\]\(([^)\s]+)\)/g;

// A wiki target like doc/index/agent-manager is read against the root as given, and a leading doc/ also maps to docs/.
function wikiTargetExists(root, target) {
  const candidates = [path.join(root, target + '.md')];
  if (target.startsWith('doc/')) candidates.push(path.join(root, 'docs', target.slice('doc/'.length) + '.md'));
  return candidates.some((c) => fs.existsSync(c));
}

// Returns { page, target } for each link in the given pages whose target file does not exist.
function findBrokenLinks(root, pages) {
  const broken = [];
  for (const page of pages) {
    const text = fs.readFileSync(page, 'utf8');
    for (const m of text.matchAll(WIKI)) {
      const target = m[1].trim();
      if (!wikiTargetExists(root, target)) broken.push({ page, target });
    }
    for (const m of text.matchAll(MD)) {
      let t = m[1];
      if (/^(https?:|mailto:)/.test(t) || t.startsWith('#')) continue;
      t = t.split('#')[0].split('?')[0];
      if (!t) continue;
      if (!fs.existsSync(path.join(path.dirname(page), t))) broken.push({ page, target: t });
    }
  }
  return broken;
}

function indexPages(dir) {
  return fs.readdirSync(dir).filter((f) => f.endsWith('.md')).map((f) => path.join(dir, f));
}

test('every link in every docs/index page resolves to an existing file', () => {
  const pages = indexPages(INDEX_DIR);
  assert.ok(pages.length > 0, 'docs/index has pages');
  const broken = findBrokenLinks(ROOT, pages);
  assert.deepEqual(broken, [], 'broken links: ' + JSON.stringify(broken));
});

test('mutant: a wiki-link to a deleted page is reported, and a link to a present page is not', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'docs-links-'));
  try {
    const srcPage = path.join(INDEX_DIR, 'agent-manager-config.md');
    const srcTarget = path.join(INDEX_DIR, 'agent-manager.md');
    const copyDir = path.join(tmp, 'docs', 'index');
    fs.mkdirSync(copyDir, { recursive: true });
    const page = path.join(copyDir, 'agent-manager-config.md');
    const target = path.join(copyDir, 'agent-manager.md');
    fs.copyFileSync(srcPage, page);
    fs.copyFileSync(srcTarget, target);
    assert.deepEqual(findBrokenLinks(tmp, [page]), [], 'copy starts clean');
    fs.rmSync(target);
    const broken = findBrokenLinks(tmp, [page]);
    assert.ok(broken.some((b) => b.target === 'doc/index/agent-manager'), JSON.stringify(broken));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  assert.ok(fs.existsSync(path.join(INDEX_DIR, 'agent-manager.md')), 'repo file untouched');
});

test('mutant: a markdown relative link to a missing file is reported', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'docs-md-'));
  try {
    const page = path.join(tmp, 'page.md');
    fs.writeFileSync(page, 'see [gone](missing.md) and [ok](https://example.com) and [a](#top)\n');
    const broken = findBrokenLinks(tmp, [page]);
    assert.deepEqual(broken.map((b) => b.target), ['missing.md']);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
