// Size facts about the files a task names (plan-split-patterns FF-3): a task that names a long function or a large file is far more likely to
// split in the middle of a build, so the plan and the preliminary size check are told the sizes. Uses the project's own size limits.

const fs = require('fs');
const path = require('path');
const { countLines, findLongFunctions } = require('./sdk/size-limits.js');
const { resolveGroundingRef, readFileAtRef } = require('./stacked-grounding.js');

const PATH_RE = /(?<![\w./-])((?:[\w.-]+\/)+[\w.-]+\.(?:js|jsx|ts|tsx|py|rs|sh|html|css))(?![\w-])/g;
const CREATE_RE = /create\s+`([^`\n]+)`/gi;

// Returns { lines: one per named file, large: the subset that is over a limit or holds a long function }.
// A piece of a stacked hub names files that exist only on the hub's shared stacked branch (its siblings' work, not yet on main): readFile(rel) reads
// them from that branch (stackedFileReader below); a file it cannot give is looked for in the checkout as before.
function namedFileSizes(texts, { repoRoot, readFile } = {}) {
  const out = { lines: [], large: [] };
  if (!repoRoot) return out;
  const text = texts.filter((t) => typeof t === 'string').join('\n');
  const creates = new Set([...text.matchAll(CREATE_RE)].map((m) => m[1]));
  const root = path.resolve(repoRoot);
  for (const rel of new Set([...text.matchAll(PATH_RE)].map((m) => m[1]))) {
    const abs = path.resolve(root, rel);
    if (!abs.startsWith(root + path.sep)) continue;
    let content;
    try {
      const staged = readFile ? readFile(rel) : null;
      content = typeof staged === 'string' ? staged : fs.readFileSync(abs, 'utf8');
    } catch {
      if (!creates.has(rel)) out.lines.push(`${rel}: not found`);
      continue;
    }
    const total = countLines(content);
    const long = findLongFunctions(content, rel).map((f) => `${f.name} ${f.lines} lines (from line ${f.startLine})`);
    const line = `${rel}: ${total} lines${long.length ? `; long functions: ${long.join(', ')}` : ''}`;
    out.lines.push(line);
    if (long.length || total > (Number(process.env.AGENT_MANAGER_MAX_FILE_LINES) || 500)) out.large.push(line);
  }
  return out;
}

// The reader for a task of a stacked hub: files at the tip of its stacked branch on origin. null for any other task, which keeps today's behaviour.
function stackedFileReader(task, repoRoot, { resolveRef = resolveGroundingRef, readAt = readFileAtRef } = {}) {
  const ref = resolveRef(task, repoRoot);
  return ref ? (rel) => readAt(repoRoot, ref, rel) : null;
}

module.exports = { namedFileSizes, stackedFileReader };
