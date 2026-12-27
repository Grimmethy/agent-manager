'use strict';
require('../test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// Tests for the feature_search task (src/search/feature-search.js). Every live dependency is stubbed:
// gh (execGh), fetch, the model (callModel), sleep and the clock. No network, no model, no GPU arbiter.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const fsearch = require('./feature-search');
const { runFeatureSearch, isPermissiveLicense, applyLicenseRule, extractChecklistItems, parseQueries } = fsearch;
const { parseCodeOutput } = require('./adapters/github-code');
const { parseArgs } = require('../../scripts/feature-search.js');

const SLUG = 'demo-feature';
const NOW = Date.parse('2026-12-05T03:04:05Z');

function makeFeature({ request = '# Demo feature: queue a search\n\nrepo: agent-manager\n', plan = 'plan text\n', checklist } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'feature-search-'));
  const dir = path.join(root, 'features', SLUG);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'request.md'), request);
  fs.writeFileSync(path.join(dir, 'plan.md'), plan);
  fs.writeFileSync(path.join(dir, 'checklist.md'), checklist || [
    '# Checklist: demo',
    '',
    '- [x] FF-1 First piece: a pacing core',
    '  WANTED: pace gh calls.',
    '- [ ] FF-2 Second piece: label results with zebra-stripes',
    '  WANTED: label every result.',
    '- [ ] FF-3 Third piece: write the walrus file',
    '  WANTED: write it.',
    '',
  ].join('\n'));
  const repos = path.join(root, 'repos');
  fs.mkdirSync(repos);
  const leads = path.join(root, 'INDEX.md');
  fs.writeFileSync(leads, '# Index\n\n| Project | Source | Description | Relevant to | Status |\n|---|---|---|---|---|\n');
  return { root, featuresRoot: path.join(root, 'features'), file: path.join(dir, 'prior-art.md'), repos, leads };
}

function repoJson(list) {
  return JSON.stringify(list.map((r) => ({
    name: r.name.split('/')[1],
    fullName: r.name,
    url: `https://github.com/${r.name}`,
    description: r.description || 'a repo',
    license: r.license === null ? null : { key: 'x', name: 'x', spdxId: r.license || 'MIT' },
    size: 120,
    stargazersCount: r.stars === undefined ? 10 : r.stars,
    updatedAt: '2026-11-01T00:00:00Z',
    pushedAt: r.pushedAt || '2026-10-30T12:00:00Z',
  })));
}

// gh stub: answers by the subcommand; `repos` maps a query text to a list (or an Error to throw).
function makeGh({ repos = {}, code = {}, login = 'owner-x', calls = [] } = {}) {
  return async (args) => {
    calls.push(args);
    if (args[0] === 'api' && args[1] === 'user') return `${login}\n`;
    if (args[0] === 'api' && /\/readme$/.test(args[1])) return 'README text of the repo';
    if (args[0] === 'api' && args[1].startsWith('repos/')) {
      return JSON.stringify({ stargazers_count: 7, license: { spdx_id: 'Apache-2.0' }, pushed_at: '2026-09-09T00:00:00Z', description: 'code repo', size: 5 });
    }
    if (args[0] === 'search' && args[1] === 'repos') {
      const r = repos[args[2]];
      if (r instanceof Error) throw r;
      if (typeof r === 'function') return r();
      return repoJson(r || []);
    }
    if (args[0] === 'search' && args[1] === 'code') {
      const r = code[args[2]];
      if (r instanceof Error) throw r;
      return JSON.stringify(r || []);
    }
    throw new Error(`unexpected gh call ${args.join(' ')}`);
  };
}

function noFetch() {
  return async (url) => {
    throw new Error(`unexpected fetch ${url}`);
  };
}

// Model stub: first call returns the queries, later calls label every result in the prompt with labelFor(name).
function makeModel({ queries, labelFor = () => ({ label: 'learn', reason: 'ideas only' }), prompts = [], throwOn = null }) {
  return async (prompt, meta) => {
    prompts.push({ prompt, meta });
    if (throwOn && meta.phase === throwOn) throw new Error(`model down in ${throwOn}`);
    if (meta.phase === 'queries') return typeof queries === 'string' ? queries : JSON.stringify({ queries });
    const labels = [];
    for (const m of prompt.matchAll(/^\[(\d+)\] (\S+) /gm)) {
      const l = labelFor(m[2]);
      if (l) labels.push({ i: Number(m[1]), name: m[2], ...l });
    }
    return JSON.stringify({ labels });
  };
}

function clock() {
  let t = NOW;
  const sleeps = [];
  return { now: () => t, sleep: async (ms) => { sleeps.push(ms); t += ms; }, sleeps };
}

function base(f, extra) {
  const c = clock();
  return { featuresRoot: f.featuresRoot, slug: SLUG, reposRoot: f.repos, leadsPath: f.leads, fetch: noFetch(), now: c.now, sleep: c.sleep, _clock: c, ...extra };
}

test('done: writes prior-art.md in the contract format, exactly', async () => {
  const f = makeFeature();
  const opts = base(f, {
    gh: makeGh({ repos: { 'job queue': [{ name: 'acme/queue', license: 'MIT', stars: 42 }] } }),
    callModel: makeModel({ queries: [{ source: 'github-repos', text: 'job queue' }], labelFor: () => ({ label: 'use', reason: 'does the | whole\nthing' }) }),
  });
  const r = await runFeatureSearch(opts);
  assert.equal(r.status, 'done');
  assert.equal(fs.readFileSync(f.file, 'utf8'), [
    'searched: 2026-12-05 status: done',
    '',
    'queries:',
    '- github-repos: job queue',
    '',
    'rows:',
    '- acme/queue https://github.com/acme/queue | label: use | license: MIT | stars: 42 | last commit: 2026-10-30 | reason: does the whole thing',
    '',
  ].join('\n'));
});

test('first line matches the overseer gate regex (date only, no time)', async () => {
  const f = makeFeature();
  await runFeatureSearch(base(f, { gh: makeGh(), callModel: makeModel({ queries: [{ source: 'github-repos', text: 'nothing here' }] }) }));
  const first = fs.readFileSync(f.file, 'utf8').split('\n')[0];
  assert.match(first, /^searched: (\d{4}-\d{2}-\d{2}) status: (done|failed|nothing-found)$/);
});

test('nothing-found: every query completed with zero results', async () => {
  const f = makeFeature();
  const r = await runFeatureSearch(base(f, { gh: makeGh(), callModel: makeModel({ queries: [{ source: 'github-repos', text: 'zzz' }, { source: 'github-code', text: 'qqq' }] }) }));
  assert.equal(r.status, 'nothing-found');
  assert.equal(fs.readFileSync(f.file, 'utf8'), [
    'searched: 2026-12-05 status: nothing-found',
    '',
    'queries:',
    '- github-repos: zzz',
    '- github-code: qqq',
    '',
    'rows:',
    '',
  ].join('\n'));
});

test('failed: a rate limit that never clears is retried, then written as failed (never nothing-found)', async () => {
  const f = makeFeature();
  const calls = [];
  const rl = new Error('Command failed: gh search repos\nAPI rate limit exceeded for user');
  const opts = base(f, {
    gh: makeGh({ repos: { 'job queue': rl, other: [] }, calls }),
    callModel: makeModel({ queries: [{ source: 'github-repos', text: 'job queue' }, { source: 'github-repos', text: 'other' }] }),
  });
  const r = await runFeatureSearch(opts);
  assert.equal(r.status, 'failed');
  const searches = calls.filter((a) => a[1] === 'repos' && a[2] === 'job queue');
  assert.equal(searches.length, 4, 'four attempts on a rate-limit answer');
  assert.ok(opts._clock.sleeps.includes(20000), 'waited before retrying');
  const text = fs.readFileSync(f.file, 'utf8');
  assert.equal(text.split('\n')[0], 'searched: 2026-12-05 status: failed');
  assert.match(text, /^- github-repos: job queue \(failed: gh search repos failed: Command failed: gh search repos API rate limit exceeded for user\)$/m);
  assert.match(text, /^- github-repos: other$/m);
});

