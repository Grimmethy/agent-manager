'use strict';

// feature-search.js: the feature_search task kind (Feature Forge entry "prior-art search runner", FF-2).
// One run searches for prior art for ONE Feature Forge feature (its slug) and writes the feature's
// prior-art.md, the shared contract every reader relies on:
//
//   features/<slug>/prior-art.md   (feature-forge repo; per-feature DATA written at run time, not code)
//   searched: <YYYY-MM-DD> status: done|failed|nothing-found
//   queries:     one line per query: "- <source>: <text>" (+ " (failed: <error>)")
//   rows:        "- <name> <url> | label: use|adapt|learn|ignore | license: <spdx or none> | stars: <n> | last commit: <date> | reason: <one line>"
//
// The overseer's gate (agent-manager-pipeline-ops src/prior-art-gate.js) reads ONLY the first line and needs the
// date as YYYY-MM-DD, so the date written here is the day, not a full timestamp. failed = the search did not
// complete and must be retried; it is never written as nothing-found.
// A busy GPU queue is not a failed search (isArbiterWait): when labelling cannot get the arbiter's turn the rows found so far
// are kept, the search is done and a "labels: pending (GPU busy)" line says how many are not labelled yet; when query writing
// cannot get its turn, an existing done/nothing-found prior-art.md is left unchanged, otherwise the search is written failed
// so the overseer re-runs it on its next pass.
// Overflow (design D4, src/search/prior-art-overflow.js, docs/design/D4-prior-art-overflow.md): before either of those, a busy-GPU
// error sends that one model call to Haiku through a cloud lane's gateway; only when the overflow also fails does the busy handling
// above apply. A real local error never goes to Haiku. prior-art.md then lists "- model: haiku (overflow) for <steps>: ...".
//
// Steps of one run:
//   1. A model writes the queries ({source, text}) from the feature's request.md, plan.md and checklist.md
//      (with --items: from the named checklist items only). No fixed number of queries or results.
//   2. Each query runs through the FF-1 adapters (src/search/adapters/*) and the FF-1 retry core (runSource),
//      paced to GitHub's search limits (about 30 repository and 10 code searches a minute).
//      Sources run in the owner's order: own-repos, scouted, github-repos, github-code, npm, pypi, huggingface.
//   3. A model labels each result use / adapt / learn / ignore with one line of reason, from its description,
//      README excerpt, size, stars, last commit and license.
//   4. The license rule is applied IN CODE after the model: only MIT, Apache-2.0 and BSD may stay use/adapt;
//      GPL, AGPL, any other license or none is lowered to learn.
//   5. prior-art.md is written (full run) or a dated block is appended (--items re-search).
//
// Model calls: the default model function is local-client.js call() wrapped in lib/sweep-gpu-lock.js
// lockedModelFn (the GPU arbiter lease the standalone sweeps take), never a direct Ollama request.
// Every live dependency (model, gh, fetch) is injectable, and the defaults refuse to start under `node --test`.

const fs = require('node:fs');
const path = require('node:path');
const { runSource } = require('./prior-art-core');
const { writePriorArt, buildContent } = require('./prior-art-writer');
const { writeAtomicSync } = require('../atomic-write.js');
const githubRepos = require('./adapters/github-repos');
const { localRepoFacts } = require('./adapters/own-repos');
const githubCode = require('./adapters/github-code');
const npm = require('./adapters/npm');
const pypi = require('./adapters/pypi');
const huggingface = require('./adapters/huggingface');
const { relaxQuery } = require('./query-relax');

// The owner's source order (request.md WANTED 2): own repos first, then the Scouted Repos leads, then GitHub, npm, PyPI;
// Hugging Face only when the model judges the feature involves models.
const SOURCES = ['own-repos', 'scouted', 'github-repos', 'github-code', 'npm', 'pypi', 'huggingface'];
const LABELS = ['use', 'adapt', 'learn', 'ignore'];

// GitHub's own search limits for a logged-in account: about 30 repository searches and 10 code searches a minute.
// own-repos runs `gh search repos --owner`, so it shares the repository bucket.
const PACE = {
  'own-repos': { bucket: 'gh-search-repos', gapMs: 2000 },
  'github-repos': { bucket: 'gh-search-repos', gapMs: 2000 },
  'github-code': { bucket: 'gh-search-code', gapMs: 6000 },
};
// A rate-limit answer is retried after a wait (runSource doubles it: 20 s, then 30 s, its cap).
const RETRY = { maxAttempts: 4, backoffMs: 20000 };

// The prompt is limited by the model's context window, not by a chosen count: feature text and result
// details are trimmed to fit, and results are labelled in as many calls as it takes.
const FEATURE_TEXT_BUDGET_CHARS = 12000;
const LABEL_BATCH_BUDGET_CHARS = 10000;
const README_EXCERPT_CHARS = 800;

// ---------- license rule (applied in code, after the model) ----------

