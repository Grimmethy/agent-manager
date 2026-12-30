'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { config, oldCallers, card, check, answer } = require('./wikilink-card.js');
// The counts file of this machine is never read by these tests.
process.env.WIKI_INDEX_STATE_DIR = path.join(os.tmpdir(), `wikilink-card-none-${process.pid}`);

const BIN = process.env.WIKILINK_BIN;

// A stand-in command: it logs its arguments and answers what the test queued for that command word.
function world(t, answers = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wikilink-card-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const log = path.join(dir, 'calls.jsonl');
  const bin = path.join(dir, 'wikilink');
  fs.writeFileSync(path.join(dir, 'answers.json'), JSON.stringify(answers));
  fs.writeFileSync(bin, `#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n');
const answers = JSON.parse(fs.readFileSync(${JSON.stringify(path.join(dir, 'answers.json'))}, 'utf8'));
const word = args.find((a) => ['card', 'registry-build', 'validate', 'propose', 'approve', 'change'].includes(a));
const out = answers[word] === undefined ? { ok: true } : answers[word];
process.stdout.write(typeof out === 'string' ? out : JSON.stringify(out));
process.exit(out && out.ok === false ? 1 : 0);
`, { mode: 0o755 });
  const repo = path.join(dir, 'repo-a');
  fs.mkdirSync(path.join(repo, 'docs', 'agents'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'docs', 'agents', 'codebase-map.md'), '# Map\n');
  const cfg = config({ WIKILINK_BIN: bin, WIKILINK_STATE_DIR: path.join(dir, 'state'), WIKILINK_MAP_REPO: repo, WIKILINK_SKILLS_DIR: path.join(dir, 'skills-src'), WIKI_INDEX_STATE_DIR: path.join(dir, 'wiki-index-state') });
  const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse) : []);
  return { dir, repo, cfg, calls };
}

test('settings come from the environment, and the maps default to this repo', () => {
  const d = config({});
  assert.strictEqual(d.bin, '');
  assert.strictEqual(d.state, path.join(os.homedir(), '.local', 'state', 'agent-manager', 'wikilink'));
  assert.strictEqual(d.registry, path.join(d.state, 'registry.txt'));
  assert.strictEqual(d.repo, path.resolve(__dirname, '..'));
  assert.strictEqual(d.skillsFrom, path.join(os.homedir(), '.claude', 'skills'));
  const c = config({ WIKILINK_BIN: '/b', WIKILINK_STATE_DIR: '/s', WIKILINK_REGISTRY: '/r.txt', WIKILINK_MAP_REPO: '/x', WIKILINK_SKILLS_DIR: '/k' });
  assert.deepStrictEqual([c.bin, c.records, c.registry, c.repo, c.skillsFrom], ['/b', '/s/records', '/r.txt', '/x', '/k']);
});

test('without the command set or runnable the card says why', (t) => {
  assert.match(card(config({})).detail, /WIKILINK_BIN is not set/);
  assert.match(check(config({})).detail, /WIKILINK_BIN is not set/);
  const untouched = fs.mkdtempSync(path.join(os.tmpdir(), 'wikilink-unset-'));
  t.after(() => fs.rmSync(untouched, { recursive: true, force: true }));
  check(config({ WIKILINK_STATE_DIR: untouched }));
  assert.deepStrictEqual(fs.readdirSync(untouched), [], 'nothing is rebuilt when the command is not set up');
  assert.match(card(config({ WIKILINK_BIN: '/nonexistent/wikilink' })).detail, /cannot run \/nonexistent\/wikilink/);
  const w = world(t, { card: 'not json' });
  assert.deepStrictEqual(card(w.cfg), { ok: false, detail: 'not json' });
});

test('old link callers are the files that still hold the old pattern', (t) => {
  const w = world(t);
  assert.deepStrictEqual(oldCallers(w.repo), []);
  fs.mkdirSync(path.join(w.repo, 'python'));
  fs.writeFileSync(path.join(w.repo, 'python', 'build_note_graph.py'), 'WIKILINK_RE = 1\n');
  fs.mkdirSync(path.join(w.repo, 'wiki-kb', 'src'), { recursive: true });
  fs.writeFileSync(path.join(w.repo, 'wiki-kb', 'src', 'wikilinks.js'), '// moved\n');
  assert.deepStrictEqual(oldCallers(w.repo), ['note-graph builder']);
});

