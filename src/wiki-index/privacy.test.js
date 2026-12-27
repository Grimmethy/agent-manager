'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { privacyHits, checkerPath } = require('./privacy.js');
const { generateRepoIndex, WITHHELD } = require('./generate.js');
const { publishPages } = require('./publish.js');
const { runOnMerge } = require('./on-merge.js');
const { tempDir, git, makeRepo, fakeWikilink, fakeChecker } = require('./fixture.js');

function world(t) {
  const dir = tempDir(t, 'privacy');
  const origin = path.join(dir, 'origin.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  const repo = makeRepo(path.join(dir, 'sample'), { 'a.js': 'a\n', 'b.js': 'b\n' });
  git(repo, 'config', 'user.name', 't');
  git(repo, 'config', 'user.email', 't@example.invalid');
  git(repo, 'remote', 'add', 'origin', origin);
  git(repo, 'push', '-q', 'origin', 'main');
  git(repo, 'fetch', '-q', 'origin');
  const env = { WIKI_INDEX_STATE_DIR: path.join(dir, 'state'), AGENT_MANAGER_PIPELINE_DIR: '/unused', WIKILINK_BIN: fakeWikilink(dir), ...fakeChecker(dir) };
  // The brackets are dropped when a line is shown, so the word is only whole on the page.
  const call = async (opts) => ({ response: /File: a\.js/.test(opts.prompt) ? 'Talks to PRIVATE[[WORD today.' : 'Does a thing.' });
  return { dir, repo, env, call, pipelineDir: path.join(dir, 'pipeline') };
}
const heads = (w) => git(w.repo, 'ls-remote', '--heads', 'origin').trim().split('\n').length;

test('a description that fails the check is replaced, counted and logged; the stored line is kept', async (t) => {
  const w = world(t);
  const out = await generateRepoIndex(w.repo, { env: w.env, call: w.call });
  const text = out.changed.map((c) => c.text).join('');
  assert.ok(!text.includes('PRIVATEWORD'), text);
  assert.ok(text.includes(`- \`a.js\` -- ${WITHHELD}`) && text.includes('- `b.js` -- Does a thing.'), text);
  assert.deepStrictEqual(out.neutralized, [{ path: 'a.js', categories: ['names'] }]);
  const row = await runOnMerge(w.repo, { env: w.env, call: w.call, repos: [{ name: 'sample', repoRoot: w.repo }] });
  assert.deepStrictEqual([row.neutralized, row.neutralizedFiles[0].path], [1, 'a.js']);
  assert.ok(!fs.readFileSync(path.join(w.env.WIKI_INDEX_STATE_DIR, 'on-merge.log'), 'utf8').includes('PRIVATEWORD'));
});

test('without a checker that runs, nothing is built and nothing is published', async (t) => {
  const w = world(t);
  const broken = path.join(w.dir, 'broken.py');
  fs.writeFileSync(broken, 'raise SystemExit(2)\n');
  for (const checker of [path.join(w.dir, 'none.py'), broken]) {
    const env = { ...w.env, WIKI_INDEX_PUSH_CHECK: checker };
    const out = await generateRepoIndex(w.repo, { env, call: w.call });
    assert.deepStrictEqual([out.ok, out.changed], [false, []]);
    assert.match(out.failed[0].reason, checker === broken ? /privacy check cannot run/ : /cannot run: no checker at/);
    const sent = publishPages(w.repo, [{ path: 'docs/index/sample.md', text: '# m\n' }], { env, pipelineDir: w.pipelineDir });
    assert.strictEqual(sent.ok, false);
    assert.match(sent.reason, /nothing is published: the privacy check cannot run/);
  }
  assert.strictEqual(heads(w), 1);
  assert.ok(!fs.existsSync(w.pipelineDir));
});

test('publishing refuses a page that still hits, and says where without the words', (t) => {
  const w = world(t);
  const pages = [{ path: 'docs/index/sample.md', text: '# m\n' }, { path: 'docs/index/sample-root.md', text: '# m\nhand text PRIVATEWORD\n' }];
  const sent = publishPages(w.repo, pages, { env: w.env, pipelineDir: w.pipelineDir });
  assert.strictEqual(sent.ok, false);
  assert.match(sent.reason, /1 hit\(s\): docs\/index\/sample-root\.md line 2 \[names\]$/);
  assert.ok(!sent.reason.includes('PRIVATEWORD'));
  assert.strictEqual(heads(w), 1);
  assert.ok(!fs.existsSync(w.pipelineDir));
});

const real = checkerPath();
test('the real push_check.py finds a private address and a name from the rules file', { skip: fs.existsSync(real) ? false : 'push_check.py is not on this machine' }, (t) => {
  const dir = tempDir(t, 'privacy-real');
  const rules = path.join(dir, 'rules.toml');
  fs.writeFileSync(rules, "[rules]\nprivate_ip = ['192\\.168\\.\\d+\\.\\d+']\n[names]\nclients = ['Zebulon']\n");
  const env = { WIKI_INDEX_PUSH_CHECK: real, PRIVACY_RULES_FILE: rules };
  const address = ['192', '168', '1', '9'].join('.');
  const out = privacyHits([`calls ${address}`, 'nothing here', 'for zebulon'], env);
  assert.deepStrictEqual(out.hits.map((h) => h.map((x) => x.category)), [['private_ip'], [], ['clients']]);
  assert.match(privacyHits(['x'], { ...env, PRIVACY_RULES_FILE: path.join(dir, 'none.toml') }).reason, /cannot run.*rules file not found/);
});
