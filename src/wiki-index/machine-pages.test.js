'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { walkMachine } = require('./machine-files.js');
const { buildMachinePages, writeMachinePages, pageName, MACHINE_PAGE } = require('./machine-pages.js');

// A fixture machine under a temp folder. Nothing outside the temp folder is read or written.
function fixture() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'machine-pages-test-'));
  const root = path.join(base, 'machine');
  const put = (rel, body) => {
    const p = path.join(root, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, body);
  };
  put('notes.md', 'hello');
  put('a/b/c/deep.txt', 'deep');
  put('a/b/readme.md', 'x');
  put('a/game/x.exe', 'binary');
  put('a/game/y.dll', 'binary2');
  put('a/game/sub/z.pak', 'pak');
  return { base, root };
}

async function walk(root) {
  const entries = [];
  for await (const e of walkMachine({ roots: [root], repoRoots: [], priority: false })) entries.push(e);
  return entries;
}

// Page names that a machine page or folder page links to (markdown links ending in .md).
function linksOf(content) {
  return [...content.matchAll(/\]\(([^()\s]+\.md)\)/g)].map((m) => m[1]);
}

// Names of every page reachable by following links from the machine page.
function reachableFrom(model) {
  const byName = new Map(model.pages.map((p) => [p.name, p.content]));
  byName.set(model.machineName, model.renderMachine());
  const seen = new Set([model.machineName]);
  const queue = [model.machineName];
  while (queue.length) {
    const cur = queue.shift();
    for (const next of linksOf(byName.get(cur))) {
      if (!seen.has(next) && byName.has(next)) {
        seen.add(next);
        queue.push(next);
      }
    }
  }
  return seen;
}

test('every folder page is reachable from the machine page by following links', async () => {
  const { base, root } = fixture();
  try {
    const model = buildMachinePages(await walk(root));
    const seen = reachableFrom(model);
    for (const p of model.pages) {
      assert.ok(seen.has(p.name), `not reachable from the machine page: ${p.folder}`);
    }
    assert.equal(model.unreachable.length, 0);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('a bulk folder is one row with its file count and total size, and still lists its sub folders', async () => {
  const { base, root } = fixture();
  try {
    const model = buildMachinePages(await walk(root));
    const gameDir = path.join(root, 'a', 'game');
    const game = model.pages.find((p) => p.folder === gameDir);
    assert.ok(game, 'no page for the game folder');
    const rows = game.content.split('\n').filter((l) => l.startsWith('| ') && !l.startsWith('| Rows') && !l.startsWith('| ---'));
    assert.equal(rows.length, 1, `expected one row, got: ${rows.join(' / ')}`);
    assert.match(rows[0], /^\| 2 files, bulk/);
    assert.match(rows[0], /\| 13 bytes \|/);
    assert.ok(!game.content.includes('x.exe'), 'bulk folder must not list its files');
    const sub = path.join(gameDir, 'sub');
    assert.ok(game.content.includes(`[sub](${pageName(sub)})`), 'bulk folder must still link its sub folder');
    assert.ok(model.pages.some((p) => p.folder === sub), 'sub folder has a page');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('a page that cannot be written keeps its old file and the machine page says since when', async () => {
  const { base, root } = fixture();
  try {
    const state = path.join(base, 'state');
    const first = await writeMachinePages(state, buildMachinePages(await walk(root)));
    assert.equal(first.failures.length, 0);

    const failFolder = path.join(root, 'a', 'b');
    const failName = pageName(failFolder);
    const before = fs.readFileSync(path.join(state, failName));

    // Change the folder so a new write would differ from the old bytes.
    fs.writeFileSync(path.join(failFolder, 'new.txt'), 'n');
    const model2 = buildMachinePages(await walk(root));

    const writes = [];
    const second = await writeMachinePages(state, model2, {
      writeFile: async (file, content) => {
        writes.push(file);
        if (path.basename(file).startsWith(failName)) {
          throw Object.assign(new Error('injected write failure'), { code: 'ENOSPC' });
        }
        return fs.promises.writeFile(file, content);
      },
    });

    assert.equal(second.failures.length, 1);
    assert.equal(second.failures[0].folder, failFolder);
    assert.deepEqual(fs.readFileSync(path.join(state, failName)), before, 'prior page bytes changed');

    const machine = fs.readFileSync(path.join(state, MACHINE_PAGE), 'utf8');
    assert.match(machine, /kept from \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);

    const root2 = path.resolve(state);
    for (const f of writes) {
      assert.ok(path.resolve(f).startsWith(root2 + path.sep), `write outside the state folder: ${f}`);
    }
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('every written path resolves under the state directory it was given', async () => {
  const { base, root } = fixture();
  try {
    const state = path.join(base, 'state');
    const writes = [];
    const result = await writeMachinePages(state, buildMachinePages(await walk(root)), {
      writeFile: async (file, content) => {
        writes.push(file);
        return fs.promises.writeFile(file, content);
      },
    });
    assert.equal(result.failures.length, 0);
    assert.ok(writes.length > 0);
    for (const f of writes) {
      assert.ok(path.resolve(f).startsWith(path.resolve(state) + path.sep), `outside state: ${f}`);
    }
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