test('check copies the map, leaves empty pages for its targets, validates, and proposes when no batch waits', (t) => {
  const w = world(t, { card: { ok: true, batch: null }, validate: { ok: true, links: 3, counts: { dangling: 1 } } });
  fs.writeFileSync(path.join(w.repo, 'docs', 'agents', 'other.md'), 'text with [[doc/x]]\n');
  fs.writeFileSync(path.join(w.repo, 'docs', 'agents', 'data.json'), '{}');
  fs.mkdirSync(path.join(w.dir, 'elsewhere'));
  fs.writeFileSync(path.join(w.dir, 'elsewhere', 'SKILL.md'), 'skill text');
  fs.mkdirSync(path.join(w.dir, 'skills-src', '.git'), { recursive: true });
  fs.writeFileSync(path.join(w.dir, 'skills-src', '.git', 'x.md'), 'hidden');
  fs.symlinkSync(path.join(w.dir, 'elsewhere'), path.join(w.dir, 'skills-src', 'linked'));
  fs.symlinkSync(path.join(w.dir, 'skills-src'), path.join(w.dir, 'elsewhere', 'loop'));
  fs.mkdirSync(w.cfg.docs, { recursive: true });
  fs.writeFileSync(path.join(w.cfg.docs, 'gone.md'), '');
  const out = check(w.cfg, { callers: ['a', 'b'] });
  assert.deepStrictEqual(out, { ok: true, links: 3, counts: { dangling: 1 }, missing: [] });
  assert.deepStrictEqual(fs.readdirSync(w.cfg.docs), ['agents'], 'a removed page is not left behind');
  assert.deepStrictEqual(fs.readdirSync(path.join(w.cfg.docs, 'agents')).sort(), ['codebase-map.md', 'other.md']);
  assert.strictEqual(fs.readFileSync(path.join(w.cfg.docs, 'agents', 'codebase-map.md'), 'utf8'), '# Map\n');
  assert.strictEqual(fs.readFileSync(path.join(w.cfg.docs, 'agents', 'other.md'), 'utf8'), '');
  assert.strictEqual(fs.readFileSync(path.join(w.cfg.skills, 'linked', 'SKILL.md'), 'utf8'), '');
  assert.ok(!fs.existsSync(path.join(w.cfg.skills, '.git')));
  assert.ok(!fs.existsSync(path.join(w.cfg.skills, 'linked', 'loop')), 'a link back up is not followed round and round');
  const calls = w.calls();
  assert.deepStrictEqual(calls.map((c) => c[c.length - 1]), ['registry-build', 'validate', 'card', 'propose']);
  assert.ok(!calls[0].includes('--registry'), 'no earlier registry on the first run');
  for (const c of calls) assert.ok(c.includes(`doc=${w.cfg.docs}`) && c.includes(`skill=${w.cfg.skills}`));
  for (const c of [calls[1], calls[3]]) {
    assert.strictEqual(c[c.indexOf('--records') + 1], w.cfg.records);
    assert.strictEqual(c[c.indexOf('--ledger') + 1], w.cfg.ledger);
    assert.strictEqual(c[c.indexOf('--old-callers') + 1], 'a,b');
  }
});

test('the card shows the map folder only, under its own name', (t) => {
  const w = world(t, { card: { ok: true, folders: [{ folder: 'doc:docs', state: 'never' }, { folder: 'skill:skills', state: 'checked' }], callers: [], batch: null } });
  assert.deepStrictEqual(card(w.cfg).folders, [{ folder: 'Codebase map', state: 'never' }]);
  assert.strictEqual(card(w.cfg).batch, null);
  const waiting = world(t, { card: { ok: true, folders: [], callers: [], batch: { id: 'b1', folder: 'doc:docs' } } });
  assert.deepStrictEqual(card(waiting.cfg).batch, { id: 'b1', folder: 'Codebase map' });
});

test('a waiting batch is not proposed over, and an earlier registry is handed back to the build', (t) => {
  const w = world(t, { card: { ok: true, batch: { id: 'b1' } } });
  fs.mkdirSync(w.cfg.state, { recursive: true });
  fs.writeFileSync(w.cfg.registry, '');
  assert.strictEqual(check(w.cfg, { callers: [] }).ok, true);
  const calls = w.calls();
  assert.ok(calls[0].includes('--registry'));
  assert.ok(!calls.some((c) => c.includes('propose')));
});