function isPermissiveLicense(license) {
  const s = String(license || '')
    .trim()
    .toLowerCase()
    .replace(/^the\s+/, '')
    .replace(/\s+license$/, '');
  if (!s) return false;
  if (s === 'mit') return true;
  if (/^apache[-\s]?(license[,\s]*)?(version\s*)?2(\.0)?$/.test(s)) return true;
  if (/^bsd(-[234]-clause(-clear)?)?$/.test(s) || /^bsd [234]-clause$/.test(s)) return true;
  return false;
}

function applyLicenseRule(row) {
  if ((row.label === 'use' || row.label === 'adapt') && !isPermissiveLicense(row.license)) {
    const lic = row.license || 'none';
    return { ...row, label: 'learn', reason: `${row.reason} (license ${lic}: lowered from ${row.label} to learn)` };
  }
  return row;
}

// ---------- reading the feature ----------

function readIfExists(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return '';
    throw err;
  }
}

// One checklist item = its "- [ ] FF-n ..." / "- [x] FF-n ..." line plus the indented lines under it.
function extractChecklistItems(checklist, ids) {
  const wanted = new Set(ids.map((id) => id.toUpperCase()));
  const found = new Map();
  let current = null;
  for (const line of checklist.split('\n')) {
    const head = line.match(/^- \[[ xX]\] (FF-[0-9]+[a-z]?)\b/);
    if (head) {
      current = wanted.has(head[1].toUpperCase()) ? head[1].toUpperCase() : null;
      if (current) found.set(current, [line]);
      continue;
    }
    if (/^\S/.test(line)) {
      current = null;
      continue;
    }
    if (current) found.get(current).push(line);
  }
  const missing = [...wanted].filter((id) => !found.has(id));
  if (missing.length) throw new Error(`checklist has no item ${missing.join(', ')}`);
  return [...wanted].map((id) => found.get(id).join('\n').trimEnd()).join('\n\n');
}

function readFeatureText(featuresRoot, slug, items) {
  const dir = path.join(featuresRoot, slug);
  if (!fs.existsSync(dir)) throw new Error(`no feature folder ${dir}`);
  const request = readIfExists(path.join(dir, 'request.md'));
  const checklist = readIfExists(path.join(dir, 'checklist.md'));
  if (items && items.length) {
    const title = (request.split('\n').find((l) => l.trim()) || slug).trim();
    return `${title}\n\nNew checklist items to search for:\n${extractChecklistItems(checklist, items)}`;
  }
  const plan = readIfExists(path.join(dir, 'plan.md'));
  const parts = [['request.md', request], ['plan.md', plan], ['checklist.md', checklist]].filter(([, t]) => t.trim());
  if (!parts.length) throw new Error(`feature ${slug} has no request.md, plan.md or checklist.md`);
  return parts.map(([n, t]) => `== ${n} ==\n${t.trim()}`).join('\n\n').slice(0, FEATURE_TEXT_BUDGET_CHARS);
}

// ---------- model output parsing ----------

function parseJsonObject(text) {
  const s = String(text || '');
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try {
    return JSON.parse(s.slice(start, end + 1));
  } catch {
    return null;
  }
}

