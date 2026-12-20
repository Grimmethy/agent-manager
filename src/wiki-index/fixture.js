'use strict';

// Test helpers for the wiki index: a git repo built at run time, and a stand-in for the two wikilink subcommands the walk uses.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

function tempDir(t, label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `wiki-${label}-`));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const git = (dir, ...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { encoding: 'utf8' });

function put(dir, files) {
  for (const [name, body] of Object.entries(files)) {
    fs.mkdirSync(path.join(dir, path.dirname(name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), body);
  }
}

function makeRepo(dir, files) {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main', dir]);
  put(dir, files);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'start');
  return dir;
}

// registry-build records the page ids under the doc root; resolve answers the page of a slug, as the real command does.
function fakeWikilink(dir) {
  const bin = path.join(dir, 'wikilink');
  fs.writeFileSync(bin, `#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const args = process.argv.slice(2);
const value = (flag) => args[args.indexOf(flag) + 1];
const docs = value('--root').replace('doc=', '');
if (args.includes('registry-build')) {
  fs.writeFileSync(value('--out'), 'x');
  console.log(JSON.stringify({ ok: true }));
} else {
  const slug = args[args.indexOf('resolve') + 1];
  const rest = slug.replace(/^doc\\//, '') + '.md';
  const ok = fs.existsSync(path.join(docs, rest));
  console.log(JSON.stringify(ok ? { ok: true, page: 'doc/' + rest } : { ok: false, error: 'unknown-slug' }));
  process.exit(ok ? 0 : 1);
}
`, { mode: 0o755 });
  return bin;
}

module.exports = { tempDir, git, put, makeRepo, fakeWikilink };