test('a failed run or a record that could not be written is not reported as done', (t) => {
  const bad = world(t, { validate: { ok: false, error: 'registry-invalid', detail: 'line 1' } });
  assert.deepStrictEqual(check(bad.cfg, { callers: [] }), { ok: false, detail: 'line 1', missing: [] });
  const build = world(t, { 'registry-build': { ok: false, detail: 'no write' } });
  assert.strictEqual(check(build.cfg, { callers: [] }).detail, 'no write');
  assert.ok(build.calls().some((c) => c.includes('validate')), 'validate still runs, so the card learns of it');
  const full = world(t, { card: { ok: true, batch: null }, propose: { ok: true, record_errors: ['doc:maps: full'] } });
  assert.match(check(full.cfg, { callers: [] }).detail, /could not be written: doc:maps: full/);
});

test('a repo with no map loses its old copy, is named, and the run marks it unchecked', (t) => {
  const w = world(t, { card: { ok: true, batch: {} } });
  check(w.cfg, { callers: [] });
  fs.rmSync(path.join(w.repo, 'docs', 'agents', 'codebase-map.md'));
  const before = w.calls().length;
  const out = check(w.cfg, { callers: [] });
  assert.deepStrictEqual([out.ok, out.missing], [false, [w.repo]]);
  assert.match(out.detail, /no readable docs.agents.codebase-map\.md/);
  assert.ok(!fs.existsSync(path.join(w.cfg.docs, 'agents', 'codebase-map.md')));
  const [mark, ...rest] = w.calls().slice(before);
  assert.strictEqual(rest.length, 0);
  assert.strictEqual(mark[mark.indexOf('--registry') + 1], path.join(w.cfg.state, 'no-map'));
  assert.strictEqual(mark[mark.length - 1], 'validate');
});

test('approve and change go to the command; anything else never reaches it', (t) => {
  const w = world(t, { change: { ok: false, error: 'batch-missing', detail: 'no batch b2' } });
  assert.strictEqual(answer({ id: 'b1', action: 'approve', note: 'ignored' }, w.cfg).ok, true);
  assert.strictEqual(answer({ id: 'b2', action: 'change', note: '  use the\nother  ' }, w.cfg).detail, 'no batch b2');
  const [approve, change] = w.calls();
  assert.deepStrictEqual(approve.slice(-3), ['--batch', 'b1', 'approve']);
  assert.deepStrictEqual(change.slice(-5), ['--batch', 'b2', '--note', 'use the other', 'change']);
  assert.strictEqual(approve[approve.indexOf('--records') + 1], w.cfg.records);
  for (const bad of [{ id: 'b1', action: 'apply' }, { id: '--copy-root', action: 'approve ' }, { id: 'a b', action: 'approve' }, { action: 'approve' }]) {
    assert.strictEqual(answer(bad, w.cfg).ok, false);
  }
  assert.strictEqual(w.calls().length, 2);
});

test('the command line answers one JSON line and says so in its exit code', () => {
  const env = { ...process.env, WIKILINK_BIN: '' };
  const done = spawnSync(process.execPath, [path.join(__dirname, 'wikilink-card.js'), 'card'], { env, encoding: 'utf8' });
  assert.strictEqual(done.status, 1);
  assert.strictEqual(JSON.parse(done.stdout).ok, false);
  const bad = spawnSync(process.execPath, [path.join(__dirname, 'wikilink-card.js'), 'answer'], { env, input: 'nope', encoding: 'utf8' });
  assert.match(JSON.parse(bad.stdout).detail, /JSON object/);
});

test('a card load checks again only when the map or the set of pages changed', (t) => {
  const w = world(t, { card: { ok: true, folders: [], callers: [], batch: {} } });
  const checks = () => w.calls().filter((c) => c.includes('validate')).length;
  card(w.cfg);
  card(w.cfg);
  assert.strictEqual(checks(), 1);
  fs.writeFileSync(path.join(w.repo, 'docs', 'agents', 'new.md'), 'x');
  card(w.cfg);
  assert.strictEqual(checks(), 2);
  fs.writeFileSync(path.join(w.repo, 'docs', 'agents', 'new.md'), 'edited text, same pages');
  card(w.cfg);
  assert.strictEqual(checks(), 2);
  fs.mkdirSync(path.join(w.dir, 'skills-src', 's'), { recursive: true });
  fs.writeFileSync(path.join(w.dir, 'skills-src', 's', 'SKILL.md'), 'x');
  card(w.cfg);
  assert.strictEqual(checks(), 3);
  fs.appendFileSync(path.join(w.repo, 'docs', 'agents', 'codebase-map.md'), 'more\n');
  card(w.cfg);
  assert.strictEqual(checks(), 4);
  fs.appendFileSync(w.cfg.bin, '\n// rebuilt\n');
  card(w.cfg);
  assert.strictEqual(checks(), 5);
});