test('retry: a rate-limit answer followed by results gives done', async () => {
  const f = makeFeature();
  let n = 0;
  const flaky = () => {
    n += 1;
    if (n === 1) throw new Error('HTTP 403: You have exceeded a secondary rate limit');
    return repoJson([{ name: 'acme/q2', license: 'Apache-2.0' }]);
  };
  const opts = base(f, { gh: makeGh({ repos: { flaky } }), callModel: makeModel({ queries: [{ source: 'github-repos', text: 'flaky' }] }) });
  const r = await runFeatureSearch(opts);
  assert.equal(n, 2);
  assert.equal(r.status, 'done');
  assert.ok(opts._clock.sleeps.includes(20000));
});

test('a non-rate-limit error is not retried and is failed', async () => {
  const f = makeFeature();
  const calls = [];
  const opts = base(f, { gh: makeGh({ repos: { bad: new Error('HTTP 422 validation failed') }, calls }), callModel: makeModel({ queries: [{ source: 'github-repos', text: 'bad' }] }) });
  const r = await runFeatureSearch(opts);
  assert.equal(r.status, 'failed');
  assert.equal(calls.filter((a) => a[1] === 'repos').length, 1);
});

test('failed: the model wrote no usable queries, or the model call threw', async () => {
  const f = makeFeature();
  let r = await runFeatureSearch(base(f, { gh: makeGh(), callModel: makeModel({ queries: 'not json at all' }) }));
  assert.equal(r.status, 'failed');
  assert.match(fs.readFileSync(f.file, 'utf8'), /^- model: query writing \(failed: the model wrote no usable queries after retry \(raw: not json at all\)\)$/m);
  r = await runFeatureSearch(base(f, { gh: makeGh(), callModel: makeModel({ queries: [], throwOn: 'queries' }) }));
  assert.equal(r.status, 'failed');
  assert.match(fs.readFileSync(f.file, 'utf8'), /\(failed: model down in queries\)$/m);
});

