'use strict';

// grill orient stage (FF-1): one Feature Forge slug -> features/<slug>/grill/facts.md.
// Facts only: the stage never asks a question. Inputs come from the features root and the target repo.
// The model is injected: the caller passes the Opus gateway call configured under G6, so nothing here
// names a model, a context size or a server option. It runs once per call; the caller starts it when a grill run begins.

const fs = require('node:fs');
const path = require('node:path');

const SCAN_EXTS = ['.js', '.cjs', '.mjs', '.py', '.ts', '.rs', '.md', '.json'];
const SKIP_DIRS = ['node_modules', '.git', 'dist', 'build', 'coverage', 'target'];
const MAX_TERMS = 30;
const MAX_HITS = 40;
const MAX_FILE_BYTES = 512 * 1024;
const MAX_PROMPT_CHARS = 12000;

function readIfExists(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return '';
    throw err;
  }
}

// Backtick-quoted tokens in the feature text are the names it points at (files, symbols).
function namedTerms(text) {
  const seen = new Set();
  const out = [];
  for (const m of String(text).matchAll(/`([^`\n]{3,80})`/g)) {
    const t = m[1].trim();
    if (seen.has(t)) continue;
    seen.add(t);
    out.push(t);
    if (out.length >= MAX_TERMS) break;
  }
  return out;
}

function listFiles(dir, out) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (!SKIP_DIRS.includes(e.name) && !e.name.startsWith('.')) listFiles(full, out);
    } else if (e.isFile() && SCAN_EXTS.includes(path.extname(e.name))) {
      out.push(full);
    }
  }
  return out;
}

// Literal line matches of the named terms in the target repo (no model involved).
function scanRepo(repoRoot, names) {
  const hits = [];
  if (!names.length) return hits;
  for (const file of listFiles(repoRoot, [])) {
    if (fs.statSync(file).size > MAX_FILE_BYTES) continue;
    const lines = readIfExists(file).split('\n');
    for (let i = 0; i < lines.length && hits.length < MAX_HITS; i++) {
      const low = lines[i].toLowerCase();
      const term = names.find((t) => low.includes(t.toLowerCase()));
      if (term) {
        hits.push({
          rel: path.relative(repoRoot, file).split(path.sep).join('/'),
          line: i + 1,
          term,
          text: lines[i].trim().slice(0, 160),
        });
      }
    }
    if (hits.length >= MAX_HITS) break;
  }
  return hits;
}

function wordsOf(slug) {
  return slug.split('-').filter((w) => w.length >= 4);
}

// Other Feature Forge entries whose name shares a word with this slug.
function relatedFeatures(featuresRoot, slug) {
  const words = wordsOf(slug);
  return fs.readdirSync(featuresRoot, { withFileTypes: true })
    .filter((e) => e.isDirectory() && e.name !== slug && words.some((w) => e.name.includes(w)))
    .map((e) => e.name)
    .sort();
}

// Open queue tasks (supplied by the caller) whose title or id shares a word with this slug.
function relatedTasks(tasks, slug) {
  const words = wordsOf(slug);
  return (Array.isArray(tasks) ? tasks : [])
    .filter((t) => t && words.some((w) => String(t.title || '').toLowerCase().includes(w) || String(t.id || '').toLowerCase().includes(w)))
    .map((t) => `${t.id} [${t.state || 'unknown'}] ${t.title || ''}`.trim());
}

function buildPrompt({ slug, request, plan, checklist, priorArt, hits }) {
  const hitText = hits.map((h) => `${h.rel}:${h.line} ${h.text}`).join('\n') || 'none';
  return [
    'You are gathering FACTS about one software feature before anyone builds it.',
    'Ask NO questions. Propose NO design. Use only the material below, and say "unconfirmed" when you cannot confirm something.',
    'Answer with JSON only: {"currentState":"2-4 sentences on what exists now that is relevant","openUnknowns":["..."]}',
    '',
    `== slug == ${slug}`,
    `== request.md ==\n${request}`,
    `== plan.md ==\n${plan || 'missing'}`,
    `== checklist.md ==\n${checklist || 'missing'}`,
    `== prior-art.md ==\n${priorArt || 'none'}`,
    `== code hits ==\n${hitText}`,
  ].join('\n').slice(0, MAX_PROMPT_CHARS);
}

function parseModelFacts(text) {
  const s = String(text || '');
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  let obj = null;
  if (start !== -1 && end > start) {
    try {
      obj = JSON.parse(s.slice(start, end + 1));
    } catch (err) {
      obj = null;
    }
  }
  if (!obj) {
    return { currentState: 'unconfirmed', openUnknowns: [`model answer was not JSON: ${s.trim().slice(0, 200)}`] };
  }
  return {
    currentState: String(obj.currentState || 'unconfirmed').trim(),
    openUnknowns: Array.isArray(obj.openUnknowns) ? obj.openUnknowns.map((u) => String(u).trim()).filter(Boolean) : [],
  };
}

function renderFacts(f) {
  const bullets = (items, empty) => (items.length ? items.map((i) => `- ${i}`) : [`- ${empty}`]);
  return [
    `# Facts: ${f.slug}`,
    '',
    '## CURRENT STATE',
    f.currentState,
    '',
    '## KEY FILES/SYMBOLS',
    ...(f.hits.length ? f.hits.map((h) => `- ${h.rel}:${h.line} -- matches ${h.term}: ${h.text}`) : ['- none found']),
    '',
    '## EXISTING ENTRIES/TASKS',
    ...bullets([...f.related.map((r) => `Feature Forge entry ${r}`), ...f.tasks.map((t) => `queue task ${t}`)], 'none found'),
    '',
    '## PRIOR ART',
    f.priorArt.trim() || 'none recorded (no prior-art.md)',
    '',
    '## OPEN UNKNOWNS',
    ...bullets(f.unknowns, 'none'),
    '',
  ].join('\n');
}

