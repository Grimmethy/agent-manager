'use strict';

// A codebase map for a repo that has none, in the form of docs/agents/codebase-map.md of agent-manager: tables whose last column,
// Context, holds [[slug]] links to the index pages. The structure comes from the index plan, the lines from describeFiles.
// A map that exists is never written over. The pages go out through publishPages, on the normal branch and merge path.
//
//   node src/wiki-index/codebase-map.js <repo folder> [--pipeline-dir <folder>]     run when a repo is registered or created
//
// Run as a command it publishes only when the roll-out switch is on (src/wiki-index/state.js rolloutMode), else it builds in the
// state folder. It also records which repos have no map (src/wiki-index/map-status.js).

const fs = require('fs');
const path = require('path');
const { generateRepoIndex, baseRef, committed } = require('./generate.js');
const { resolveHead, hasFile } = require('./remote-head.js');
const { oneLine } = require('./render.js');
const { publishPages } = require('./publish.js');
const { mapStatus } = require('./map-status.js');
const state = require('./state.js');
const { MAP_REL } = require('../codebase-map-check.js');

// A repo with an origin has a map when origin's base head has one (its checkout may lag); a repo with no origin is read in place.
function exists(repoRoot, head) {
  if (head && head.kind === 'ref') return hasFile(repoRoot, head.ref, MAP_REL);
  return fs.existsSync(path.join(repoRoot, MAP_REL)) || committed(repoRoot, baseRef(repoRoot), MAP_REL) !== '';
}
const cell = (text) => oneLine(text).replace(/\|/g, '/');
// A pipe is escaped as markdown tables need it; a name with a backtick or a newline cannot stand in a code span.
const fileCell = (file) => (/[`\r\n]/.test(file) ? cell(file) : `\`${file.replace(/\|/g, '\\|')}\``);

// plan: the pages of planPages. lines: { path: description }. -> { text, rows, undescribed }
function mapText(repoName, plan, lines) {
  const out = ['# Codebase Map', '', `Where each file of ${repoName} is, and what it is for. Written once by the wiki index from git's file list; add or correct`,
    'rows by hand. The last column of each table, Context, holds wiki links only.', ''];
  let rows = 0;
  let undescribed = 0;
  let section = 0;
  const table = (title, body) => {
    if (!body.length) return;
    section += 1;
    out.push(`## Section ${section} \u2014 ${title}`, '', '| File | What it is for | Context |', '|---|---|---|', ...body, '');
  };
  const row = (file, slug) => {
    const line = Object.prototype.hasOwnProperty.call(lines, file) ? cell(lines[file]) : '';
    rows += 1;
    if (!line) undescribed += 1;
    return `| ${fileCell(file)} | ${line || '\u2014'} | [[${slug}]] |`;
  };
  const [map, ...areas] = plan;
  table('files with no area page', map.files.map((f) => row(f, map.slug)));
  for (const area of areas) {
    table(area.folder === '' ? 'root folder' : `\`${area.folder}/\``, area.sections.flatMap((s) => s.files).map((f) => row(f, area.slug)));
  }
  table('folders of binary or data files', map.folderRows.map((r) => `| \`${r.folder || '.'}/\` | ${r.count} binary or data file(s) | [[${map.slug}]] |`));
  return { text: `${out.join('\n').trimEnd()}\n`, rows, undescribed };
}

// options: { env?, call?, built? (the answer of generateRepoIndex), publish? (default true), pipelineDir? }
// -> { ok, written, reason?, page?: { path, text }, rows?, undescribed?, published? }
async function writeMapIfMissing(repoRoot, options = {}) {
  const env = options.env || process.env;
  const mode = state.indexMode(env);
  if (mode === 'off') return { ok: true, written: false, reason: 'WIKI_INDEX is off' };
  const head = (options.built && options.built.head) || options.head || resolveHead(repoRoot);
  if (head.kind === 'unreadable') return { ok: false, written: false, reason: head.reason };
  if (exists(repoRoot, head)) return { ok: true, written: false, reason: 'a map already exists' };
  const built = options.built || await generateRepoIndex(repoRoot, { env, call: options.call, head });
  if (!built.plan) return { ok: false, written: false, reason: (built.failed && built.failed[0] && built.failed[0].reason) || 'no index was built' };
  const made = mapText(built.repoName, built.plan, built.lines);
  const page = { path: MAP_REL, text: made.text };
  state.writeText(path.join(state.stateDir(env), built.repoName, 'pages', MAP_REL), made.text);
  const out = { ok: true, written: true, page, rows: made.rows, undescribed: made.undescribed };
  if (mode === 'on' && options.publish !== false) {
    // The index pages the Context column links to go out on the same branch.
    out.published = publishPages(repoRoot, [...built.changed, page], { env, pipelineDir: options.pipelineDir });
    if (!out.published.ok) return { ...out, ok: false, reason: out.published.reason };
  }
  return out;
}

module.exports = { writeMapIfMissing, mapText };

if (require.main === module) {
  const argv = process.argv.slice(2);
  const at = argv.indexOf('--pipeline-dir');
  const pipelineDir = (at >= 0 && argv[at + 1]) || process.env.AGENT_MANAGER_PIPELINE_DIR;
  if (!argv[0] || argv[0].startsWith('--')) {
    console.error('usage: node src/wiki-index/codebase-map.js <repo folder> [--pipeline-dir <folder>]');
    process.exitCode = 2;
  } else {
    state.pinArbiter(process.env);
    // The arbiter's pipeline folder is the caller's, else this checkout's; the task record of a publish goes into the repo's own.
    const env = { ...process.env, WIKI_INDEX: state.rolloutMode(process.env), AGENT_MANAGER_PIPELINE_DIR: process.env.AGENT_MANAGER_PIPELINE_DIR || path.resolve(__dirname, '..', '..') };
    writeMapIfMissing(path.resolve(argv[0]), { env, pipelineDir }).then((r) => {
      const { page, ...rest } = r;
      const status = mapStatus({ env });
      if (!status.ok) console.error(status.reason);
      process.stdout.write(`${JSON.stringify({ mode: env.WIKI_INDEX, ...rest })}\n`);
      process.exitCode = r.ok ? 0 : 1;
    }).catch((e) => { console.error(e.message); process.exitCode = 1; });
  }
}
