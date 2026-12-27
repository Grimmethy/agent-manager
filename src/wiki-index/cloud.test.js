'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { describeFiles, EXCERPT_CHARS } = require('./describe.js');
const { statedPublic, findGateway, callGateway } = require('./cloud.js');
const { listFiles } = require('./files.js');
const { tempDir, git, put, makeRepo } = require('./fixture.js');

// A repo whose origin/main holds pub.js; local.js is committed but not pushed.
function world(t, listed = true) {
  const dir = tempDir(t, 'cloud');
  const repo = makeRepo(path.join(dir, 'repo'), { 'pub.js': 'PUBLISHED' });
  git(repo, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  put(repo, { 'local.js': 'UNPUSHED' });
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'more');
  const config = path.join(dir, 'wiki-index.json');
  if (listed) fs.writeFileSync(config, JSON.stringify({ publicRepos: [repo] }));
  const lanes = path.join(dir, 'lanes.json');
  fs.writeFileSync(lanes, JSON.stringify([
    { gpu: 'cloud', provider: 'cloud', ollamaUrl: 'http://127.0.0.1:1111', model: 'claude-sonnet-5-5' },
    { gpu: 'cloud2', provider: 'cloud', ollamaUrl: 'http://127.0.0.1:2222', model: 'claude-haiku-5-5' },
  ]));
  const env = { AGENT_MANAGER_PIPELINE_DIR: '/unused', WIKI_INDEX_CONFIG: config, AGENT_MANAGER_LANES_PATH: lanes };
  const sent = [];
  const local = [];
  const options = {
    repoRoot: repo,
    env,
    call: async (o) => {
      local.push(o.prompt);
      // Two local files are one batch call; answer it the way the batch prompt asks.
      const ids = [...o.prompt.matchAll(/ id (\d+) file: /g)].map((m) => Number(m[1]));
      return { response: ids.length ? ids.map((id) => JSON.stringify({ id, d: 'Local line.' })).join('\n') : 'Local line.' };
    },
    cloudGet: async () => ({ ok: true, model: 'claude-haiku-5-5' }),
    cloudPost: async (url, body) => { sent.push({ url, body }); return { model: 'claude-haiku-5-5', response: 'Cloud line.' }; },
  };
  return { dir, repo, config, env, sent, local, options, files: () => listFiles(repo).files };
}
const linesOf = (out) => Object.fromEntries(Object.entries(out.lines).map(([p, v]) => [p, v.line]));

test('a repo stated public sends only published content to Haiku; the rest stays local', async (t) => {
  const w = world(t);
  const out = await describeFiles(w.files(), {}, w.options);
  assert.deepStrictEqual(linesOf(out), { 'local.js': 'Local line.', 'pub.js': 'Cloud line.' });
  assert.strictEqual(w.sent.length, 1);
  assert.strictEqual(w.sent[0].url, 'http://127.0.0.1:2222/api/generate');
  assert.ok(w.sent[0].body.prompt.includes('PUBLISHED') && !w.sent[0].body.prompt.includes('UNPUSHED'));
  assert.strictEqual(w.local.length, 1);
});