// opts: { slug, featuresRoot, repoRoot, model(prompt) -> Promise<string>, listTasks?() -> Promise<[{id,title,state}]> }
// Throws before any model call or write when request.md is missing.
async function runOrientStage(opts = {}) {
  const { slug, featuresRoot, repoRoot, model, listTasks } = opts;
  if (typeof slug !== 'string' || !slug || path.basename(slug) !== slug || slug === '.' || slug === '..') {
    throw new Error('grill orient: a plain feature slug is required');
  }
  if (!featuresRoot) throw new Error('grill orient: featuresRoot is required');
  if (!repoRoot || !fs.existsSync(repoRoot)) throw new Error(`grill orient: repoRoot does not exist: ${repoRoot}`);
  if (typeof model !== 'function') throw new Error('grill orient: a model function is required (injected by the caller)');

  const dir = path.join(featuresRoot, slug);
  const requestPath = path.join(dir, 'request.md');
  if (!fs.existsSync(requestPath)) {
    throw new Error(`grill orient: request.md not found for slug '${slug}' at ${requestPath}`);
  }
  const request = readIfExists(requestPath);
  const plan = readIfExists(path.join(dir, 'plan.md'));
  const checklist = readIfExists(path.join(dir, 'checklist.md'));
  const priorArt = readIfExists(path.join(dir, 'prior-art.md'));
  const unknowns = [];
  if (!plan.trim()) unknowns.push('plan.md is missing or empty');
  if (!checklist.trim()) unknowns.push('checklist.md is missing or empty');

  const hits = scanRepo(repoRoot, namedTerms(`${request}\n${plan}\n${checklist}`));
  const related = relatedFeatures(featuresRoot, slug);
  const tasks = typeof listTasks === 'function' ? relatedTasks(await listTasks(), slug) : [];

  const facts = parseModelFacts(await model(buildPrompt({ slug, request, plan, checklist, priorArt, hits })));
  unknowns.push(...facts.openUnknowns);

  const text = renderFacts({ slug, currentState: facts.currentState, hits, related, tasks, priorArt, unknowns });
  const grillDir = path.join(dir, 'grill');
  fs.mkdirSync(grillDir, { recursive: true });
  const file = path.join(grillDir, 'facts.md');
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
  return { file, hits: hits.length, related: related.length, tasks: tasks.length };
}

module.exports = { runOrientStage, namedTerms };
