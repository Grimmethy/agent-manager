'use strict';

// syncMergedStep: after a merge, finds the open checklist step of a Feature Forge feature that names the merged task, posts to that
// feature's sync address from the plugins manifest, then refreshes the feature status page. No timer: the caller runs it on a merge.
// It writes no checklist. A failed post or refresh is written as one line to on-merge.log in the wiki-index state folder; it does not throw.
// The sync address is an optional `sync` URL on a manifest entry, matched to the feature by the entry's `name`.

const fs = require('fs');
const path = require('path');
const state = require('./wiki-index/state.js');
const { writeFeatureStatus, featuresDir: defaultFeaturesDir } = require('./wiki-index/feature-status.js');
const { subscribeFeatureCompleted } = require('./post-op/completion-events.js');
const { readPluginsManifestResult } = require('./plugins-manifest.js');

const POST_TIMEOUT_MS = 10000;

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

async function defaultPost(url, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(POST_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
}

// opts: { env?, featuresDir?, manifest?, manifestPath?, post?, refresh?, onComplete?, logFile? }
// -> { synced:false, reason } | { synced:true, slug }
async function syncMergedStep(taskId, opts = {}) {
  const env = opts.env || process.env;
  const logFile = opts.logFile || path.join(state.stateDir(env), 'on-merge.log');
  const writeLog = (row) => {
    try {
      fs.mkdirSync(path.dirname(logFile), { recursive: true });
      fs.appendFileSync(logFile, `${JSON.stringify({ at: new Date().toISOString(), syncMergedStep: row })}\n`);
    } catch (e) {
      console.error(`feature-step-on-merge: the log was not written: ${e.message}`);
    }
  };
  if (typeof taskId !== 'string' || !taskId.trim()) return { synced: false, reason: 'no task id' };
  const id = taskId.trim();
  const dir = opts.featuresDir !== undefined ? opts.featuresDir : defaultFeaturesDir(env);
  const open = new RegExp(`^- \\[ \\] .*<!--\\s*task: ${escapeRe(id)}(?=\\s|-->)`);
  const matches = [];
  try {
    const slugs = dir && fs.existsSync(dir)
      ? fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort()
      : [];
    for (const slug of slugs) {
      let text;
      try {
        text = fs.readFileSync(path.join(dir, slug, 'checklist.md'), 'utf8');
      } catch (e) {
        if (e.code === 'ENOENT') continue;
        throw e;
      }
      if (text.split('\n').some((line) => open.test(line))) matches.push(slug);
    }
  } catch (e) {
    const reason = `read error: ${e.message}`;
    writeLog({ taskId: id, reason });
    return { synced: false, reason };
  }
  if (matches.length === 0) return { synced: false, reason: 'no open step names this task' };
  if (matches.length > 1) {
    const reason = 'more than one open step names this task; reported for review';
    writeLog({ taskId: id, slugs: matches, reason });
    return { synced: false, reason };
  }
  const slug = matches[0];
  const manifest = opts.manifest !== undefined ? { manifest: opts.manifest, error: null } : readPluginsManifestResult(opts.manifestPath);
  const entry = Array.isArray(manifest.manifest) ? manifest.manifest.find((p) => p && p.name === slug) : null;
  const url = entry && typeof entry.sync === 'string' ? entry.sync.trim() : '';
  if (!url) {
    const reason = manifest.error ? `no plugins manifest: ${manifest.error}` : `no sync address for ${slug} in the plugins manifest`;
    writeLog({ slug, taskId: id, reason });
    return { synced: false, reason };
  }
  try {
    await (opts.post || defaultPost)(url, { taskId: id, feature: slug });
  } catch (e) {
    const reason = `the sync post failed: ${e.message || e}`;
    writeLog({ slug, taskId: id, reason });
    return { synced: false, reason };
  }
  // The refresh runs only after the answer. A completion listener, when one is given, hears only this entry's completion.
  const listener = typeof opts.onComplete === 'function'
    ? (featureId) => { if (featureId === slug) opts.onComplete(featureId); }
    : null;
  const unsubscribe = listener ? subscribeFeatureCompleted(listener) : null;
  try {
    const result = (opts.refresh || (() => writeFeatureStatus({ env })))();
    if (result && result.ok === false) writeLog({ slug, taskId: id, reason: `the status refresh failed: ${result.reason}` });
  } catch (e) {
    writeLog({ slug, taskId: id, reason: `the status refresh failed: ${e.message || e}` });
  } finally {
    if (unsubscribe) unsubscribe();
  }
  return { synced: true, slug };
}

module.exports = { syncMergedStep };