test('the text sent is the published blob, not the working tree, cut to the excerpt', async (t) => {
  const w = world(t);
  const files = w.files();
  put(w.repo, { 'pub.js': 'EDITED' });
  await describeFiles(files, {}, w.options);
  assert.ok(w.sent[0].body.prompt.includes('PUBLISHED') && !w.sent[0].body.prompt.includes('EDITED'));
  put(w.repo, { 'pub.js': 'y'.repeat(EXCERPT_CHARS + 9) });
  git(w.repo, 'commit', '-q', '-am', 'long');
  git(w.repo, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  w.sent.length = 0;
  await describeFiles(w.files().filter((f) => f.path === 'pub.js'), {}, w.options);
  assert.ok(w.sent[0].body.prompt.includes('y'.repeat(EXCERPT_CHARS)) && !w.sent[0].body.prompt.includes('y'.repeat(EXCERPT_CHARS + 1)));
});

test('default is local: no config, a broken one, another folder, or no remote branch', async (t) => {
  for (const config of [null, 'not json', JSON.stringify({ publicRepos: ['/elsewhere', 'repo'] }), JSON.stringify({})]) {
    const w = world(t, false);
    if (config !== null) fs.writeFileSync(w.config, config);
    await describeFiles(w.files(), {}, w.options);
    assert.strictEqual(w.sent.length, 0, String(config));
    assert.strictEqual(w.local.length, 1, 'both local files in one batch call');
    assert.ok(w.local[0].includes('pub.js') && w.local[0].includes('local.js'));
  }
  const w = world(t);
  git(w.repo, 'update-ref', '-d', 'refs/remotes/origin/main');
  await describeFiles(w.files(), {}, w.options);
  assert.strictEqual(w.sent.length, 0);
  assert.strictEqual(statedPublic(w.repo, w.env), true);
});

test('a stopped run resumes: stored lines are not asked again', async (t) => {
  const w = world(t);
  const first = await describeFiles(w.files(), {}, w.options);
  w.sent.length = 0;
  w.local.length = 0;
  const again = await describeFiles(w.files(), first.lines, w.options);
  assert.deepStrictEqual([w.sent.length, w.local.length, again.asked], [0, 0, 0]);
  assert.deepStrictEqual(linesOf(again), linesOf(first));
});

test('no Haiku gateway: the public file is missing and is not sent anywhere else', async (t) => {
  for (const health of [{ ok: true, model: 'claude-opus-5-5' }, { ok: true, model: 'claude-haiku-5-5', planLimit: {} }, { ok: false, model: 'claude-haiku-5-5' }]) {
    const w = world(t);
    const out = await describeFiles(w.files(), {}, { ...w.options, cloudGet: async () => health });
    assert.strictEqual(w.sent.length, 0);
    assert.deepStrictEqual(out.missing.map((m) => [m.path, m.reason]), [['pub.js', 'no Haiku cloud gateway answers']]);
    assert.strictEqual(w.local.length, 1);
  }
});

test('a refusing gateway is asked once, and local files are still described', async (t) => {
  const w = world(t);
  put(w.repo, { 'pub2.js': 'two' });
  git(w.repo, 'add', '-A');
  git(w.repo, 'commit', '-q', '-m', 'two');
  git(w.repo, 'update-ref', 'refs/remotes/origin/main', 'HEAD~0');
  put(w.repo, { 'z.js': 'late' });
  git(w.repo, 'add', '-A');
  git(w.repo, 'commit', '-q', '-m', 'late');
  let asked = 0;
  const out = await describeFiles(w.files(), {}, { ...w.options, cloudPost: async () => { asked += 1; throw new Error('Ollama HTTP 429: hourly token budget reached'); } });
  assert.strictEqual(asked, 1);
  assert.strictEqual(out.missing.length, 3);
  assert.strictEqual(linesOf(out)['z.js'], 'Local line.');
});

test('a local refusal does not stop the public files', async (t) => {
  const w = world(t);
  const out = await describeFiles(w.files(), {}, { ...w.options, env: { ...w.env, OLLAMA_URL: 'https://api.example.com' } });
  assert.strictEqual(out.ok, false);
  assert.strictEqual(w.local.length, 0);
  assert.deepStrictEqual(linesOf(out), { 'local.js': undefined, 'pub.js': 'Cloud line.' });
});

test('an answer from another model is refused, and the gateway is taken from the lanes registry', async (t) => {
  const w = world(t);
  assert.deepStrictEqual(await findGateway(w.env, w.options.cloudGet), { url: 'http://127.0.0.1:2222', model: 'claude-haiku-5-5' });
  await assert.rejects(callGateway({ url: 'http://x', model: 'claude-haiku-5-5' }, { prompt: 'p' }, async () => ({ model: 'claude-opus-5-5', response: 'x' })), /not Haiku/);
});
