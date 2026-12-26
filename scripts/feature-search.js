#!/usr/bin/env node
'use strict';

// feature-search.js -- run the feature_search task for ONE Feature Forge feature (src/search/feature-search.js).
//
//   node scripts/feature-search.js <slug> [--items FF-3,FF-4] [--features-root DIR]
//
// Writes <features-root>/<slug>/prior-art.md (per-feature data in the feature-forge repo, created at run time);
// with --items it appends a dated block for those checklist items to the existing file.
// Defaults (beside this repo, like config.js's projectSearchIndexPath):
//   features root  $FEATURE_SEARCH_FEATURES_ROOT or <parent of repoRoot>/feature-forge/features
//   local repos    <parent of repoRoot>           (own-repos README grep)
//   scouted leads  config projectSearchIndexPath  (UsefulProjectIndex/INDEX.md)
// Prints one JSON line {slug, file, status, queries, results}. Exit 0 when prior-art.md was written
// (status done, nothing-found or failed), 2 on a usage error or when nothing could be written.

const path = require('path');
const { spawnSync } = require('child_process');
const { getConfig } = require('../src/config.js');
const { runFeatureSearch } = require('../src/search/feature-search.js');

function parseArgs(argv) {
  const out = { slug: null, items: null, featuresRoot: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--items') out.items = String(argv[++i] || '').split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--features-root') out.featuresRoot = argv[++i];
    else if (!a.startsWith('--') && !out.slug) out.slug = a;
    else throw new Error(`unknown argument ${a}`);
  }
  if (!out.slug) throw new Error('usage: feature-search.js <slug> [--items FF-3,FF-4] [--features-root DIR]');
  if (out.items && !out.items.length) throw new Error('--items needs at least one item id');
  return out;
}

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    process.exit(2);
  }
  const cfg = getConfig();
  const githubRoot = path.dirname(cfg.repoRoot);
  const featuresRoot = args.featuresRoot || process.env.FEATURE_SEARCH_FEATURES_ROOT || path.join(githubRoot, 'feature-forge', 'features');
  try {
    const r = await runFeatureSearch({
      featuresRoot,
      slug: args.slug,
      items: args.items,
      reposRoot: githubRoot,
      leadsPath: cfg.projectSearchIndexPath,
    });
    process.stdout.write(`${JSON.stringify({ slug: args.slug, file: r.file, status: r.status, queries: r.queries.length, results: r.rows.length })}\n`);
    runDecision({ featuresRoot, status: r.status });
  } catch (e) {
    process.stderr.write(`feature-search: ${e && e.message}\n`);
    process.exit(2);
  }
}

if (require.main === module) main();

// The adopt-or-build decision after one finished search. Runs once, only for status done; the search result
// stands whatever happens here. The command is safe to repeat (it skips what is already decided).
function runDecision({ featuresRoot, status, spawn = spawnSync }) {
  if (status !== 'done') return;
  try {
    const root = path.resolve(featuresRoot);
    const cwd = path.dirname(root);
    const res = spawn('python3', ['-B', '-m', 'server.core.adopt_decide', '--backfill', '--root', root], {
      cwd,
      timeout: 120000,
      shell: false,
      stdio: ['ignore', 'inherit', 'pipe'],
    });
    let why = null;
    if (res.error) {
      if (res.error.code === 'ETIMEDOUT') why = 'timed out';
      else if (res.error.code === 'ENOENT') why = 'python3 not found';
      else why = res.error.message;
    } else if (res.signal) why = res.signal === 'SIGTERM' ? 'timed out' : `killed by ${res.signal}`;
    else if (res.status !== 0) why = `exit ${res.status}`;
    if (why) process.stderr.write(`feature-search: decision not made: ${why}\n`);
  } catch (e) {
    process.stderr.write(`feature-search: decision not made: ${e && e.message}\n`);
  }
}

module.exports = { parseArgs, runDecision };
