#!/usr/bin/env node
'use strict';

// One-time backfill (Feature Forge work-queue-data-and-page FF-2): set kind: 'friction' on the friction tasks filed before filing wrote it.
// A friction task is one whose promptContext.raisedFrom (or top-level raisedFrom) says "friction" in its own words: a Feature Forge piece
// ("feature-forge:<slug>/...") is feature work, and the word inside a task id or slug that the text quotes does not count.
//
//   node scripts/backfill-friction-kind.js                    dry run: prints the JSON list of what would change, writes nothing
//   node scripts/backfill-friction-kind.js --apply <list.json> changes exactly the tasks in a saved dry-run list, after the owner has read it
//
// The registry of projects is AGENT_MANAGER_PROJECTS_REGISTRY_PATH, else projects.json beside src/. Records in drafting/ are being written by a
// worker: apply leaves them and says so; a later run takes them. Running either form again is safe: a record that has a kind is left alone.

const fs = require('node:fs');
const path = require('node:path');
const { writeAtomicSync } = require('../src/atomic-write.js');

const STATES = ['adhoc', 'pending', 'drafting', 'review', 'approved', 'blocked', 'needs-clarification', 'awaiting-confirm', 'coordinating', 'done'];
const SNIPPET = 160;

function registryPath(env) {
  return String(env.AGENT_MANAGER_PROJECTS_REGISTRY_PATH || '').trim() || path.join(__dirname, '..', 'projects.json');
}

function listDir(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw e;
  }
}

// The folder a pipeline path really names: the registry can list one folder under two paths (a symlink), and its tasks must be listed once.
function realDir(dir) {
  try {
    return fs.realpathSync(dir);
  } catch (e) {
    if (e.code === 'ENOENT') return dir;
    throw e;
  }
}

// Every task record file of every registered pipeline, with its queue state. drafting/ holds one folder per worker.
function recordFiles(env) {
  const projects = JSON.parse(fs.readFileSync(registryPath(env), 'utf8'));
  if (!Array.isArray(projects)) throw new Error('the project registry is not a list');
  const out = [];
  for (const pipelineDir of new Set(projects.map((p) => p && p.pipelineDir).filter(Boolean).map(realDir))) {
    for (const state of STATES) {
      const dir = path.join(pipelineDir, 'queue', state);
      const dirs = [dir];
      if (state === 'drafting') for (const d of listDir(dir)) if (d.isDirectory()) dirs.push(path.join(dir, d.name));
      for (const d of dirs) {
        for (const entry of listDir(d)) if (entry.isFile() && entry.name.endsWith('.json')) out.push({ state, file: path.join(d, entry.name) });
      }
    }
  }
  return out;
}

function raisedFromOf(record) {
  const context = record.promptContext;
  const value = (context && typeof context === 'object' && context.raisedFrom) || record.raisedFrom;
  return typeof value === 'string' ? value : '';
}

// Whether a raisedFrom text says the task came from friction. Ids and slugs (three or more hyphens in one word) are not the text's own words.
function saysFriction(raisedFrom) {
  if (/^\s*feature-forge:/i.test(raisedFrom)) return false;
  return /friction\b/i.test(raisedFrom.replace(/\S*(?:[a-z0-9]+-){3,}\S*/gi, ' '));
}

// A record is a candidate when it says it was raised from friction and has no kind yet.
function isCandidate(record) {
  return !!record && typeof record === 'object' && record.kind === undefined && saysFriction(raisedFromOf(record));
}

// -> { changes: [{taskId, currentKind, newKind, raisedFromSnippet, state, file}], unreadable: [file] }
function plan(env) {
  const changes = [];
  const unreadable = [];
  for (const { state, file } of recordFiles(env)) {
    let record;
    try {
      record = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
      if (e.code !== 'ENOENT') unreadable.push(file); // ENOENT: the task moved on between listing and reading
      continue;
    }
    if (!isCandidate(record)) continue;
    changes.push({ taskId: record.id || path.basename(file, '.json'), currentKind: null, newKind: 'friction', raisedFromSnippet: raisedFromOf(record).slice(0, SNIPPET), state, file });
  }
  return { changes, unreadable };
}

// Changes the listed records that are still candidates where the list found them. Stops at the first error: what was changed stays changed.
// -> { applied: [taskId], skipped: [{taskId, why}], error: string | null }
function apply(list) {
  const applied = [];
  const skipped = [];
  for (const item of list) {
    const skip = (why) => skipped.push({ taskId: item.taskId, why });
    try {
      if (item.state === 'drafting') {
        skip('a worker is drafting it');
        continue;
      }
      let text;
      try {
        text = fs.readFileSync(item.file, 'utf8');
      } catch (e) {
        if (e.code !== 'ENOENT') throw e;
        skip('it moved since the list was made');
        continue;
      }
      const record = JSON.parse(text);
      if (!isCandidate(record)) {
        skip('it already has a kind, or is no longer a friction task');
        continue;
      }
      record.kind = item.newKind;
      writeAtomicSync(item.file, JSON.stringify(record, null, 2) + '\n');
      applied.push(item.taskId);
    } catch (e) {
      return { applied, skipped, error: `${item.taskId}: ${e.message}` };
    }
  }
  return { applied, skipped, error: null };
}

// The list to apply: a saved dry run. Every row must be one this script would have written.
function readList(file) {
  const list = JSON.parse(fs.readFileSync(file, 'utf8'));
  const sound = (i) => i && typeof i.taskId === 'string' && typeof i.file === 'string' && i.newKind === 'friction' && STATES.includes(i.state);
  if (!Array.isArray(list) || !list.every(sound)) throw new Error(`${file} is not a dry-run list from this script`);
  return list;
}

function main(argv, env, out, err) {
  try {
    if (argv.length === 0) {
      const { changes, unreadable } = plan(env);
      out(JSON.stringify(changes, null, 2));
      err(`dry run: ${changes.length} task(s) would get kind 'friction'. Nothing was changed.`);
      if (unreadable.length) err(`not readable, left out: ${unreadable.join(', ')}`);
      return 0;
    }
    if (argv.length === 2 && argv[0] === '--apply') {
      const result = apply(readList(argv[1]));
      out(JSON.stringify(result, null, 2));
      if (result.error) err(`stopped at ${result.error}`);
      return result.error ? 1 : 0;
    }
    err('Usage: node scripts/backfill-friction-kind.js [--apply <dry-run-list.json>]');
    return 1;
  } catch (e) {
    err(`backfill aborted, nothing further was changed: ${e.message}`);
    return 1;
  }
}

if (require.main === module) process.exitCode = main(process.argv.slice(2), process.env, console.log, console.error);

module.exports = { plan, apply, readList, main, isCandidate };
