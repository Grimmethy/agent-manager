'use strict';

// Grill stage 5 (FF-3): items - the decisions become proposed checklist items, and every path and test command in each item is checked against the target repo.
// Reads decisions.md and facts.md from features/<slug>/grill/, asks the injected model (the Opus gateway call configured under G6, as the frontier stage does) for items,
// then checks each item:
//   - its title is at most 120 characters (Feature Forge drops longer titles silently);
//   - every repo path its body names exists on origin/<base> of the target repo, unless the body marks it as created ("create `path`" or "path (create)");
//   - every test command it names is run in a scratch checkout when a runner is given, otherwise flagged "not run".
// An item that fails a check is MARKED (a "CHECK:" line is added to its body and it is listed in `flags`), never dropped.
// Output: features/<slug>/grill/items-proposal.json in Feature Forge's checklist-diff proposal format ({"ops": [{"op": "add", "title", "body", "premium"}]},
// the format server/core/checklist.py preview/apply in feature-forge read), handed to writeProposal for the owner to apply. Nothing is filed here.

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const MAX_TITLE = 120;
// Repo paths named in an item body: segments with a slash and a file extension, or a known top-level folder. Backticks are optional.
const PATH_RE = /(?:^|[\s`'"(])((?:src|bin|scripts|python|server|web|tests?|docs|Docs|lib|config)\/[A-Za-z0-9_.\-/]+\.[A-Za-z0-9]+)/g;
// Test commands: a line or backticked span starting with one of these runners.
const TEST_RE = /`((?:node --test|npm test|python3? -m (?:unittest|pytest)|\.venv\/bin\/python -m unittest|pytest)[^`\n]*)`|^\s*(?:Tests?|Run):\s*((?:node --test|npm test|python3? -m (?:unittest|pytest)|\.venv\/bin\/python -m unittest|pytest)[^\n]*)$/gm;

function readIfExists(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return '';
    throw err;
  }
}

function buildPrompt({ slug, facts, decisions }) {
  return [
    `You are writing CHECKLIST ITEMS for a feature from its grill decisions.`,
    `One item per change. Each body has the lines: Repo: <repo>, SAW, WANTED (exact files and functions), ACCEPTANCE (with the exact test command),`,
    `and "Do NOT decompose." when it is one change. Titles at most ${MAX_TITLE} characters. Mark every NEW file as "create \`path\`".`,
    `Answer with JSON only: {"items":[{"title":"...","repo":"...","body":"...","premium":false}]}`,
    '',
    `== slug == ${slug}`,
    `== decisions.md ==`,
    decisions || '(no decisions)',
    `== facts.md ==`,
    facts || '(no facts.md)',
  ].join('\n').slice(0, 16000);
}

function parseModelItems(text) {
  const s = String(text || '');
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  let obj = null;
  if (start !== -1 && end > start) {
    try {
      obj = JSON.parse(s.slice(start, end + 1));
    } catch {
      obj = null;
    }
  }
  if (!obj || !Array.isArray(obj.items)) return [];
  return obj.items
    .filter((it) => it && typeof it.title === 'string' && typeof it.body === 'string' && it.title.trim() && it.body.trim())
    .map((it) => ({ title: it.title.trim(), body: it.body.trim(), repo: typeof it.repo === 'string' ? it.repo.trim() : '', premium: it.premium === true }));
}

function namedPaths(body) {
  const out = new Set();
  for (const m of String(body).matchAll(PATH_RE)) out.add(m[1].replace(/[.,;:)]+$/, ''));
  return [...out];
}

function createdPaths(body) {
  const out = new Set();
  const text = String(body);
  for (const m of text.matchAll(/create\s+`([^`]+)`/gi)) out.add(m[1].trim());
  for (const m of text.matchAll(/`?([A-Za-z0-9_.\-/]+\.[A-Za-z0-9]+)`?\s*\((?:create|new)\)/gi)) out.add(m[1].trim());
  return out;
}

function namedTestCommands(body) {
  const out = new Set();
  for (const m of String(body).matchAll(TEST_RE)) out.add((m[1] || m[2]).trim());
  return [...out];
}

// The default existence check: `git cat-file -e origin/<base>:<path>` in the target repo (read-only).
function gitPathExists(repoRoot, base, file) {
  try {
    execFileSync('git', ['-C', repoRoot, 'cat-file', '-e', `origin/${base}:${file}`], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

// checkItem(item, { pathExists(path) -> bool, runTest(cmd) -> {ok, detail} | undefined }) -> { problems: [...], tests: [{cmd, result}] }
function checkItem(item, deps = {}) {
  const problems = [];
  if (item.title.length > MAX_TITLE) problems.push(`title is ${item.title.length} characters (at most ${MAX_TITLE})`);
  const created = createdPaths(item.body);
  for (const p of namedPaths(item.body)) {
    if (created.has(p)) continue;
    if (typeof deps.pathExists === 'function' && !deps.pathExists(p)) problems.push(`names ${p}, which does not exist on the base branch (mark it "create \`${p}\`" if it is new)`);
  }
  const tests = [];
  for (const cmd of namedTestCommands(item.body)) {
    if (typeof deps.runTest !== 'function') {
      tests.push({ cmd, result: 'not run' });
      continue;
    }
    const r = deps.runTest(cmd) || {};
    tests.push({ cmd, result: r.ok ? 'passed' : `failed${r.detail ? `: ${r.detail}` : ''}` });
    if (!r.ok) problems.push(`test command fails in a scratch checkout: ${cmd}`);
  }
  if (namedTestCommands(item.body).length === 0) problems.push('names no test command');
  return { problems, tests };
}

// toProposal(items, checks) -> { ops: [{op:'add', title, body, premium}], flags: [{title, problems}] }
function toProposal(items, checks) {
  const ops = [];
  const flags = [];
  items.forEach((it, i) => {
    const { problems, tests } = checks[i];
    const notes = [];
    for (const t of tests) notes.push(`TEST ${t.result}: ${t.cmd}`);
    for (const p of problems) notes.push(`CHECK: ${p}`);
    const body = notes.length ? `${it.body}\n\n${notes.join('\n')}` : it.body;
    ops.push({ op: 'add', title: it.title, body, premium: it.premium === true });
    if (problems.length) flags.push({ title: it.title, problems });
  });
  return { ops, flags };
}

// opts: { slug, featuresRoot, model(prompt) -> Promise<string>, repoRoot, base, pathExists?, runTest?, writeProposal?(slug, proposal) -> Promise<void> }
async function runItemsStage(opts = {}) {
  const { slug, featuresRoot, model, repoRoot, base = 'main', writeProposal } = opts;
  if (typeof slug !== 'string' || !slug || path.basename(slug) !== slug) throw new Error('grill items: a plain feature slug is required');
  if (!featuresRoot) throw new Error('grill items: featuresRoot is required');
  if (typeof model !== 'function') throw new Error('grill items: a model function is required');
  const dir = path.join(featuresRoot, slug, 'grill');
  const decisions = readIfExists(path.join(dir, 'decisions.md'));
  if (!decisions.trim()) throw new Error(`grill items: decisions.md is empty or missing in ${dir}`);
  const facts = readIfExists(path.join(dir, 'facts.md'));

  const items = parseModelItems(await model(buildPrompt({ slug, facts, decisions })));
  const pathExists = opts.pathExists || (repoRoot ? (p) => gitPathExists(repoRoot, base, p) : undefined);
  const checks = items.map((it) => checkItem(it, { pathExists, runTest: opts.runTest }));
  const proposal = toProposal(items, checks);
  const file = path.join(dir, 'items-proposal.json');
  fs.writeFileSync(file, JSON.stringify({ ops: proposal.ops }, null, 2) + '\n', 'utf8');
  if (typeof writeProposal === 'function') await writeProposal(slug, { ops: proposal.ops });
  return { file, items: items.length, flags: proposal.flags };
}

module.exports = { runItemsStage, checkItem, toProposal, parseModelItems, namedPaths, createdPaths, namedTestCommands, MAX_TITLE };
