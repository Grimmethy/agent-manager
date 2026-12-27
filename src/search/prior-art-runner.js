'use strict';

// prior-art-runner.js: orchestrates every prior-art source adapter, runs each
// through runSource, and writes the aggregated results via the writer.
//
//   runPriorArtSearch(opts, adaptersOverride?)
//     -> Promise<{ file, status, results }>
//
// `opts` must include: featuresRoot, slug, reposRoot, leadsPath, gh, fetch, sleep, now.
// `adaptersOverride` is an optional map keyed by source name, each value being an
// adapter object with { name, query, search }. When omitted, the runner constructs
// the seven adapters from the injected dependencies.
//
// Both featuresRoot and the slug are supplied by the caller; the runner never
// derives a path to an external feature-tree directory on its own.

const { runSource } = require('./prior-art-core');
const { writePriorArt } = require('./prior-art-writer');
const githubCode = require('./adapters/github-code');
const githubRepos = require('./adapters/github-repos');
const huggingface = require('./adapters/huggingface');
const npm = require('./adapters/npm');
const pypi = require('./adapters/pypi');
const ownRepos = require('./adapters/own-repos');
const scoutedLeads = require('./adapters/scouted-leads');

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function buildAdapters({ featuresRoot, slug, reposRoot, leadsPath, gh, fetch, sleep, now }) {
  const execGh =
    gh ||
    function fallbackExecGh(args) {
      const { execFile } = require('node:child_process');
      return new Promise((resolve, reject) => {
        execFile('gh', args, (err, stdout) => {
          if (err) reject(err);
          else resolve(stdout);
        });
      });
    };

  return {
    'github-repos': {
      name: 'github-repos',
      query: slug,
      search(query) {
        return githubRepos.search(query, { execGh });
      },
    },
    'github-code': {
      name: 'github-code',
      query: slug,
      search(query) {
        return githubCode.search(query, { execGh, repoLookup: null });
      },
    },
    'huggingface': {
      name: 'huggingface',
      query: slug,
      search(query) {
        return huggingface.search(query, { fetch });
      },
    },
    'npm': {
      name: 'npm',
      query: slug,
      search(query) {
        return npm.search(query, { fetch });
      },
    },
    'pypi': {
      name: 'pypi',
      query: slug,
      search(query) {
        return pypi.search(query, { fetch });
      },
    },
    'own-repos': {
      name: 'own-repos',
      query: reposRoot,
      search() {
        return ownRepos(reposRoot).then((res) => {
          if (res.status === 'ok') return res.results;
          throw new Error(res.error || 'own-repos failed');
        });
      },
    },
    'scouted-leads': {
      name: 'scouted-leads',
      query: leadsPath,
      search() {
        return scoutedLeads(leadsPath).then((res) => {
          if (res.status === 'ok') return res.results;
          throw new Error(res.error || 'scouted-leads failed');
        });
      },
    },
  };
}

async function runPriorArtSearch(opts, adaptersOverride) {
  const sleep = opts.sleep || defaultSleep;
  const now = opts.now || Date.now;
  const isoDate = new Date(now()).toISOString();

  const adapters = adaptersOverride || buildAdapters(opts);

  const queries = [];
  const results = {};

  for (const [key, adapter] of Object.entries(adapters)) {
    queries.push({ source: adapter.name });
    const result = await runSource(adapter, adapter.query, { sleep });
    results[adapter.name] = result;
  }

  const writerResult = writePriorArt({
    featuresRoot: opts.featuresRoot,
    slug: opts.slug,
    isoDate,
    queries,
    results,
  });

  return { ...writerResult, results };
}

module.exports = { runPriorArtSearch, buildAdapters };
