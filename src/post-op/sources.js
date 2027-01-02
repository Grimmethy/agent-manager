'use strict';

// Reads the post-op sources for one finished feature from the done task records and the pipeline history log.
// postOpSources is called once: it reads, computes and returns five getters, each called as getter(featureId).
// It writes nothing, calls no model and starts no timer.

const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { resolveFeatureSlug } = require('../feature-rank.js');

const STALL_OPENERS = new Set(['blocked', 'needs-clarification']);
const STALL_ENDS = new Set(['requeued', 'amended', 'merged']);
const REASON_CAP = 200;

// The plain-text reason of a stall's opening event: its detail's first line, trimmed and cut to REASON_CAP characters. No string detail gives ''.
function reasonOf(event) {
  if (typeof event.detail !== 'string') return '';
  const firstLine = event.detail.split(/\r?\n/)[0].trim();
  return firstLine.slice(0, REASON_CAP);
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function attemptsOf(record) {
  return Array.isArray(record.draftAttempts) ? record.draftAttempts : [];
}

// Every file in <pipelineDir>/queue/done that parses to a JSON object. A file that does not parse is skipped.
async function readDoneRecords(pipelineDir) {
  const dir = path.join(pipelineDir, 'queue', 'done');
  let names;
  try {
    names = await fs.promises.readdir(dir);
  } catch (err) {
    throw new Error(`postOpSources: cannot read queue folder ${dir}: ${err.message}`);
  }
  const records = [];
  for (const name of names) {
    let parsed;
    try {
      parsed = JSON.parse(await fs.promises.readFile(path.join(dir, name), 'utf8'));
    } catch {
      continue; // a folder, or a file that is not valid JSON: skipped
    }
    if (isObject(parsed)) records.push(parsed);
  }
  return records;
}

// One entry per blocked or needs-clarification event that has a later requeued, amended or merged event.
function stallsOf(record) {
  const history = Array.isArray(record.history) ? record.history : [];
  const stalls = [];
  history.forEach((event, i) => {
    if (!isObject(event) || !STALL_OPENERS.has(event.stage)) return;
    const endIndex = history.findIndex((e, j) => j > i && isObject(e) && STALL_ENDS.has(e.stage));
    if (endIndex === -1) return; // no end: left out
    const end = history[endIndex];
    const durationMs = Date.parse(end.at) - Date.parse(event.at);
    if (!Number.isFinite(durationMs)) return;
    const between = history.slice(i + 1, endIndex);
    const manager = between.find((e) => isObject(e) && e.stage === 'manager-action' && typeof e.detail === 'string' && /^(dev-manager|ceo)/.test(e.detail));
    let actor = 'pipeline';
    if (manager) actor = manager.detail.startsWith('ceo') ? 'ceo' : 'dev-manager';
    else if (end.stage === 'requeued' && end.caller) actor = 'operator';
    stalls.push({ taskId: record.id, durationMs, actor, stage: event.stage, reason: reasonOf(event) });
  });
  return stalls;
}

// Sums evalTokens per model over attempt rows of the given task ids, streamed line by line. A row without evalTokens adds 0.
// A missing log gives no attempts. A line that is not JSON is skipped.
async function attemptTokens(pipelineDir, ids) {
  const file = path.join(pipelineDir, 'instances', 'pipeline-history.log');
  const totals = {};
  try {
    await fs.promises.access(file);
  } catch {
    return totals;
  }
  const rl = readline.createInterface({ input: fs.createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
  for await (const line of rl) {
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isObject(row) || row.type !== 'attempt') continue;
    // The history log names the task in taskId; id is read only for rows that have no taskId.
    const taskId = row.taskId !== undefined ? row.taskId : row.id;
    if (!ids.has(taskId) || typeof row.model !== 'string') continue;
    const tokens = Number.isFinite(row.evalTokens) ? row.evalTokens : 0;
    totals[row.model] = (totals[row.model] || 0) + tokens;
  }
  return totals;
}

// pipelineDirs (optional): the pipeline folders of every registered project. A feature's records are found in each folder with resolveFeatureSlug,
// so a piece or chain step with no featureSlug of its own counts through its hub. A folder that cannot be read is named in unreadFolders and the rest
// still count. Without pipelineDirs the one pipelineDir is read exactly as before (a folder that cannot be read still throws).
async function postOpSources({ pipelineDir, pipelineDirs, featureSlug } = {}) {
  const multi = Array.isArray(pipelineDirs);
  const folders = multi ? [...new Set(pipelineDirs)] : [pipelineDir];
  const unreadFolders = [];
  const allRecords = [];
  const feature = [];
  const folderOf = new Map();
  for (const folder of folders) {
    let records;
    try {
      records = await readDoneRecords(folder);
    } catch (err) {
      if (!multi) throw err;
      unreadFolders.push(folder);
      continue;
    }
    const cache = new Map();
    for (const r of records) {
      allRecords.push(r);
      const slug = multi ? resolveFeatureSlug(folder, r, cache) : r.featureSlug;
      if (slug === featureSlug) {
        feature.push(r);
        folderOf.set(r, folder);
      }
    }
  }

  const triesPerPiece = {};
  let firstTryPasses = 0;
  for (const r of feature) {
    const attempts = attemptsOf(r);
    triesPerPiece[r.id] = attempts.length;
    if (r.mergedAt && attempts.length === 1) firstTryPasses += 1;
  }

  const stalls = feature.flatMap((r) => stallsOf(r));
  const idsByFolder = new Map();
  for (const r of feature) {
    const folder = folderOf.get(r);
    if (!idsByFolder.has(folder)) idsByFolder.set(folder, new Set());
    idsByFolder.get(folder).add(r.id);
  }
  const tokensByModel = {};
  for (const [folder, folderIds] of idsByFolder) {
    let totals;
    try {
      totals = await attemptTokens(folder, folderIds);
    } catch (err) {
      if (!multi) throw err;
      unreadFolders.push(folder);
      continue;
    }
    for (const [model, n] of Object.entries(totals)) tokensByModel[model] = (tokensByModel[model] || 0) + n;
  }

  const earlierFixes = allRecords
    .filter((r) => r.kind === 'friction' && r.mergedAt && Array.isArray(r.blocks) && r.blocks.includes(featureSlug))
    .map((r) => ({ id: r.id, count: attemptsOf(r).length }));

  const values = { triesPerPiece, firstTryPasses, stalls, tokensByModel, earlierFixes };
  const getter = (name) => (featureId) => (featureId === featureSlug ? values[name] : undefined);
  return {
    triesPerPiece: getter('triesPerPiece'),
    firstTryPasses: getter('firstTryPasses'),
    stalls: getter('stalls'),
    tokensByModel: getter('tokensByModel'),
    earlierFixes: getter('earlierFixes'),
    unreadFolders,
  };
}

module.exports = { postOpSources };