function oneLine(text) {
  return String(text || '').replace(/[\r\n|]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function buildQueryPrompt(featureText) {
  return [
    'You plan a prior-art search for one software feature before anyone builds it.',
    'Write the search queries that would find existing code, libraries or projects that already do this feature or a large part of it.',
    `Sources: ${SOURCES.join(', ')}.`,
    'own-repos = the owner\'s own GitHub repositories and local repos; scouted = an index of repositories the owner already collected;',
    'github-repos = GitHub repository search; github-code = GitHub code search (use it for a distinctive function, file or API name);',
    'npm and pypi = package registries; huggingface = models, ONLY if the feature involves machine-learning models.',
    'Write as many queries as the feature needs, short keyword queries (2-5 words), no GitHub qualifiers.',
    'Answer with JSON only: {"queries":[{"source":"github-repos","text":"..."}]}',
    '',
    featureText,
  ].join('\n');
}

// Tolerant query parser: strips code fences and <think> blocks, accepts
// `queries` or `query` keys and bare arrays, and normalizes source names
// (case, underscores, spaces) before validating against SOURCES.
function parseQueries(text) {
  let cleaned = String(text || '');
  // Strip fenced code blocks (```json ... ``` or ``` ... ```).
  cleaned = cleaned.replace(/```(?:json)?\s*\n?/g, '').replace(/\n?```\s*/g, '');
  // Strip <think>...</think> blocks (case-insensitive, multi-line).
  cleaned = cleaned.replace(/<think[^>]*>[\s\S]*?<\/think>/gi, '');
  // Try strict JSON first; fall back to the lenient brace-extractor.
  let parsed = null;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    parsed = parseJsonObject(cleaned);
  }
  if (!parsed || typeof parsed !== 'object') return [];
  // Accept {queries: [...]}, {query: [...]}, or a bare array.
  let list = [];
  if (Array.isArray(parsed)) {
    list = parsed;
  } else if (Array.isArray(parsed.queries)) {
    list = parsed.queries;
  } else if (Array.isArray(parsed.query)) {
    list = parsed.query;
  }
  const seen = new Set();
  const out = [];
  for (const q of list) {
    if (!q || typeof q !== 'object') continue;
    const raw = String(q.source || '').trim().toLowerCase();
    const normalized = raw.replace(/[_\s-]+/g, '');
    const match = SOURCES.find((s) => s.toLowerCase().replace(/[_\s-]+/g, '') === normalized);
    if (!match) continue;
    const qtext = oneLine(q.text);
    if (!qtext) continue;
    const key = `${match}\u0000${qtext.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ source: match, text: qtext });
  }
  out.sort((a, b) => SOURCES.indexOf(a.source) - SOURCES.indexOf(b.source));
  return out;
}

// The stats line of one result. npm rows carry repository, weekly downloads and last commit (no stars); every other
// adapter keeps its stars line unchanged.
function statsLine(row) {
  const license = row.license || 'none';
  const size = row.size == null ? 'unknown' : row.size;
  if (row.source === 'npm') {
    const downloads = row.downloads == null ? 'none' : `${row.downloads}/wk`;
    return `  license: ${license} | repository: ${row.repository || 'none'} | downloads: ${downloads} | size: ${size} | last commit: ${row.lastCommit || 'none'}`;
  }
  return `  license: ${license} | stars: ${row.stars == null ? 'unknown' : row.stars} | size: ${size} | last commit: ${row.lastCommit || 'unknown'}`;
}

function describeRow(i, row) {
  return [
    `[${i}] ${row.name} ${row.url} (source ${row.source})`,
    statsLine(row),
    row.description ? `  description: ${oneLine(row.description)}` : null,
    row.readme ? `  README: ${oneLine(row.readme).slice(0, README_EXCERPT_CHARS)}` : null,
  ].filter(Boolean).join('\n');
}

function buildLabelPrompt(featureText, described) {
  return [
    'Label each search result for the feature below.',
    'use = it already does the feature, adopt it instead of building; adapt = a good base to change;',
    'learn = worth reading for ideas only; ignore = not relevant.',
    'Give one short line of reason for each. Label every result, by the number in its [brackets]; the first one below is [0].',
    'Copy each result\'s name exactly into "name": an answer whose name does not match its number is thrown away.',
    'Answer with JSON only: {"labels":[{"i":0,"name":"<name of result [0]>","label":"learn","reason":"..."}]}',
    '',
    '== feature ==',
    featureText.slice(0, FEATURE_TEXT_BUDGET_CHARS / 3),
    '',
    '== results ==',
    described.join('\n'),
  ].join('\n');
}

// ---------- live defaults (refused under node --test) ----------

function refuseUnderTest(what) {
  if (process.env.NODE_TEST_CONTEXT) {
    throw new Error(`feature-search: the live ${what} is not available under node --test; inject a stub`);
  }
}

function defaultExecGh() {
  refuseUnderTest('gh');
  const { execFile } = require('node:child_process');
  return (args) => new Promise((resolve, reject) => {
    execFile('gh', args, { maxBuffer: 32 * 1024 * 1024, timeout: 120000 }, (err, stdout, stderr) => {
      if (err) {
        err.message = `${err.message}\n${stderr || ''}`.trim();
        reject(err);
      } else resolve(stdout);
    });
  });
}

function defaultFetch() {
  refuseUnderTest('fetch');
  return (url) => fetch(url, { headers: { 'User-Agent': 'agent-manager-feature-search' } });
}

// JSON schemas for the two model calls. A bare format:'json' let the grammar accept an empty string, and with
// thinking on the model spent the whole budget thinking: every search ended "the model wrote no usable queries
// (raw: )" (pipeline-history.log 2026-12-06: degenerate 'truncated' at 2000/4000 tokens with think on, 'empty'
// after 26 tokens once think was off). A schema makes an answer without the required array unrepresentable.
const QUERY_SCHEMA = {
  type: 'object',
  properties: {
    queries: {
      type: 'array',
      items: {
        type: 'object',
        properties: { source: { type: 'string', enum: SOURCES }, text: { type: 'string' } },
        required: ['source', 'text'],
      },
    },
  },
  required: ['queries'],
};
const LABEL_SCHEMA = {
  type: 'object',
  properties: {
    labels: {
      type: 'array',
      items: {
        type: 'object',
        // `name` must be here: the schema is the model's output grammar, so a property it does not declare cannot be written,
        // and labelRows throws away a label without the echoed name (every label of a 102-result search, 2026-12-13).
        properties: { i: { type: 'integer' }, name: { type: 'string' }, label: { type: 'string', enum: LABELS }, reason: { type: 'string' } },
        required: ['i', 'name', 'label', 'reason'],
      },
    },
  },
  required: ['labels'],
};

// The answer text of one model call: the response, or -- when the response is empty or an empty JSON string and
// the thinking trace holds a JSON object -- that object, so a reply that landed in the trace is still read.
function answerText(res) {
  const response = String((res && res.response) || '');
  const trimmed = response.trim();
  if (trimmed && trimmed !== '""' && trimmed !== "''") return response;
  const thinking = String((res && res.thinking) || '');
  const start = thinking.indexOf('{');
  const end = thinking.lastIndexOf('}');
  return start >= 0 && end > start ? thinking.slice(start, end + 1) : '';
}

// `call` is injectable for tests; the live one is the local client behind the sweep GPU lock.
// `overflow` (design D4, src/search/prior-art-overflow.js): the call used only when the local GPU was busy (isArbiterWait). Live default:
// a cloud lane gateway that answers (Haiku). With an injected `call` and no `overflow`, there is no overflow. The returned function lists the
// phases that overflowed in .overflowed, so the run can record "model: haiku (overflow)", and why an overflow failed, per phase, in
// .overflowFailed.
// Which overflow call a run gets: the one passed in; else, for the live local call (none injected), the live Haiku overflow; else none.
function overflowFor({ callInjected, overflow, make = () => require('./prior-art-overflow.js').makeOverflowCall() }) {
  if (overflow !== undefined) return overflow;
  return callInjected ? null : make();
}

function defaultCallModel({ call, overflow } = {}) {
  const callInjected = !!call;
  if (!call) {
    refuseUnderTest('model');
    call = require('../lib/sweep-gpu-lock.js').lockedModelFn(require('../local-client.js').call, { phase: 'feature-search' });
  }
  overflow = overflowFor({ callInjected, overflow });
  const overflowed = [];
  const overflowFailed = new Map();
  const fn = async (prompt, opts = {}) => {
    const format = opts.phase === 'label' ? LABEL_SCHEMA : QUERY_SCHEMA;
    const phase = opts.phase === 'label' ? 'labelling' : 'query writing';
    const run = overflow
      ? require('./prior-art-overflow.js').withOverflow(call, overflow, { isBusy: isArbiterWait, onOverflow: () => { if (!overflowed.includes(phase)) overflowed.push(phase); }, onOverflowError: (err) => { overflowFailed.set(phase, oneLine(err && err.message).slice(0, 300) || 'error'); } })
      : call;
    const res = await run({ prompt, think: false, format, temperature: 0.2, numPredict: 2000, source: 'feature_search', allowSideFindings: false });
    return answerText(res);
  };
  fn.overflowed = overflowed;
  fn.overflowFailed = overflowFailed;
  return fn;
}

// ---------- pacing and source runners ----------

function makePacer({ now, sleep }) {
  const last = new Map();
  return async function pace(source) {
    const p = PACE[source];
    if (!p) return;
    if (last.has(p.bucket)) {
      const wait = last.get(p.bucket) + p.gapMs - now();
      if (wait > 0) await sleep(wait);
    }
    last.set(p.bucket, now());
  };
}

function rateLimited(err) {
  const msg = `${(err && err.message) || ''} ${(err && err.cause && err.cause.message) || ''}`;
  return /rate limit|secondary rate|abuse detection|HTTP 429/i.test(msg)
    || (err && (err.status === 429 || err.statusCode === 429))
    || (err && err.cause && (err.cause.status === 429 || err.cause.statusCode === 429));
}

function transportCode(err) {
  const codes = ['ECONNREFUSED', 'ETIMEDOUT', 'ECONNRESET', 'ECONNABORTED', 'ENOTFOUND', 'EAI_AGAIN'];
  if (err && codes.includes(err.code)) return err.code;
  if (err && err.cause && codes.includes(err.cause.code)) return err.cause.code;
  return null;
}

function makeSourceRunners({ execGh, fetchFn, reposRoot, leadsPath, ownerLogin }) {
  const repoInfo = new Map();
  async function lookupRepo(full) {
    if (!repoInfo.has(full)) {
      repoInfo.set(full, (async () => {
        const out = JSON.parse(await execGh(['api', `repos/${full}`]));
        return {
          stars: out.stargazers_count,
          license: (out.license && out.license.spdx_id) || null,
          lastCommit: out.pushed_at || null,
          description: out.description || '',
          size: out.size,
        };
      })().catch(() => null));
    }
    return repoInfo.get(full);
  }

  function localReadmeMatches(text) {
    const words = text.toLowerCase().split(/\s+/).filter((w) => w.length >= 3);
    if (!words.length || !reposRoot) return [];
    let entries;
    try {
      entries = fs.readdirSync(reposRoot, { withFileTypes: true });
    } catch (err) {
      throw new Error(`own-repos: cannot read ${reposRoot}: ${err.message}`);
    }
    const rows = [];
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const readme = readIfExists(path.join(reposRoot, e.name, 'README.md'));
      if (!readme) continue;
      const low = readme.toLowerCase();
      if (words.every((w) => low.includes(w))) {
        const facts = localRepoFacts(path.join(reposRoot, e.name));
        rows.push({ name: e.name, url: facts.url || path.join(reposRoot, e.name), license: facts.license, stars: null, lastCommit: facts.lastCommit, readme: readme.slice(0, README_EXCERPT_CHARS) });
      }
    }
    return rows;
  }

  function scoutedMatches(text) {
    const words = text.toLowerCase().split(/\s+/).filter((w) => w.length >= 3);
    let index;
    try {
      index = fs.readFileSync(leadsPath, 'utf8');
    } catch (err) {
      throw new Error(`scouted: cannot read ${leadsPath}: ${err.message}`);
    }
    const rows = [];
    for (const line of index.split('\n')) {
      const m = line.match(/^\|\s*\[([^\]]+)\]\(([^)]+)\)\s*\|([^|]*)\|([^|]*)\|/);
      if (!m) continue;
      const low = line.toLowerCase();
      if (words.length && words.every((w) => low.includes(w))) {
        rows.push({ name: m[1].trim(), url: m[2].trim(), license: null, stars: null, description: m[4].trim() });
      }
    }
    return rows;
  }

  return {
    'own-repos': async (text) => {
      const login = await ownerLogin();
      const remote = await githubRepos.search(text, { execGh, extraArgs: ['--owner', login] });
      return [...remote, ...localReadmeMatches(text)];
    },
    scouted: async (text) => scoutedMatches(text),
    'github-repos': (text) => githubRepos.search(text, { execGh }),
    'github-code': async (text) => {
      const rows = await githubCode.search(text, { execGh, repoLookup: lookupRepo });
      for (const row of rows) {
        const info = row.repository ? await lookupRepo(row.repository) : null;
        if (info) Object.assign(row, { lastCommit: info.lastCommit, description: info.description, size: info.size });
      }
      return rows;
    },
    npm: (text) => npm.search(text, { fetch: fetchFn }),
    pypi: (text) => pypi.search(text, { fetch: fetchFn }),
    huggingface: (text) => huggingface.search(text, { fetch: fetchFn }),
    lookupRepo,
  };
}

function normalizeRow(row, source) {
  const date = row.pushedAt || row.lastCommit || row.updatedAt || row.lastCommitDate || null;
  return {
    source,
    name: row.fullName || row.repository || row.name || '',
    url: row.url || '',
    license: row.license || null,
    stars: row.stars === undefined ? null : row.stars,
    size: row.size === undefined ? null : row.size,
    lastCommit: date ? String(date).slice(0, 10) : null,
    description: row.description || '',
    readme: row.readme || '',
  };
}

const RELAX_EXTRA_CALLS = 4;

function wordCount(text) {
  return String(text).trim().split(/\s+/).filter(Boolean).length;
}

// Relaxed variants of a zero-result GitHub query, in order, at most RELAX_EXTRA_CALLS. The original is never repeated.
function relaxedVariants(text) {
  const out = [];
  for (const n of [3, 2, 4, 1]) {
    for (const v of relaxQuery(text, n).slice(1)) if (v !== text && !out.includes(v)) out.push(v);
  }
  return out.slice(0, RELAX_EXTRA_CALLS);
}

async function runQueries(queries, { runners, pace, sleep }) {
  const rows = [];
  const seen = new Set();
  const ran = [];
  let longGithubQuery = false;
  let githubRowCount = 0;
  for (const q of queries) {
    let lastError = null;
    let cur = q.text;
    const adapter = {
      async search() {
        await pace(q.source);
        try {
          return await runners[q.source](cur);
        } catch (err) {
          lastError = oneLine(err && err.message).slice(0, 300) || 'error';
          if (rateLimited(err)) {
            const e = new Error(err.message);
            e.code = 'RATE_LIMIT';
            throw e;
          }
          const code = transportCode(err);
          if (code) {
            const e = new Error(err.message);
            e.code = code;
            throw e;
          }
          throw err;
        }
      },
    };
    const isGithub = q.source === 'github-repos' || q.source === 'github-code';
    const long = wordCount(q.text) > 3;
    const runOpts = { sleep, maxAttempts: RETRY.maxAttempts, backoffMs: RETRY.backoffMs };
    const res = await runSource(adapter, cur, runOpts);
    if (res.status === 'failed') {
      ran.push({ ...q, error: lastError || 'failed' });
      continue;
    }
    let got = res.rows || [];
    let matched = null;
    if (isGithub && long && got.length === 0) {
      // A long GitHub query that found nothing: try relaxed variants in order, stop at the first with results.
      for (const v of relaxedVariants(q.text)) {
        cur = v;
        const vr = await runSource(adapter, v, runOpts);
        if (vr.status === 'failed') {
          ran.push({ ...q, error: lastError || 'failed' });
          matched = undefined;
          break;
        }
        if ((vr.rows || []).length) {
          got = vr.rows;
          matched = v;
          break;
        }
      }
      if (matched === undefined) continue;
    }
    if (isGithub) {
      githubRowCount += got.length;
      if (long) longGithubQuery = true;
    }
    ran.push(matched ? { source: q.source, text: `${matched} (relaxed from: ${q.text})` } : { ...q });
    for (const raw of got) {
      const row = normalizeRow(raw, q.source);
      const key = row.url || `${q.source}:${row.name}`;
      if (!row.name || seen.has(key)) continue;
      if (isGithub && seen.has(`name:${row.name}`)) continue;
      seen.add(key);
      if (isGithub) seen.add(`name:${row.name}`);
      rows.push(row);
    }
  }
  // True when a long GitHub query ran and every GitHub query came back empty even after relaxed retries.
  return { ran, rows, longZero: longGithubQuery && githubRowCount === 0 };
}

async function addReadmes(rows, execGh) {
  for (const row of rows) {
    if (row.readme) continue;
    const m = /^https:\/\/github\.com\/([^/]+\/[^/]+?)(?:\/|$)/.exec(row.url);
    if (!m) continue;
    try {
      row.readme = String(await execGh(['api', `repos/${m[1]}/readme`, '-H', 'Accept: application/vnd.github.raw'])).slice(0, README_EXCERPT_CHARS);
    } catch {
      row.readme = ''; // a repo without a README is labelled from its other details
    }
  }
}

// The GPU arbiter (src/gpu-arbiter.js waitForSlot) throws these two while a call waits for its turn: the queue was busy, the
// model never ran. That is not a failed search: the rows found so far stay, and the search is not marked failed for it.
const ARBITER_WAIT_RE = /gpu-arbiter: (?:'[^']*' ticket for '[^']*' timed out waiting to reach the head of the queue|cancelled while waiting)/;
// The single-flight GPU lock (src/single-flight-lock.js makeTimeoutError, reached through src/lib/sweep-gpu-lock.js lockedModelFn) throws
// this when another lane held the lock for the whole wait: the same "the GPU was busy, the model never ran" case (seen live 2026-12-06).
const LOCK_WAIT_RE = /single-flight lock acquisition timed out after \d+s waiting for lock '/;
function isArbiterWait(err) {
  const msg = String((err && err.message) || '');
  return !!err && (err.gpuArbiterCancelled === true || ARBITER_WAIT_RE.test(msg) || LOCK_WAIT_RE.test(msg));
}

// The first line of an existing prior-art.md, when it is a result the overseer gate lets through (done or nothing-found).
function passingResult(file) {
  const first = String(readIfExists(file) || '').split('\n')[0];
  const m = /^searched: \d{4}-\d{2}-\d{2} status: (done|nothing-found)$/.exec(first);
  return m ? m[1] : null;
}

// Each batch is numbered locally 0..n-1 (the model once answered a batch of rows 114-152 with i=0..38 and every label was
// thrown away as "not in the batch"); a label is kept only when its number is a row of the batch AND the echoed name is that
// row's name, so a slipped number leaves a row unlabelled, never mislabelled. Rows a batch left unlabelled are asked again, only
// those, once and then for as long as each new answer labels at least one more. Labels already given are kept whatever happens later.
// The model sometimes echoes "repo" for the row "owner/repo" (every label of two searches, 2026-12-13). A name without an owner
// is that row's name only when no differently named row in the same prompt has that repo name: otherwise a slipped number could
// put one repo's label on another, so it is discarded.
const normName = (s) => String(s || '').trim().toLowerCase();
const repoName = (s) => normName(s).split('/').pop();
// Is `echoed` the name of names[k]? `names` are the rows shown in the prompt, in its numbering.
function namesRow(echoed, names, k) {
  const e = normName(echoed);
  const own = normName(names[k]);
  if (e.includes('/')) return e === own;
  return e === repoName(own) && names.every((n) => repoName(n) !== e || normName(n) === own);
}

// The label entries of one answer. An answer cut off at the token limit is not valid JSON; its complete entries are still read
// (the rows after the cut are asked again).
function parseLabelList(raw) {
  const out = parseJsonObject(raw);
  if (out && Array.isArray(out.labels)) return out.labels;
  return (String(raw || '').match(/\{[^{}]*\}/g) || []).map(parseJsonObject).filter(Boolean);
}

async function labelRows(rows, featureText, callModel, featuresRoot, slug) {
  const labelled = rows.map((r) => ({ ...r, label: null, reason: null }));
  const batches = [];
  let batch = [];
  let size = 0;
  rows.forEach((row, i) => {
    const d = describeRow(i, row);
    if (batch.length && size + d.length > LABEL_BATCH_BUDGET_CHARS) {
      batches.push(batch);
      batch = [];
      size = 0;
    }
    batch.push(i);
    size += d.length;
  });
  if (batch.length) batches.push(batch);
  // Asks the model about the rows at `idx` (global row indexes), numbered 0..n-1 in the prompt. Returns false when the queue is busy.
  const ask = async (idx) => {
    let raw;
    try {
      raw = await callModel(buildLabelPrompt(featureText, idx.map((g, k) => describeRow(k, rows[g]))), { phase: 'label' });
    } catch (err) {
      if (!isArbiterWait(err)) throw err;
      return false; // the queue is busy: keep the labels written so far, leave the rest unlabelled
    }
    writeRawLog(featuresRoot, slug, 'label', raw);
    const names = idx.map((g) => rows[g].name);
    for (const l of parseLabelList(raw)) {
      const k = Number(l && l.i);
      const label = String((l && l.label) || '').trim().toLowerCase();
      if (!Number.isInteger(k) || k < 0 || k >= idx.length || !LABELS.includes(label) || !namesRow(l.name, names, k)) continue;
      labelled[idx[k]].label = label;
      labelled[idx[k]].reason = oneLine(l.reason) || 'no reason given';
    }
    return true;
  };
  const unlabelled = (idx) => idx.filter((g) => !labelled[g].label);
  let gpuBusy = false;
  let error = null;
  try {
    for (const b of batches) {
      if (!(await ask(b))) { gpuBusy = true; break; }
      let left = unlabelled(b);
      while (left.length) {
        if (!(await ask(left))) { gpuBusy = true; break; }
        const still = unlabelled(left);
        if (still.length === left.length) break; // no progress: the model will not label these
        left = still;
      }
      if (gpuBusy) break;
    }
  } catch (err) {
    error = err; // the caller records it; the labels of the earlier answers stay
  }
  const missing = labelled.filter((r) => !r.label).length;
  return { labelled, missing, gpuBusy, error };
}

function toWriterRow(row) {
  return {
    name: row.name,
    url: row.url,
    label: row.label || 'learn',
    license: row.license || 'none',
    stars: row.stars == null ? 'unknown' : row.stars,
    lastCommit: row.lastCommit || 'unknown',
    reason: row.reason || 'not labelled',
  };
}

// ---------- raw answer logging ----------

// Logs the raw model response for a phase to <featuresRoot>/<slug>/.prior-art/<ISO time>.log.
// Each call appends a <<RAW>> block with phase, retry count, the raw answer, and parse outcome.
function writeRawLog(featuresRoot, slug, phase, raw, { parseResult, parseError, retry } = {}) {
  const logDir = path.join(featuresRoot, slug, '.prior-art');
  fs.mkdirSync(logDir, { recursive: true });
  const now = new Date();
  const logFile = path.join(logDir, `${now.toISOString()}.log`);
  const lines = [];
  lines.push(`<<RAW phase=${phase}>>`);
  if (retry !== undefined) lines.push(`retry: ${retry}`);
  lines.push(`answer: ${raw}`);
  if (parseResult !== undefined) lines.push(`parsed: ${JSON.stringify(parseResult)}`);
  if (parseError) lines.push(`parse error: ${parseError}`);
  lines.push(`<<END RAW>>`);
  fs.appendFileSync(logFile, lines.join('\n') + '\n');
  return path.basename(logFile);
}

// ---------- the task ----------

async function runFeatureSearch(opts) {
  const { featuresRoot, slug } = opts;
  if (!featuresRoot || !slug) throw new Error('runFeatureSearch needs featuresRoot and slug');
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(slug) || slug.includes('..')) throw new Error(`bad slug ${slug}`);
  const items = opts.items && opts.items.length ? opts.items : null;
  const file = path.join(featuresRoot, slug, 'prior-art.md');
  if (items && !fs.existsSync(file)) throw new Error(`--items needs an existing ${file}; run the full search first`);

  const now = opts.now || Date.now;
  const sleep = opts.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const callModel = opts.callModel || defaultCallModel();
  const execGh = opts.gh || defaultExecGh();
  const fetchFn = opts.fetch || defaultFetch();
  let login = null;
  const ownerLogin = async () => {
    if (!login) login = String(await execGh(['api', 'user', '--jq', '.login'])).trim();
    return login;
  };
  const runners = makeSourceRunners({ execGh, fetchFn, reposRoot: opts.reposRoot, leadsPath: opts.leadsPath, ownerLogin });

  const featureText = readFeatureText(featuresRoot, slug, items);
  const day = new Date(now()).toISOString().slice(0, 10);

  let status;
  let ran = [];
  let rows = [];
  let queries = [];
  let queryText = '';
  try {
    queryText = await callModel(buildQueryPrompt(featureText), { phase: 'queries' });
    queries = parseQueries(queryText);
    if (!queries.length) {
      // Log the raw answer from the first attempt.
      const logName = writeRawLog(featuresRoot, slug, 'queries', queryText, { parseError: 'parser returned zero queries' });
      // Single retry: quote the parse error back to the model and ask again.
      const retryPrompt = [
        'You previously failed to produce valid search queries. The parser rejected the response and returned zero queries.',
        'Original response (first 500 chars):',
        queryText.slice(0, 500),
        'Sources to use: ' + SOURCES.join(', ') + '.',
        'Sources are hyphen-separated lowercase words: github-repos, github-code, own-repos, scouted, npm, pypi, huggingface.',
        'Answer with JSON only: {"queries":[{"source":"github-repos","text":"keyword query"}]}',
        '',
        featureText,
      ].join('\n');
      const retryText = await callModel(retryPrompt, { phase: 'queries' });
      queries = parseQueries(retryText);
      if (!queries.length) {
        // Log the raw answer from the retry.
        writeRawLog(featuresRoot, slug, 'queries', retryText, { retry: 1, parseError: 'parser returned zero queries after retry' });
        // Failed line includes the first 300 chars of the original raw answer.
        ran.push({ source: 'model', text: 'query writing', error: `the model wrote no usable queries after retry (raw: ${queryText.slice(0, 300)})` });
      }
    }
  } catch (err) {
    // Log the raw answer from the failed call.
    const overflowNote = err && err.overflowError ? `; haiku overflow failed: ${oneLine(err.overflowError.message).slice(0, 300)}` : '';
    writeRawLog(featuresRoot, slug, 'queries', queryText, { parseError: `${oneLine(err && err.message)}${overflowNote}` });
    if (isArbiterWait(err)) {
      // The GPU queue was busy: the model never ran. A result the gate already lets through is kept unchanged; otherwise the search is
      // written failed, which the overseer re-runs on its next pass (the gate's search-failed-retry-required).
      const kept = passingResult(file);
      if (kept) return { file, status: kept, queries: [], rows: [], kept: true };
      ran = [{ source: 'model', text: 'query writing', error: `GPU busy, the model did not run (${oneLine(err.message).slice(0, 200)}); retried on the overseer's next pass` }];
    } else {
      ran = [{ source: 'model', text: 'query writing', error: oneLine(err && err.message).slice(0, 300) || 'error' }];
    }
  }
  let longZero = false;
  if (queries.length) {
    const pr = await runQueries(queries, { runners, pace: makePacer({ now, sleep }), sleep });
    ran = pr.ran;
    rows = pr.rows;
    longZero = pr.longZero;
    if (rows.length) {
      await addReadmes(rows, execGh);
      try {
        const { labelled, missing, gpuBusy, error } = await labelRows(rows, featureText, callModel, featuresRoot, slug);
        rows = labelled.map((r) => (r.label ? applyLicenseRule(r) : (gpuBusy ? { ...r, reason: 'not labelled yet (GPU busy)' } : r)));
        // Some rows the model skipped do not fail a partly labelled search (it would search and label everything again);
        // a search with no label at all, or a model call that threw, is still failed.
        if (error) ran.push({ source: 'model', text: 'labelling', error: oneLine(error.message).slice(0, 300) || 'error' });
        else if (gpuBusy) ran.push({ source: 'model', text: `labels: pending (GPU busy), ${missing} of ${rows.length} result(s) not labelled yet` });
        else if (missing === rows.length) ran.push({ source: 'model', text: 'labelling', error: `the model left ${missing} result(s) unlabelled` });
        else if (missing) ran.push({ source: 'model', text: `labels: ${missing} of ${rows.length} result(s) not labelled, the model skipped them` });
      } catch (err) {
        ran.push({ source: 'model', text: 'labelling', error: oneLine(err && err.message).slice(0, 300) || 'error' });
      }
    }
  }
  // Design D4: say which model steps ran on the Haiku overflow because the local GPU was busy.
  if (callModel.overflowed && callModel.overflowed.length) ran.push({ source: 'model', text: `haiku (overflow) for ${callModel.overflowed.join(', ')}: the local GPU was busy` });
  // ... and why an overflow that was tried did not answer. No `error` field: the busy handling above alone decides the status.
  for (const [phase, why] of callModel.overflowFailed || []) ran.push({ source: 'model', text: `haiku overflow failed for ${phase}: ${why}` });
  // Any query or model step that did not complete makes the whole search failed (retried later), never nothing-found.
  if (ran.some((q) => q.error)) status = 'failed';
  else status = rows.length ? 'done' : (longZero ? 'failed' : 'nothing-found');

  const results = { all: { status: status === 'failed' ? 'failed' : 'done', rows: rows.map(toWriterRow) } };
  if (!items) {
    writePriorArt({ featuresRoot, slug, isoDate: day, queries: ran, results, status });
  } else {
    const block = buildContent(day, status, ran, results).replace(/^searched: (\S+) status: (\S+)/, `searched: $1 status: $2 items: ${items.join(',')}`);
    const existing = fs.readFileSync(file, 'utf8');
    writeAtomicSync(file, `${existing.replace(/\n*$/, '\n')}\n${block}`);
  }
  return { file, status, queries: ran, rows };
}

module.exports = {
  runFeatureSearch,
  isPermissiveLicense,
  applyLicenseRule,
  extractChecklistItems,
  readFeatureText,
  parseQueries,
  statsLine,
  answerText,
  defaultCallModel,
  overflowFor,
  QUERY_SCHEMA,
  makePacer,
  SOURCES,
  PACE,
};
