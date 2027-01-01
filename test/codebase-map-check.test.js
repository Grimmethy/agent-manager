'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { checkCodebaseMap } = require('../src/codebase-map-check.js');

const SLUG = 'doc/x';

// A fake wikilink command: registry-build writes an empty registry; any other call prints `stdout` and exits with `status`.
function fakeBin(dir, { stdout, status }) {
  const bin = path.join(dir, 'fake-wikilink.js');
  const body = [
    '#!/usr/bin/env node',
    "'use strict';",
    "const fs = require('fs');",
    'const args = process.argv.slice(2);',
    "if (args.includes('registry-build')) { fs.writeFileSync(args[args.indexOf('--out') + 1], ''); process.exit(0); }",
    `process.stdout.write(${JSON.stringify(stdout)});`,
    `process.exitCode = ${status};`,
    '',
  ].join('\n');
  fs.writeFileSync(bin, body, { mode: 0o755 });
  return bin;
}

function repoWithSlug(dir) {
  fs.mkdirSync(path.join(dir, 'docs', 'agents'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'docs', 'agents', 'codebase-map.md'),
    ['| Area | Context |', '|---|---|', `| Thing | [[${SLUG}]] |`, ''].join('\n'),
  );
}

function linksFor(stdout, status) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'map-check-test-'));
  try {
    const repo = path.join(dir, 'repo');
    repoWithSlug(repo);
    const bin = fakeBin(dir, { stdout, status });
    return checkCodebaseMap(repo, { env: {}, wikilinkBin: bin, skillsDir: '' }).links;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('a resolve answer that is not JSON, with exit 0, leaves the slug unresolved', () => {
  const links = linksFor('not json', 0);
  assert.equal(links.checked, true);
  assert.equal(links.unresolved.length, 1);
  assert.match(links.unresolved[0], /doc\/x/);
});

test('a resolve answer of {"ok":true}, with exit 0, leaves no unresolved slug', () => {
  const links = linksFor('{"ok":true}', 0);
  assert.equal(links.checked, true);
  assert.deepEqual(links.unresolved, []);
});

test('a resolve call that exits non-zero leaves the slug unresolved', () => {
  const links = linksFor('', 1);
  assert.equal(links.checked, true);
  assert.equal(links.unresolved.length, 1);
  assert.match(links.unresolved[0], /doc\/x/);
});
