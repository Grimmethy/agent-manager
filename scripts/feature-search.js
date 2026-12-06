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
const { getConfig } = require('../src/config.js');
const { runFeatureSearch } = require('../src/search/feature-search.js');

function parseArgs(argv) {
  const out = { slug: null, items: null, featuresRoot: null, project: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--items') out.items = String(argv[++i] || '').split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--features-root') out.featuresRoot = argv[++i];
    else if (a === '--project') out.project = argv[++i];
    else if (!a.startsWith('--') && !out.slug) out.slug = a;
    else throw new Error(`unknown argument ${a}`);
  }
  if (!out.slug && !out.project) throw new Error('usage: feature-search.js <slug> [--items FF-3,FF-4] [--features-root DIR] [--project MASTER-REPO]');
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

  // If --project is specified, run the project research flow
  if (args.project) {
    const { defaultWebSearch, defaultWebFetch } = require('../src/search/web-tools.js');
    try {
      // Check if web tools are installed by calling the default functions
      defaultWebSearch();
      defaultWebFetch();
    } catch (e) {
      process.stderr.write(`${e.message}\n`);
      process.exit(2);
    }

    const { runProjectResearch } = require('../src/search/project-research-runner.js');
    try {
      const r = await runProjectResearch({
        webSearch: defaultWebSearch,
        webFetch: defaultWebFetch,
        callModel: require('../src/search/call-model.js').defaultCallModel,
        masterRepo: args.project,
      });
      process.stdout.write(`${JSON.stringify({ project: args.project, status: r.status, files: r.files.length, proposed: r.proposed.count, grill: r.grill.appended })}\n`);
    } catch (e) {
      process.stderr.write(`project-research: ${e && e.message}\n`);
      process.exit(2);
    }
    return;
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
  } catch (e) {
    process.stderr.write(`feature-search: ${e && e.message}\n`);
    process.exit(2);
  }
}

if (require.main === module) main();

module.exports = { parseArgs };