test('a check that did not finish is run again by the next card load', (t) => {
  const w = world(t, { validate: { ok: false, detail: 'x' }, card: { ok: true, folders: [], callers: [], batch: null } });
  assert.strictEqual(card(w.cfg).ok, true);
  card(w.cfg);
  assert.strictEqual(w.calls().filter((c) => c.includes('validate')).length, 2);
});

test('with the real command: check, then the card counts the map', { skip: BIN ? false : 'WIKILINK_BIN is not set (path of the built wikilink command), so the real command cannot be run here' }, (t) => {
  const w = world(t);
  const cfg = { ...w.cfg, bin: BIN };
  fs.writeFileSync(path.join(w.repo, 'docs', 'agents', 'codebase-map.md'), '# Map\n\n| a | [[doc/absent]] |\n| b | [[doc/agents/here]] [[skill/x]] |\n');
  fs.writeFileSync(path.join(w.repo, 'docs', 'agents', 'here.md'), '# Here [[doc/nothing]]\n');
  fs.mkdirSync(path.join(w.dir, 'skills-src', 'x'), { recursive: true });
  fs.writeFileSync(path.join(w.dir, 'skills-src', 'x', 'SKILL.md'), 'x');
  assert.strictEqual(check(cfg, { callers: ['note-graph builder'] }).ok, true);
  const now = card(cfg);
  assert.deepStrictEqual([now.folders.length, now.folders[0].state, now.folders[0].dangling, now.callers], [1, 'checked', 1, ['note-graph builder']]);
  fs.rmSync(path.join(w.repo, 'docs', 'agents', 'codebase-map.md'));
  assert.strictEqual(check(cfg, { callers: [] }).ok, false);
  assert.strictEqual(card(cfg).folders[0].state, 'unchecked');
});

test('the card carries the stored counts per repo, without file lists; unreadable counts are said', (t) => {
  const w = world(t, { card: { ok: true, folders: [], callers: [], batch: null } });
  const state = path.join(w.dir, 'index-state');
  const cfg = { ...w.cfg, reach: path.join(state, 'reach.json') };
  assert.deepStrictEqual(card(cfg).repos, []);
  fs.mkdirSync(state);
  const checked = { state: 'checked', files: 3, reachable: 2, islands: 1, brokenLinks: ['doc/x'], missingDescriptions: 0, since: 'T1' };
  fs.writeFileSync(cfg.reach, JSON.stringify({ repos: {
    b: { ...checked, repoRoot: '/somewhere', islandPaths: ['secret.txt'] },
    a: { state: 'unchecked', reason: 'no command', since: 'T2' },
  } }));
  assert.deepStrictEqual(card(cfg).repos, [{ name: 'a', state: 'unchecked', since: 'T2', reason: 'no command' }, { name: 'b', ...checked }]);
  fs.writeFileSync(cfg.reach, '{half');
  const [only] = card(cfg).repos;
  assert.deepStrictEqual([only.name, only.state], ['all repos', 'unchecked']);
  assert.ok(Date.parse(only.since));
  assert.match(only.reason, /cannot be read/);
});

test('the card lists repos without a map and failing maps from the recorded status, and says unknown with the reason', (t) => {
  const w = world(t, { card: { ok: true, folders: [], callers: [], batch: null } });
  const cfg = { ...w.cfg, maps: path.join(w.dir, 'map-status.json') };
  assert.match(card(cfg).maps.reason, /no map status has been recorded/);
  const failures = { files: ['a -> a'], ranges: [], links: [] };
  fs.writeFileSync(cfg.maps, JSON.stringify({ at: 'T3', repos: [
    { name: 'a', state: 'read', hasMap: false, missingSince: 'T1' },
    { name: 'b', state: 'read', hasMap: true, failures },
    { name: 'c', state: 'read', hasMap: true, failures: { files: [], ranges: [], links: [] }, linksUnchecked: 'no command' },
    { name: 'd', state: 'unreadable', reason: 'gone' }, { name: 'e', state: 'copy' },
  ] }));
  assert.deepStrictEqual(card(cfg).maps, { state: 'known', at: 'T3', missing: [{ name: 'a', since: 'T1' }], failing: [{ name: 'b', ...failures }],
    unchecked: [{ name: 'c', reason: 'no command' }, { name: 'd', reason: 'gone' }] });
  fs.writeFileSync(cfg.maps, '{half');
  assert.match(card(cfg).maps.reason, /cannot be read/);
});