test('a result the model did not label stays unlabelled; the labelled ones are kept and the search is done', async () => {
  const f = makeFeature();
  const r = await runFeatureSearch(base(f, {
    gh: makeGh({ repos: { q: [{ name: 'acme/a' }, { name: 'acme/b' }] } }),
    callModel: makeModel({ queries: [{ source: 'github-repos', text: 'q' }], labelFor: (name) => (name === 'acme/a' ? { label: 'learn', reason: 'ok' } : null) }),
  }));
  assert.equal(r.status, 'done');
  const text = fs.readFileSync(f.file, 'utf8');
  assert.match(text, /^- model: labels: 1 of 2 result\(s\) not labelled, the model skipped them$/m);
  assert.doesNotMatch(text, /\(failed:/);
  assert.match(text, /^- acme\/a .*\| reason: ok$/m);
  assert.match(text, /^- acme\/b .*\| label: learn \|.*\| reason: not labelled$/m);
});

test('license rule: only MIT, Apache-2.0 and BSD may be use or adapt', () => {
  for (const lic of ['MIT', 'mit', 'MIT License', 'Apache-2.0', 'apache-2.0', 'Apache License 2.0', 'BSD-3-Clause', 'BSD-2-Clause', 'BSD']) {
    assert.equal(isPermissiveLicense(lic), true, lic);
  }
  for (const lic of ['GPL-3.0', 'AGPL-3.0', 'LGPL-2.1', 'NOASSERTION', 'other', '', null, 'ISC', 'MPL-2.0']) {
    assert.equal(isPermissiveLicense(lic), false, String(lic));
  }
  const row = (label, license) => ({ name: 'x', url: 'u', label, license, reason: 'r' });
  assert.equal(applyLicenseRule(row('use', 'GPL-3.0')).label, 'learn');
  assert.equal(applyLicenseRule(row('adapt', 'AGPL-3.0')).label, 'learn');
  assert.equal(applyLicenseRule(row('use', null)).label, 'learn');
  assert.equal(applyLicenseRule(row('use', null)).reason, 'r (license none: lowered from use to learn)');
  assert.equal(applyLicenseRule(row('use', 'MIT')).label, 'use');
  assert.equal(applyLicenseRule(row('adapt', 'Apache-2.0')).label, 'adapt');
  assert.equal(applyLicenseRule(row('adapt', 'BSD-3-Clause')).label, 'adapt');
  assert.equal(applyLicenseRule(row('ignore', 'GPL-3.0')).label, 'ignore');
});

test('license rule runs in code after the model: a GPL "use" is written as learn', async () => {
  const f = makeFeature();
  await runFeatureSearch(base(f, {
    gh: makeGh({ repos: { q: [{ name: 'acme/gpl', license: 'GPL-3.0' }, { name: 'acme/none', license: null }, { name: 'acme/mit', license: 'MIT' }] } }),
    callModel: makeModel({ queries: [{ source: 'github-repos', text: 'q' }], labelFor: () => ({ label: 'use', reason: 'fits' }) }),
  }));
  const text = fs.readFileSync(f.file, 'utf8');
  assert.match(text, /^- acme\/gpl \S+ \| label: learn \| license: GPL-3\.0 \|.*reason: fits \(license GPL-3\.0: lowered from use to learn\)$/m);
  assert.match(text, /^- acme\/none \S+ \| label: learn \| license: none \|/m);
  assert.match(text, /^- acme\/mit \S+ \| label: use \| license: MIT \|/m);
});

test('pacing: repository searches 2 s apart, code searches 6 s apart', async () => {
  const f = makeFeature();
  const opts = base(f, {
    gh: makeGh(),
    callModel: makeModel({ queries: [
      { source: 'github-repos', text: 'a1' }, { source: 'github-repos', text: 'a2' },
      { source: 'github-code', text: 'c1' }, { source: 'github-code', text: 'c2' }, { source: 'github-code', text: 'c3' },
    ] }),
  });
  // a clock that does not move between calls: every gap is a full pacing wait
  opts.now = () => NOW;
  await runFeatureSearch(opts);
  assert.deepEqual(opts._clock.sleeps, [2000, 6000, 6000]);
});

test('sources run in the owner order: own-repos, scouted, GitHub, npm, PyPI', () => {
  const q = parseQueries(JSON.stringify({ queries: [
    { source: 'npm', text: 'n' }, { source: 'github-code', text: 'c' }, { source: 'own-repos', text: 'o' },
    { source: 'pypi', text: 'p' }, { source: 'scouted', text: 's' }, { source: 'github-repos', text: 'r' },
    { source: 'bogus', text: 'x' }, { source: 'npm', text: '' }, { source: 'npm', text: 'n' },
  ] }));
  assert.deepEqual(q.map((x) => x.source), ['own-repos', 'scouted', 'github-repos', 'github-code', 'npm', 'pypi']);
});

test('own-repos uses gh --owner <logged-in account> plus local READMEs; scouted reads INDEX.md rows', async () => {
  const f = makeFeature();
  fs.mkdirSync(path.join(f.repos, 'mine'));
  fs.writeFileSync(path.join(f.repos, 'mine', 'README.md'), 'A Walrus queue runner for jobs');
  fs.mkdirSync(path.join(f.repos, 'other'));
  fs.writeFileSync(path.join(f.repos, 'other', 'README.md'), 'unrelated');
  fs.appendFileSync(f.leads, '| [walrus-lib](https://github.com/z/walrus-lib) | github | Walrus queue helpers (3 stars) | x -- y | lead |\n');
  const calls = [];
  await runFeatureSearch(base(f, {
    gh: makeGh({ calls, repos: { 'walrus queue': [{ name: 'owner-x/walrus' }] } }),
    callModel: makeModel({ queries: [{ source: 'own-repos', text: 'walrus queue' }, { source: 'scouted', text: 'walrus queue' }] }),
  }));
  const own = calls.find((a) => a[1] === 'repos');
  assert.deepEqual(own.slice(0, 5), ['search', 'repos', 'walrus queue', '--owner', 'owner-x']);
  const text = fs.readFileSync(f.file, 'utf8');
  assert.match(text, /^- owner-x\/walrus https:\/\/github.com\/owner-x\/walrus \|/m);
  assert.ok(text.includes(`- mine ${path.join(f.repos, 'mine')} |`));
  assert.ok(!text.includes('- other '));
  assert.match(text, /^- walrus-lib https:\/\/github.com\/z\/walrus-lib \| label: learn \| license: none \| stars: unknown \|/m);
});

test('github-code: gh prints repository as an object; rows get the repo license, stars and last push', async () => {
  assert.equal(parseCodeOutput(JSON.stringify([{ repository: { nameWithOwner: 'o/r', url: 'https://github.com/o/r' }, path: 'a.js', url: 'https://github.com/o/r/blob/x/a.js' }]))[0].repository, 'o/r');
  assert.equal(parseCodeOutput(JSON.stringify([{ repository: 'o/r', path: 'a.js', url: 'u' }]))[0].repository, 'o/r');
  const f = makeFeature();
  await runFeatureSearch(base(f, {
    gh: makeGh({ code: { runSource: [{ repository: { nameWithOwner: 'o/r' }, path: 'a.js', url: 'https://github.com/o/r/blob/x/a.js' }] } }),
    callModel: makeModel({ queries: [{ source: 'github-code', text: 'runSource' }], labelFor: () => ({ label: 'adapt', reason: 'close' }) }),
  }));
  assert.match(fs.readFileSync(f.file, 'utf8'), /^- o\/r https:\/\/github.com\/o\/r\/blob\/x\/a.js \| label: adapt \| license: Apache-2.0 \| stars: 7 \| last commit: 2026-09-09 \| reason: close$/m);
});

test('the query prompt is built from request.md, plan.md and checklist.md', async () => {
  const f = makeFeature();
  const prompts = [];
  await runFeatureSearch(base(f, { gh: makeGh(), callModel: makeModel({ queries: [{ source: 'github-repos', text: 'x' }], prompts }) }));
  const p = prompts[0].prompt;
  assert.ok(p.includes('== request.md ==') && p.includes('== plan.md ==') && p.includes('== checklist.md =='));
  assert.ok(p.includes('zebra-stripes') && p.includes('walrus file'));
});

test('--items: searches only the named items and appends a dated block; the first line stays', async () => {
  const f = makeFeature();
  await runFeatureSearch(base(f, { gh: makeGh(), callModel: makeModel({ queries: [{ source: 'github-repos', text: 'first' }] }) }));
  const before = fs.readFileSync(f.file, 'utf8');
  const prompts = [];
  const opts = base(f, {
    items: ['FF-3'],
    gh: makeGh({ repos: { walrus: [{ name: 'acme/walrus', license: 'BSD-3-Clause' }] } }),
    callModel: makeModel({ queries: [{ source: 'github-repos', text: 'walrus' }], prompts, labelFor: () => ({ label: 'adapt', reason: 'base' }) }),
  });
  opts.now = () => Date.parse('2026-12-06T00:00:00Z');
  const r = await runFeatureSearch(opts);
  assert.equal(r.status, 'done');
  assert.ok(prompts[0].prompt.includes('walrus file'));
  assert.ok(!prompts[0].prompt.includes('zebra-stripes'), 'other items are not searched');
  assert.ok(!prompts[0].prompt.includes('== plan.md =='));
  const after = fs.readFileSync(f.file, 'utf8');
  assert.equal(after, `${before}\n${[
    'searched: 2026-12-06 status: done items: FF-3',
    '',
    'queries:',
    '- github-repos: walrus',
    '',
    'rows:',
    '- acme/walrus https://github.com/acme/walrus | label: adapt | license: BSD-3-Clause | stars: 10 | last commit: 2026-10-30 | reason: base',
    '',
  ].join('\n')}`);
  assert.equal(after.split('\n')[0], 'searched: 2026-12-05 status: nothing-found');
});

test('--items: an unknown item or a missing prior-art.md is refused without writing', async () => {
  const f = makeFeature();
  await assert.rejects(
    runFeatureSearch(base(f, { items: ['FF-3'], gh: makeGh(), callModel: makeModel({ queries: [] }) })),
    /run the full search first/,
  );
  assert.equal(fs.existsSync(f.file), false);
  fs.writeFileSync(f.file, 'searched: 2026-12-05 status: done\n');
  await assert.rejects(
    runFeatureSearch(base(f, { items: ['FF-9'], gh: makeGh(), callModel: makeModel({ queries: [] }) })),
    /checklist has no item FF-9/,
  );
  assert.equal(fs.readFileSync(f.file, 'utf8'), 'searched: 2026-12-05 status: done\n');
});

test('extractChecklistItems keeps the item line and its indented lines only', () => {
  const text = '- [ ] FF-1 a\n  one\n- [x] FF-2 b\n  two\n  more\n- [ ] FF-3 c\n  three\n';
  assert.equal(extractChecklistItems(text, ['FF-2']), '- [x] FF-2 b\n  two\n  more');
  assert.equal(extractChecklistItems(text, ['ff-1', 'FF-3']), '- [ ] FF-1 a\n  one\n\n- [ ] FF-3 c\n  three');
});

test('a bad slug or a missing feature folder throws before anything is written', async () => {
  const f = makeFeature();
  await assert.rejects(runFeatureSearch(base(f, { slug: '../x', gh: makeGh(), callModel: makeModel({ queries: [] }) })), /bad slug/);
  await assert.rejects(runFeatureSearch(base(f, { slug: 'nope', gh: makeGh(), callModel: makeModel({ queries: [] }) })), /no feature folder/);
});

test('under node --test the live model, gh and fetch defaults refuse to start', async () => {
  const f = makeFeature();
  assert.ok(process.env.NODE_TEST_CONTEXT, 'runs under node --test');
  await assert.rejects(runFeatureSearch(base(f, { gh: makeGh(), callModel: undefined })), /live model is not available under node --test/);
  await assert.rejects(runFeatureSearch(base(f, { gh: undefined, callModel: makeModel({ queries: [] }) })), /live gh is not available/);
  await assert.rejects(runFeatureSearch(base(f, { fetch: undefined, gh: makeGh(), callModel: makeModel({ queries: [] }) })), /live fetch is not available/);
});

test('CLI arguments: slug, --items list, --features-root', () => {
  assert.deepEqual(parseArgs(['s1']), { slug: 's1', items: null, featuresRoot: null });
  assert.deepEqual(parseArgs(['s1', '--items', 'FF-3, FF-4', '--features-root', '/x']), { slug: 's1', items: ['FF-3', 'FF-4'], featuresRoot: '/x' });
  assert.throws(() => parseArgs([]), /usage/);
  assert.throws(() => parseArgs(['s1', '--items', '']), /at least one item/);
  assert.throws(() => parseArgs(['s1', '--bogus']), /unknown argument/);
});

// ---------- tolerant parseQueries and retry path ----------

describe('parseQueries tolerant', () => {
  test('strips fenced JSON blocks (```json ... ```)', () => {
    const text = '```json\n{"queries":[{"source":"github-repos","text":"x"}]}\n```';
    const q = parseQueries(text);
    assert.deepEqual(q, [{ source: 'github-repos', text: 'x' }]);
  });

  test('strips fenced code blocks without json hint', () => {
    const text = '```\n{"queries":[{"source":"npm","text":"y"}]}\n```';
    const q = parseQueries(text);
    assert.deepEqual(q, [{ source: 'npm', text: 'y' }]);
  });

  test('strips <think>...</think> blocks (case-insensitive, multi-line)', () => {
    const text = '<think>\nLet me parse this.\n</think>\n{"queries":[{"source":"pypi","text":"z"}]}';
    const q = parseQueries(text);
    assert.deepEqual(q, [{ source: 'pypi', text: 'z' }]);
  });

  test('accepts bare array input', () => {
    const text = '[{"source":"github-repos","text":"a"},{"source":"npm","text":"b"}]';
    const q = parseQueries(text);
    assert.deepEqual(q.map((x) => x.source), ['github-repos', 'npm']);
  });

  test('normalizes source names: GitHub repos → github-repos, github_code → github-code', () => {
    const text = JSON.stringify({ queries: [
      { source: 'GitHub repos', text: 'a' },
      { source: 'github_code', text: 'b' },
      { source: 'own-repos', text: 'c' },
    ] });
    const q = parseQueries(text);
    assert.deepEqual(q.map((x) => x.source), ['own-repos', 'github-repos', 'github-code']);
  });

  test('retry path: second prompt includes parse-error note when first call fails', async () => {
    const f = makeFeature();
    const prompts = [];
    let calls = 0;
    const callModel = async (prompt) => {
      calls += 1;
      prompts.push({ prompt });
      if (calls === 1) return 'not json at all';
      return JSON.stringify({ queries: [{ source: 'github-repos', text: 'x' }] });
    };
    await runFeatureSearch(base(f, { gh: makeGh(), callModel }));
    assert.equal(calls, 2);
    assert.ok(prompts[1].prompt.includes('You previously failed to produce valid search queries'));
    assert.ok(prompts[1].prompt.includes('not json at all'));
  });
});

test('failed query writing: prior-art.md failed line includes first 300 chars of raw answer', async () => {
  const f = makeFeature();
  const rawAnswer = 'x'.repeat(500);
  const callModel = async () => rawAnswer;
  const opts = base(f, { gh: makeGh(), callModel });
  const r = await runFeatureSearch(opts);
  assert.equal(r.status, 'failed');
  const text = fs.readFileSync(f.file, 'utf8');
  const match = text.match(/- model: query writing \(failed: the model wrote no usable queries after retry \(raw: (.+)\)\)/m);
  assert.ok(match, 'failed line found');
  assert.equal(match[1], rawAnswer.slice(0, 300));
});

test('raw log: failed query writing writes a <<RAW>> block to .prior-art/<ISO time>.log', async () => {
  const f = makeFeature();
  const rawAnswer = 'raw answer text';
  const callModel = async () => rawAnswer;
  await runFeatureSearch(base(f, { gh: makeGh(), callModel }));
  const logDir = path.join(f.featuresRoot, SLUG, '.prior-art');
  assert.ok(fs.existsSync(logDir), 'log directory exists');
  const logFiles = fs.readdirSync(logDir);
  assert.ok(logFiles.length > 0, 'at least one log file');
  const logContent = fs.readFileSync(path.join(logDir, logFiles[0]), 'utf8');
  assert.ok(logContent.includes('<<RAW phase=queries>>'));
  assert.ok(logContent.includes(`answer: ${rawAnswer}`));
  assert.ok(logContent.includes('<<END RAW>>'));
});

// ---------- the live model call (stubbed): think off, schema format, thinking fallback (2026-12-06) ----------

describe('defaultCallModel with an injected call', () => {
  test('the query call is sent with think:false and the query schema, never a bare json format', async () => {
    const seen = [];
    const callModel = fsearch.defaultCallModel({ call: async (opts) => { seen.push(opts); return { response: '{"queries":[]}', thinking: '' }; } });
    await callModel('prompt', { phase: 'queries' });
    assert.equal(seen.length, 1);
    assert.equal(seen[0].think, false);
    assert.deepEqual(seen[0].format, fsearch.QUERY_SCHEMA);
    assert.deepEqual(seen[0].format.required, ['queries']);
    assert.equal(seen[0].source, 'feature_search');
  });

  test('the label call gets the label schema', async () => {
    const seen = [];
    const callModel = fsearch.defaultCallModel({ call: async (opts) => { seen.push(opts); return { response: '{"labels":[]}' }; } });
    await callModel('prompt', { phase: 'label' });
    assert.equal(seen[0].think, false);
    assert.deepEqual(seen[0].format.required, ['labels']);
  });

  test('an empty response with JSON in the thinking trace yields parsed queries', async () => {
    const callModel = fsearch.defaultCallModel({ call: async () => ({ response: '', thinking: 'I will search for this.\n{"queries":[{"source":"github-repos","text":"stall detector"}]}\ndone' }) });
    const text = await callModel('prompt', { phase: 'queries' });
    assert.deepEqual(fsearch.parseQueries(text), [{ source: 'github-repos', text: 'stall detector' }]);
  });

  test('an empty JSON string response also falls back to the thinking trace', async () => {
    const callModel = fsearch.defaultCallModel({ call: async () => ({ response: '""', thinking: '{"queries":[{"source":"npm","text":"lease lock"}]}' }) });
    assert.deepEqual(fsearch.parseQueries(await callModel('p', { phase: 'queries' })), [{ source: 'npm', text: 'lease lock' }]);
  });

  test('a real response wins over the thinking trace', async () => {
    const callModel = fsearch.defaultCallModel({ call: async () => ({ response: '{"queries":[{"source":"pypi","text":"a"}]}', thinking: '{"queries":[{"source":"npm","text":"b"}]}' }) });
    assert.deepEqual(fsearch.parseQueries(await callModel('p', { phase: 'queries' })), [{ source: 'pypi', text: 'a' }]);
  });

  test('both empty -> empty text, so the search still ends failed as before', async () => {
    const callModel = fsearch.defaultCallModel({ call: async () => ({ response: '', thinking: '' }) });
    const text = await callModel('p', { phase: 'queries' });
    assert.equal(text, '');
    assert.deepEqual(fsearch.parseQueries(text), []);
  });

  test('without an injected call the live client is refused under node --test', () => {
    assert.throws(() => fsearch.defaultCallModel(), /not available under node --test/);
  });
});

// ---------- a busy GPU queue is not a failed search (task 1796550008524, carried 2026-12-06) ----------
// The two errors src/gpu-arbiter.js waitForSlot throws while a call waits for its turn.
const LEASE_TIMEOUT = "gpu-arbiter: 'audit' ticket for 'ollama-localhost-11434' timed out waiting to reach the head of the queue";
function arbiterCancelled() { const e = new Error('gpu-arbiter: cancelled while waiting'); e.gpuArbiterCancelled = true; return e; }
const GATE_FIRST_LINE = /^searched: (\d{4}-\d{2}-\d{2}) status: (done|failed|nothing-found)$/; // agent-manager-pipeline-ops src/prior-art-gate.js FIRST_LINE_RE

// Model stub whose label calls answer from `labelAnswers` in order: an Error is thrown, anything else labels every row 'learn'.
function makeBusyModel({ queries, labelAnswers = [], queryError = null, prompts = [] }) {
  let labelCall = 0;
  return async (prompt, meta) => {
    prompts.push({ prompt, meta });
    if (meta.phase === 'queries') {
      if (queryError) throw queryError;
      return JSON.stringify({ queries });
    }
    const a = labelAnswers[labelCall++];
    if (a instanceof Error) throw a;
    const labels = [...prompt.matchAll(/^\[(\d+)\] (\S+) /gm)].map((m) => ({ i: Number(m[1]), name: m[2], label: 'learn', reason: 'ideas only' }));
    return JSON.stringify({ labels });
  };
}

// The single-flight GPU lock's timeout (src/single-flight-lock.js makeTimeoutError), exactly as two live searches logged it on 2026-12-06.
const LOCK_TIMEOUT_Q = "single-flight lock acquisition timed out after 600s waiting for lock 'ollama-localhost-11434': held by another lane for the full wait (Command failed: flock -w 27 3)";
const LOCK_TIMEOUT_L = "single-flight lock acquisition timed out after 600s waiting for lock 'ollama-localhost-11434': held by another lane for the full wait (Command failed: flock -w 30 3)";

describe('GPU busy (single-flight lock timeout)', () => {
  test('labelling times out on the GPU lock: done, rows kept, labels pending, not failed', async () => {
    const f = makeFeature();
    const r = await runFeatureSearch(base(f, {
      gh: makeGh({ repos: { q: [{ name: 'acme/a' }, { name: 'acme/b' }] } }),
      callModel: makeBusyModel({ queries: [{ source: 'github-repos', text: 'q' }], labelAnswers: [new Error(LOCK_TIMEOUT_L)] }),
    }));
    assert.equal(r.status, 'done');
    assert.equal(r.rows.length, 2);
    const text = fs.readFileSync(f.file, 'utf8');
    assert.equal(GATE_FIRST_LINE.exec(text.split('\n')[0])[2], 'done');
    assert.match(text, /^- model: labels: pending \(GPU busy\), 2 of 2 result\(s\) not labelled yet$/m);
    assert.doesNotMatch(text, /\(failed:/);
  });

  test('query writing times out on the GPU lock: the GPU-busy retry line, not a model failure', async () => {
    const f = makeFeature();
    const r = await runFeatureSearch(base(f, { gh: makeGh(), callModel: makeBusyModel({ queries: [], queryError: new Error(LOCK_TIMEOUT_Q) }) }));
    assert.equal(r.status, 'failed');
    const text = fs.readFileSync(f.file, 'utf8');
    assert.match(text, /^- model: query writing \(failed: GPU busy, the model did not run \(single-flight lock acquisition timed out .*\); retried on the overseer's next pass\)$/m);
  });

  test('query writing times out on the GPU lock, earlier done result: the file is left unchanged', async () => {
    const f = makeFeature();
    const earlier = 'searched: 2026-12-01 status: done\n\nqueries:\n- github-repos: old\n\nrows:\n';
    fs.writeFileSync(f.file, earlier);
    const r = await runFeatureSearch(base(f, { gh: makeGh(), callModel: makeBusyModel({ queries: [], queryError: new Error(LOCK_TIMEOUT_Q) }) }));
    assert.equal(r.kept, true);
    assert.equal(fs.readFileSync(f.file, 'utf8'), earlier);
  });

  test('another lock error (not a timeout) still fails labelling as a model failure', async () => {
    const f = makeFeature();
    await runFeatureSearch(base(f, {
      gh: makeGh({ repos: { q: [{ name: 'acme/a' }] } }),
      callModel: makeBusyModel({ queries: [{ source: 'github-repos', text: 'q' }], labelAnswers: [new Error("single-flight lock: cannot open lock file 'ollama-localhost-11434'")] }),
    }));
    assert.match(fs.readFileSync(f.file, 'utf8'), /^- model: labelling \(failed: single-flight lock: cannot open lock file/m);
  });
});

describe('GPU busy (arbiter wait)', () => {
  test('labelling cannot get the lease: done, rows kept, a labels-pending line, not failed', async () => {
    const f = makeFeature();
    const r = await runFeatureSearch(base(f, {
      gh: makeGh({ repos: { q: [{ name: 'acme/a' }, { name: 'acme/b' }] } }),
      callModel: makeBusyModel({ queries: [{ source: 'github-repos', text: 'q' }], labelAnswers: [new Error(LEASE_TIMEOUT)] }),
    }));
    assert.equal(r.status, 'done');
    assert.equal(r.rows.length, 2);
    const text = fs.readFileSync(f.file, 'utf8');
    assert.match(text.split('\n')[0], GATE_FIRST_LINE);
    assert.equal(GATE_FIRST_LINE.exec(text.split('\n')[0])[2], 'done');
    assert.match(text, /^- model: labels: pending \(GPU busy\), 2 of 2 result\(s\) not labelled yet$/m);
    assert.match(text, /^- acme\/a .*\| reason: not labelled yet \(GPU busy\)$/m);
    assert.match(text, /^- acme\/b .*\| reason: not labelled yet \(GPU busy\)$/m);
    assert.doesNotMatch(text, /\(failed:/);
  });

  test('a cancel on the second label batch keeps the labels of the first batch', async () => {
    const f = makeFeature();
    const many = Array.from({ length: 70 }, (_, i) => ({ name: `acme/r${i}`, description: 'x'.repeat(150) }));
    const prompts = [];
    const r = await runFeatureSearch(base(f, {
      gh: makeGh({ repos: { q: many } }),
      callModel: makeBusyModel({ queries: [{ source: 'github-repos', text: 'q' }], labelAnswers: ['ok', arbiterCancelled()], prompts }),
    }));
    const labelCalls = prompts.filter((p) => p.meta.phase === 'label').length;
    assert.equal(labelCalls, 2, 'the rows need two label batches for this test to mean anything');
    assert.equal(r.status, 'done');
    const labelledNow = r.rows.filter((row) => row.label).length;
    assert.ok(labelledNow > 0 && labelledNow < 70, `first batch labelled, second not (got ${labelledNow})`);
    const text = fs.readFileSync(f.file, 'utf8');
    assert.match(text, new RegExp(`^- model: labels: pending \\(GPU busy\\), ${70 - labelledNow} of 70 result\\(s\\) not labelled yet$`, 'm'));
    assert.match(text, /\| reason: ideas only$/m);
  });

  test('query writing cannot get the lease, no earlier result: failed (the overseer re-runs it), says GPU busy', async () => {
    const f = makeFeature();
    const r = await runFeatureSearch(base(f, { gh: makeGh(), callModel: makeBusyModel({ queries: [], queryError: new Error(LEASE_TIMEOUT) }) }));
    assert.equal(r.status, 'failed');
    const text = fs.readFileSync(f.file, 'utf8');
    assert.equal(GATE_FIRST_LINE.exec(text.split('\n')[0])[2], 'failed');
    assert.match(text, /^- model: query writing \(failed: GPU busy, the model did not run \(gpu-arbiter: 'audit' ticket .*\); retried on the overseer's next pass\)$/m);
  });

  test('query writing cannot get the lease, earlier done result: the file is left unchanged', async () => {
    const f = makeFeature();
    const earlier = 'searched: 2026-12-01 status: done\n\nqueries:\n- github-repos: old\n\nrows:\n- acme/old https://github.com/acme/old | label: learn | license: MIT | stars: 1 | last commit: x | reason: y\n';
    fs.writeFileSync(f.file, earlier);
    const r = await runFeatureSearch(base(f, { gh: makeGh(), callModel: makeBusyModel({ queries: [], queryError: arbiterCancelled() }) }));
    assert.equal(r.status, 'done');
    assert.equal(r.kept, true);
    assert.equal(fs.readFileSync(f.file, 'utf8'), earlier);
  });

  test('query writing cannot get the lease, earlier FAILED result: rewritten failed, not kept', async () => {
    const f = makeFeature();
    fs.writeFileSync(f.file, 'searched: 2026-12-01 status: failed\n\nqueries:\n\nrows:\n');
    const r = await runFeatureSearch(base(f, { gh: makeGh(), callModel: makeBusyModel({ queries: [], queryError: new Error(LEASE_TIMEOUT) }) }));
    assert.equal(r.status, 'failed');
    assert.notEqual(r.kept, true);
    assert.match(fs.readFileSync(f.file, 'utf8'), /^searched: 2026-12-05 status: failed$/m);
  });

  test('a real model error in labelling (not an arbiter wait) still makes the search failed', async () => {
    const f = makeFeature();
    const r = await runFeatureSearch(base(f, {
      gh: makeGh({ repos: { q: [{ name: 'acme/a' }] } }),
      callModel: makeBusyModel({ queries: [{ source: 'github-repos', text: 'q' }], labelAnswers: [new Error("gpu-arbiter: lease refused: model 'x' is not loaded")] }),
    }));
    assert.equal(r.status, 'failed');
    assert.match(fs.readFileSync(f.file, 'utf8'), /^- model: labelling \(failed: gpu-arbiter: lease refused/m);
  });

  test('an unusable query answer and zero rows from every source stay failed / nothing-found as before', async () => {
    const f = makeFeature();
    let r = await runFeatureSearch(base(f, { gh: makeGh(), callModel: makeBusyModel({ queries: [] }) }));
    assert.equal(r.status, 'failed');
    r = await runFeatureSearch(base(f, { gh: makeGh({ repos: { q: [] } }), callModel: makeBusyModel({ queries: [{ source: 'github-repos', text: 'q' }] }) }));
    assert.equal(r.status, 'nothing-found');
  });
});

// Long GitHub queries that find nothing are retried with relaxed variants.
test('a long github query with zero results recovers via a relaxed variant', async () => {
  const f = makeFeature();
  const opts = base(f, {
    gh: makeGh({ repos: { 'alpha beta gamma delta epsilon zeta': [], 'alpha beta gamma': [{ name: 'acme/found', license: 'MIT' }] } }),
    callModel: makeModel({ queries: [{ source: 'github-repos', text: 'alpha beta gamma delta epsilon zeta' }] }),
  });
  const r = await runFeatureSearch(opts);
  assert.equal(r.status, 'done');
  const text = fs.readFileSync(f.file, 'utf8');
  assert.match(text, /^- github-repos: alpha beta gamma \(relaxed from: alpha beta gamma delta epsilon zeta\)$/m);
  assert.match(text, /^- acme\/found /m);
});

test('long github queries that all return zero give status failed', async () => {
  const f = makeFeature();
  const r = await runFeatureSearch(base(f, {
    gh: makeGh({ repos: { 'alpha beta gamma delta epsilon zeta': [], 'one two three four five six': [] } }),
    callModel: makeModel({ queries: [{ source: 'github-repos', text: 'alpha beta gamma delta epsilon zeta' }, { source: 'github-repos', text: 'one two three four five six' }] }),
  }));
  assert.equal(r.status, 'failed');
  assert.match(fs.readFileSync(f.file, 'utf8'), /^searched: 2026-12-05 status: failed$/m);
});

test('short github queries that all return zero give nothing-found', async () => {
  const f = makeFeature();
  const r = await runFeatureSearch(base(f, {
    gh: makeGh(),
    callModel: makeModel({ queries: [{ source: 'github-repos', text: 'one two three' }] }),
  }));
  assert.equal(r.status, 'nothing-found');
});

// ---------- label numbering and name check (prior-art labels landed on the wrong rows) ----------

// Model stub for the label step. answer(items, call) gets the rows shown in that prompt as [{ k, name }] (k = the number in the
// brackets) and returns the label entries; every entry it builds carries reason = the row name so a misplaced label shows.
function makeLabelModel({ queries, answer, prompts = [] }) {
  let call = 0;
  return async (prompt, meta) => {
    prompts.push({ prompt, meta });
    if (meta.phase === 'queries') return JSON.stringify({ queries });
    const items = [...prompt.matchAll(/^\[(\d+)\] (\S+) /gm)].map((m) => ({ k: Number(m[1]), name: m[2] }));
    const r = await answer(items, call++);
    return JSON.stringify({ labels: r });
  };
}
const good = (it, over = {}) => ({ i: it.k, name: it.name, label: 'learn', reason: it.name, ...over });
const manyRows = (n) => Array.from({ length: n }, (_, i) => ({ name: `acme/r${i}`, description: 'x'.repeat(150) }));
const labelPrompts = (prompts) => prompts.filter((p) => p.meta.phase === 'label');
const Q = [{ source: 'github-repos', text: 'q' }];

describe('label numbering and name check', () => {
  test('real failure shape: every batch is numbered from 0 in its prompt, answers from 0 label the right rows', async () => {
    const f = makeFeature();
    const prompts = [];
    const r = await runFeatureSearch(base(f, {
      gh: makeGh({ repos: { q: manyRows(160) } }),
      callModel: makeLabelModel({ queries: Q, prompts, answer: (items) => items.map((it) => good(it)) }),
    }));
    const lp = labelPrompts(prompts);
    assert.ok(lp.length >= 3, `160 rows need several batches (got ${lp.length})`);
    const later = lp[lp.length - 1].prompt;
    assert.match(later, /^\[0\] acme\/r\d+ /m, 'a later batch starts again at [0]');
    assert.equal(r.status, 'done');
    assert.equal(lp.length, prompts.filter((p) => p.meta.phase === 'label').length);
    assert.equal(r.rows.length, 160);
    for (const row of r.rows) assert.equal(row.reason, row.name, `${row.name} got another row's label`);
    assert.doesNotMatch(fs.readFileSync(f.file, 'utf8'), /\(failed:/);
  });

  test('a correct answer labels everything with one call per batch and no re-ask', async () => {
    const f = makeFeature();
    const prompts = [];
    const r = await runFeatureSearch(base(f, {
      gh: makeGh({ repos: { q: [{ name: 'acme/a' }, { name: 'acme/b' }, { name: 'acme/c' }] } }),
      callModel: makeLabelModel({ queries: Q, prompts, answer: (items) => items.map((it) => good(it)) }),
    }));
    assert.equal(r.status, 'done');
    assert.equal(labelPrompts(prompts).length, 1);
    assert.deepEqual(r.rows.map((x) => x.reason).sort(), ['acme/a', 'acme/b', 'acme/c']);
  });

  test('a batch that skips one row: that row is asked again once, alone, and labelled', async () => {
    const f = makeFeature();
    const prompts = [];
    const r = await runFeatureSearch(base(f, {
      gh: makeGh({ repos: { q: [{ name: 'acme/a' }, { name: 'acme/b' }, { name: 'acme/c' }] } }),
      callModel: makeLabelModel({ queries: Q, prompts, answer: (items, call) => items.filter((it) => !(call === 0 && it.name === 'acme/b')).map((it) => good(it)) }),
    }));
    const lp = labelPrompts(prompts);
    assert.equal(lp.length, 2);
    assert.match(lp[1].prompt, /^\[0\] acme\/b /m);
    assert.doesNotMatch(lp[1].prompt, /acme\/a|acme\/c/);
    assert.equal(r.status, 'done');
    assert.deepEqual(r.rows.map((x) => x.reason).sort(), ['acme/a', 'acme/b', 'acme/c']);
  });

  test('a row skipped twice is not asked a third time; the search is done and says how many are unlabelled', async () => {
    const f = makeFeature();
    const prompts = [];
    const r = await runFeatureSearch(base(f, {
      gh: makeGh({ repos: { q: [{ name: 'acme/a' }, { name: 'acme/b' }] } }),
      callModel: makeLabelModel({ queries: Q, prompts, answer: (items) => items.filter((it) => it.name !== 'acme/b').map((it) => good(it)) }),
    }));
    assert.equal(labelPrompts(prompts).length, 2);
    assert.equal(r.status, 'done');
    assert.match(fs.readFileSync(f.file, 'utf8'), /^- model: labels: 1 of 2 result\(s\) not labelled, the model skipped them$/m);
  });

  test('a stub that echoes the wrong name leaves the row unlabelled, never mislabelled', async () => {
    const f = makeFeature();
    const prompts = [];
    const r = await runFeatureSearch(base(f, {
      gh: makeGh({ repos: { q: [{ name: 'acme/a' }, { name: 'acme/b' }, { name: 'acme/c' }] } }),
      // the number is right but the name belongs to the next row: the answer for acme/b is for another row
      callModel: makeLabelModel({ queries: Q, prompts, answer: (items) => items.map((it) => good(it, it.name === 'acme/b' ? { name: 'acme/c', reason: 'wrong' } : {}))}),
    }));
    assert.equal(r.status, 'done');
    const b = r.rows.find((x) => x.name === 'acme/b');
    assert.equal(b.label, null);
    assert.match(fs.readFileSync(f.file, 'utf8'), /^- acme\/b .*\| reason: not labelled$/m);
    assert.ok(!r.rows.some((x) => x.reason === 'wrong'));
    assert.match(fs.readFileSync(f.file, 'utf8'), /labels: 1 of 3 result\(s\) not labelled/);
  });

  test('an answer without a name, or numbered by global row index, labels nothing', async () => {
    const f = makeFeature();
    const r = await runFeatureSearch(base(f, {
      gh: makeGh({ repos: { q: manyRows(70) } }),
      callModel: makeLabelModel({ queries: Q, answer: (items) => items.map((it) => ({ i: it.k + 1000, name: it.name, label: 'use', reason: 'x' })).concat(items.map((it) => ({ i: it.k, label: 'use', reason: 'no name' }))) }),
    }));
    assert.equal(r.status, 'failed');
    assert.match(fs.readFileSync(f.file, 'utf8'), /left 70 result\(s\) unlabelled/);
  });

  const bare = (name) => name.split('/').pop();
  const searchWith = async (names, answer, prompts = []) => {
    const f = makeFeature();
    const r = await runFeatureSearch(base(f, {
      gh: makeGh({ repos: { q: names.map((name) => ({ name })) } }),
      callModel: makeLabelModel({ queries: Q, prompts, answer }),
    }));
    return { r, text: fs.readFileSync(f.file, 'utf8'), byName: Object.fromEntries(r.rows.map((x) => [x.name, x.label ? x.reason : null])) };
  };

  test('real answer shape: the repo name echoed without its owner labels the row', async () => {
    const prompts = [];
    const { r, text, byName } = await searchWith(
      ['acme/py_PowerUp', 'beta/TaskAtomizer', 'gamma/task-atomizer'],
      (items) => items.map((it) => good(it, { name: bare(it.name) })), prompts);
    assert.equal(r.status, 'done');
    assert.equal(labelPrompts(prompts).length, 1);
    for (const [name, reason] of Object.entries(byName)) assert.equal(reason, name);
    assert.doesNotMatch(text, /not labelled|\(failed:/);
  });

  test('a slipped number with a bare name of another repo, or a full name with another owner, is discarded', async () => {
    const shifted = await searchWith(['acme/a', 'beta/b'], (items) => items.map((it) => good(it, { name: it.name === 'acme/a' ? 'b' : 'a' })));
    assert.equal(shifted.r.status, 'failed');
    assert.deepEqual(shifted.byName, { 'acme/a': null, 'beta/b': null });
    const otherOwner = await searchWith(['acme/a', 'beta/b'], (items) => items.map((it) => good(it, { name: `zed/${bare(it.name)}` })));
    assert.deepEqual(otherOwner.byName, { 'acme/a': null, 'beta/b': null });
    const nothing = await searchWith(['acme/a'], (items) => items.map((it) => good(it, { name: 'nothing' })));
    assert.deepEqual(nothing.byName, { 'acme/a': null });
  });

  test('two rows with the same repo name under different owners: the bare name labels neither, the full name does', async () => {
    const names = ['acme/tool', 'beta/Tool', 'gamma/other'];
    const slipped = await searchWith(names, (items) => items.map((it) => good(it, { name: bare(it.name) })));
    assert.deepEqual(slipped.byName, { 'acme/tool': null, 'beta/Tool': null, 'gamma/other': 'gamma/other' });
    const full = await searchWith(names, (items) => items.map((it) => good(it)));
    assert.deepEqual(full.byName, { 'acme/tool': 'acme/tool', 'beta/Tool': 'beta/Tool', 'gamma/other': 'gamma/other' });
  });

  test('a row without an owner: its name is not enough while another owner/repo row shares it, until it is asked alone', async () => {
    const clash = await searchWith(['tool', 'acme/tool'], (items) => items.map((it) => good(it, { name: 'tool' })));
    assert.deepEqual(clash.byName, { tool: null, 'acme/tool': null });
    const prompts = [];
    // second answer names acme/tool in full; the third prompt shows "tool" alone, so its name is then clear
    const { byName } = await searchWith(['tool', 'acme/tool'], (items, call) => items.map((it) => good(it, { name: call === 1 ? it.name : bare(it.name) })), prompts);
    assert.equal(labelPrompts(prompts).length, 3);
    assert.match(labelPrompts(prompts)[2].prompt, /^\[0\] tool /m);
    assert.deepEqual(byName, { tool: 'tool', 'acme/tool': 'acme/tool' });
  });

  test('a re-ask that shows only one of two same-named repos accepts its bare name', async () => {
    const prompts = [];
    const { byName } = await searchWith(['acme/tool', 'beta/tool'], (items, call) => items.map((it) => good(it, { name: call === 0 && it.name === 'acme/tool' ? it.name : bare(it.name) })), prompts);
    assert.equal(labelPrompts(prompts).length, 2);
    assert.deepEqual(byName, { 'acme/tool': 'acme/tool', 'beta/tool': 'beta/tool' });
  });

  test('a negative number is ignored and a name that differs only in case or spaces still matches', async () => {
    const f = makeFeature();
    const r = await runFeatureSearch(base(f, {
      gh: makeGh({ repos: { q: [{ name: 'acme/a' }, { name: 'acme/b' }] } }),
      callModel: makeLabelModel({ queries: Q, answer: (items) => [{ i: -1, name: 'acme/a', label: 'use', reason: 'neg' }, ...items.map((it) => good(it, { name: ` ${it.name.toUpperCase()} ` }))] }),
    }));
    assert.equal(r.status, 'done');
    assert.deepEqual(r.rows.map((x) => x.reason).sort(), ['acme/a', 'acme/b']);
  });

  test('the GPU going busy during the re-ask keeps the labels already made and says pending', async () => {
    const f = makeFeature();
    const r = await runFeatureSearch(base(f, {
      gh: makeGh({ repos: { q: [{ name: 'acme/a' }, { name: 'acme/b' }] } }),
      callModel: makeLabelModel({ queries: Q, answer: (items, call) => { if (call === 1) throw arbiterCancelled(); return items.filter((it) => it.name !== 'acme/b').map((it) => good(it)); } }),
    }));
    assert.equal(r.status, 'done');
    const text = fs.readFileSync(f.file, 'utf8');
    assert.match(text, /^- model: labels: pending \(GPU busy\), 1 of 2 result\(s\) not labelled yet$/m);
    assert.match(text, /^- acme\/a .*\| reason: acme\/a$/m);
    assert.match(text, /^- acme\/b .*\| reason: not labelled yet \(GPU busy\)$/m);
  });
});

// The live model writes its answer through `format` as a grammar: a property the schema does not declare cannot appear in it,
// and one it does not require may be left out. This stub answers the same way (required, declared properties only), so a schema that forgets a property the label step reads fails here as it did live
// (2026-12-13: 102 results, every label thrown away for the missing name). No model is called.
function grammarCall({ prompts = [], perAnswer = Infinity, skip = () => false, cut = null, throwAt = 0 } = {}) {
  let labelCalls = 0;
  return async ({ prompt, format }) => {
    if (format.properties.queries) return { response: JSON.stringify({ queries: [{ source: 'github-repos', text: 'q' }] }) };
    labelCalls += 1;
    prompts.push(prompt);
    if (labelCalls === throwAt) throw new Error('HTTP 500 from the model server');
    const { properties, required } = format.properties.labels.items;
    const declared = required.filter((k) => k in properties);
    const labels = [...prompt.matchAll(/^\[(\d+)\] (\S+) /gm)]
      .filter((m) => !skip(m[2]))
      .slice(0, perAnswer)
      .map((m) => {
        const all = { i: Number(m[1]), name: m[2], label: 'adapt', reason: 'close fit' };
        return Object.fromEntries(declared.map((k) => [k, all[k]]));
      });
    const response = JSON.stringify({ labels });
    return { response: cut ? response.slice(0, cut) : response };
  };
}

describe('labelling a large result set', () => {
  const names = (n) => Array.from({ length: n }, (_, i) => `acme/r${i}`);
  const askedIn = (prompt) => [...prompt.matchAll(/^\[\d+\] (\S+) /gm)].map((m) => m[1]);
  const search = async (n, stub) => {
    const f = makeFeature();
    const r = await runFeatureSearch(base(f, {
      gh: makeGh({ repos: { q: names(n).map((name) => ({ name, license: 'mit', description: 'x'.repeat(150) })) } }),
      callModel: fsearch.defaultCallModel({ call: grammarCall(stub) }),
    }));
    return { r, text: fs.readFileSync(f.file, 'utf8') };
  };

  test('120 results are labelled in several batch-sized prompts and the search is done', async () => {
    const prompts = [];
    const { r, text } = await search(120, { prompts });
    assert.ok(prompts.length > 1, 'more than one batch');
    assert.ok(prompts.every((p) => p.length < 20000), 'every prompt stays batch-sized');
    assert.equal(r.status, 'done');
    assert.equal(r.rows.filter((row) => row.label === 'adapt').length, 120);
    assert.doesNotMatch(text, /not labelled|\(failed:/);
  });

  test('an answer that covers only some rows: only the missing ones are asked again, until all are labelled', async () => {
    const prompts = [];
    const { r } = await search(120, { prompts, perAnswer: 7 });
    assert.equal(r.status, 'done');
    assert.equal(r.rows.filter((row) => row.label === 'adapt').length, 120);
    const first = askedIn(prompts[0]);
    assert.ok(first.length > 14, 'the batch needs more than two answers');
    assert.deepEqual(askedIn(prompts[1]), first.slice(7));
    assert.deepEqual(askedIn(prompts[2]), first.slice(14));
  });

  test('an answer cut off at the token limit keeps its complete labels and the rest are asked again', async () => {
    const { r } = await search(40, { cut: 600 });
    assert.equal(r.status, 'done');
    assert.equal(r.rows.filter((row) => row.label === 'adapt').length, 40);
  });

  test('rows the model never labels: the others keep their labels, done, the count is written', async () => {
    const { r, text } = await search(120, { skip: (name) => name === 'acme/r3' || name === 'acme/r90' });
    assert.equal(r.status, 'done');
    assert.equal(r.rows.filter((row) => row.label === 'adapt').length, 118);
    assert.match(text, /^- model: labels: 2 of 120 result\(s\) not labelled, the model skipped them$/m);
    assert.match(text, /^- acme\/r3 .*\| reason: not labelled$/m);
  });

  test('no label at all is a failed search, not a done one', async () => {
    const prompts = [];
    const { r, text } = await search(3, { prompts, skip: () => true });
    assert.equal(prompts.length, 2, 'one batch and one retry, then it stops');
    assert.equal(r.status, 'failed');
    assert.match(text, /^- model: labelling \(failed: the model left 3 result\(s\) unlabelled\)$/m);
  });

  test('a model error in a later batch is still failed, and the earlier labels stay in the file', async () => {
    const prompts = [];
    const { r, text } = await search(120, { prompts, throwAt: 2 });
    const kept = askedIn(prompts[0]).length;
    assert.equal(r.status, 'failed');
    assert.equal(r.rows.filter((row) => row.label === 'adapt').length, kept);
    assert.match(text, /^- model: labelling \(failed: HTTP 500 from the model server\)$/m);
    assert.match(text, /^- acme\/r0 .*\| label: adapt \|/m);
  });
});

test('own-repos: a local clone reports its license from LICENSE, its last commit and its GitHub origin, so a use label is kept', async () => {
  const f = makeFeature();
  const { execFileSync } = require('node:child_process');
  const repo = path.join(f.repos, 'partcad');
  fs.mkdirSync(repo);
  fs.writeFileSync(path.join(repo, 'README.md'), 'hexagon grid library for parts');
  fs.writeFileSync(path.join(repo, 'LICENSE'), '                                 Apache License\n                           Version 2.0, January 2004\n');
  const git = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: repo, stdio: 'pipe' });
  git('init', '-q'); git('add', '.'); git('commit', '-q', '-m', 'init'); git('remote', 'add', 'origin', 'git@github.com:partcad/partcad.git');
  const opts = base(f, {
    gh: makeGh({ login: 'owner-x' }),
    callModel: makeModel({ queries: [{ source: 'own-repos', text: 'hexagon grid' }], labelFor: () => ({ label: 'use', reason: 'fits' }) }),
  });
  const r = await runFeatureSearch(opts);
  assert.equal(r.status, 'done');
  const text = fs.readFileSync(f.file, 'utf8');
  assert.match(text, /^- partcad https:\/\/github\.com\/partcad\/partcad \| label: use \| license: Apache-2\.0 \|/m);
});

// runDecision: the adopt-or-build step after a finished search. Every call passes a fake spawn.
const { runDecision: runDecisionUnderTest } = require('../../scripts/feature-search.js');

function fakeSpawn(result) {
  const fn = (cmd, args, opts) => {
    fn.calls.push({ cmd, args, opts });
    if (result instanceof Error) throw result;
    return result;
  };
  fn.calls = [];
  return fn;
}

function stderrLines(fn) {
  const orig = process.stderr.write;
  const lines = [];
  process.stderr.write = (s) => { lines.push(String(s)); return true; };
  try { fn(); } finally { process.stderr.write = orig; }
  return lines;
}

const DECISION_ROOT = '/x/feature-forge/features';

describe('runDecision: the adopt-or-build step after a search', () => {
  test('done starts the decision once with the fixed arguments, folder and limit', () => {
    const sp = fakeSpawn({ status: 0 });
    const lines = stderrLines(() => runDecisionUnderTest({ featuresRoot: DECISION_ROOT, status: 'done', spawn: sp }));
    assert.equal(sp.calls.length, 1);
    const c = sp.calls[0];
    assert.equal(c.cmd, 'python3');
    assert.deepEqual(c.args, ['-B', '-m', 'server.core.adopt_decide', '--backfill', '--root', path.resolve(DECISION_ROOT)]);
    assert.equal(c.opts.cwd, path.dirname(path.resolve(DECISION_ROOT)));
    assert.equal(c.opts.timeout, 120000);
    assert.equal(c.opts.shell, false);
    assert.deepEqual(lines, []);
  });

  test('failed and nothing-found start nothing', () => {
    for (const status of ['failed', 'nothing-found']) {
      const sp = fakeSpawn({ status: 0 });
      stderrLines(() => runDecisionUnderTest({ featuresRoot: DECISION_ROOT, status, spawn: sp }));
      assert.equal(sp.calls.length, 0, status);
    }
  });

  test('a non-zero exit (missing module included) gives one stderr line and returns normally', () => {
    let ret;
    const lines = stderrLines(() => { ret = runDecisionUnderTest({ featuresRoot: DECISION_ROOT, status: 'done', spawn: fakeSpawn({ status: 1, signal: null }) }); });
    assert.equal(ret, undefined);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /^feature-search: decision not made: exit 1\n$/);
  });

  test('a timeout gives one stderr line', () => {
    const err = Object.assign(new Error('spawnSync python3 ETIMEDOUT'), { code: 'ETIMEDOUT' });
    const lines = stderrLines(() => runDecisionUnderTest({ featuresRoot: DECISION_ROOT, status: 'done', spawn: fakeSpawn({ status: null, signal: 'SIGTERM', error: err }) }));
    assert.equal(lines.length, 1);
    assert.match(lines[0], /^feature-search: decision not made: timed out\n$/);
  });

  test('a missing interpreter gives one stderr line; a throwing spawn is caught', () => {
    const err = Object.assign(new Error('spawnSync python3 ENOENT'), { code: 'ENOENT' });
    const a = stderrLines(() => runDecisionUnderTest({ featuresRoot: DECISION_ROOT, status: 'done', spawn: fakeSpawn({ status: null, error: err }) }));
    assert.equal(a.length, 1);
    assert.match(a[0], /^feature-search: decision not made: python3 not found\n$/);
    const b = stderrLines(() => runDecisionUnderTest({ featuresRoot: DECISION_ROOT, status: 'done', spawn: fakeSpawn(new Error('boom')) }));
    assert.equal(b.length, 1);
    assert.match(b[0], /^feature-search: decision not made: boom\n$/);
  });
});