test('the counts file is the one the reach count writes', () => {
  assert.strictEqual(config({ WIKI_INDEX_STATE_DIR: '/s/i' }).reach, '/s/i/reach.json');
});

test('the card lists the skipped copies from the refresh store, one per skipped result', (t) => {
  const w = world(t, { card: { ok: true, folders: [], callers: [], batch: null } });
  const store = path.join(w.dir, 'wiki-index-state');
  fs.mkdirSync(store, { recursive: true });
  fs.writeFileSync(path.join(store, 'node-refresh-skipped.json'), JSON.stringify({
    n1: { a: { status: 'skipped', reason: 'clone is dirty' }, b: { status: 'ok', reason: '' } },
    n2: { c: { status: 'skipped', reason: 'no clone here' }, d: { status: 'failed', reason: 'pull failed' } },
  }));
  assert.deepStrictEqual(card(w.cfg).skipped, [
    { nodeId: 'n1', repo: 'a', reason: 'clone is dirty' },
    { nodeId: 'n2', repo: 'c', reason: 'no clone here' },
  ]);
});

test('a missing or unreadable refresh store gives no skipped copies and does not throw', (t) => {
  const w = world(t, { card: { ok: true, folders: [], callers: [], batch: null } });
  assert.deepStrictEqual(card(w.cfg).skipped, []);
  const store = path.join(w.dir, 'wiki-index-state');
  fs.mkdirSync(path.join(store, 'node-refresh-skipped.json'), { recursive: true });
  assert.deepStrictEqual(card(w.cfg).skipped, []);
});

test('with no skipped copies the card has none, and its other fields are the same as before', (t) => {
  const w = world(t, { card: { ok: true, folders: [], callers: [], batch: null } });
  const out = card(w.cfg);
  assert.deepStrictEqual(out.skipped, []);
  const { skipped, ...rest } = out;
  assert.deepStrictEqual([rest.ok, rest.folders, rest.callers, rest.batch], [true, [], [], null]);
  assert.ok(Array.isArray(rest.repos));
  assert.strictEqual(typeof rest.maps, 'object');
});

test('every skipped copy of several nodes reaches the card, in store order, none dropped', (t) => {
  const w = world(t, { card: { ok: true, folders: [], callers: [], batch: null } });
  const store = path.join(w.dir, 'wiki-index-state');
  fs.mkdirSync(store, { recursive: true });
  fs.writeFileSync(path.join(store, 'node-refresh-skipped.json'), JSON.stringify({
    n1: { a: { status: 'skipped', reason: 'r1' } },
    n2: { b: { status: 'skipped', reason: 'r2' } },
    n3: { c: { status: 'skipped', reason: 'r3' }, d: { status: 'skipped', reason: 'r4' } },
  }));
  assert.deepStrictEqual(card(w.cfg).skipped, [
    { nodeId: 'n1', repo: 'a', reason: 'r1' },
    { nodeId: 'n2', repo: 'b', reason: 'r2' },
    { nodeId: 'n3', repo: 'c', reason: 'r3' },
    { nodeId: 'n3', repo: 'd', reason: 'r4' },
  ]);
});

test('a skipped copy in the refresh store reaches the card with its node, repo and reason', (t) => {
  const w = world(t, { card: { ok: true, folders: [], callers: [], batch: null } });
  const store = path.join(w.dir, 'wiki-index-state');
  fs.mkdirSync(store, { recursive: true });
  fs.writeFileSync(path.join(store, 'node-refresh-skipped.json'), JSON.stringify({ n1: { a: { status: 'skipped', reason: 'clone is dirty' } } }));
  assert.deepStrictEqual(card(w.cfg).skipped, [{ nodeId: 'n1', repo: 'a', reason: 'clone is dirty' }]);
});
