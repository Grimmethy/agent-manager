#!/usr/bin/env node
'use strict';

// Ask stored plan cases again, to compare a changed plan prompt with the reply the old one got (src/plan-call-record.js keeps the cases).
// The call goes through src/local-client.js, so it waits its turn at the GPU arbiter (audit class, behind drafts and reviews). Writes nothing to the queue.
//
//   plan-reask.js <pipelineDir> --list [--task <id>]...
//   plan-reask.js <pipelineDir> (--task <id>... | --all) [--change <file.js>] [--model <tag>] [--repo <dir>] [--json]
//
// --change: a module exporting (prompt, case) -> the changed prompt. Without it the stored prompt is asked again as it was (the baseline).
// A case is a task's first plan call that has its prompt on disk. 'finished' = two or more numbered steps and a CRITERIA: block, and, when --repo is
// given, the Principles section that repo's gate asks for.

const fs = require('fs');
const path = require('path');
const { trajectoriesRoot, readTrajectory, listTrajectories } = require('./trajectory.js');
const { parseCriteriaBlock } = require('./acceptance-criteria.js');
const { passesGate, stripPrinciplesSection } = require('./plan-principles.js');

// [{ taskId, file, prompt, reply, model, planCall }], one per task: the newest first-call file.
function loadCases(pipelineDir, taskIds) {
  let ids = taskIds;
  if (!ids || !ids.length) {
    try { ids = fs.readdirSync(trajectoriesRoot(pipelineDir), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort(); } catch (_) { ids = []; }
  }
  const cases = [];
  for (const taskId of ids) {
    for (const row of listTrajectories(pipelineDir, taskId)) {
      if (!/^plan-a\d+-\d+$/.test(row.stage || '')) continue;
      let t;
      try { t = readTrajectory(row.file); } catch (_) { continue; }
      if (!t.planCall || t.planCall.kind !== 'first') continue;
      cases.push({ taskId, file: row.file, prompt: t.messages[0].content, reply: t.messages[1].content, model: t.model, planCall: t.planCall });
      break;
    }
  }
  return cases;
}

function isFinished(text, { repoRoot } = {}) {
  const plan = String(text || '');
  const steps = (stripPrinciplesSection(plan).match(/^\s*(?:#{1,6}\s*)?\d+[.)]/gm) || []).length;
  if (steps < 2 || parseCriteriaBlock(plan).length === 0) return false;
  return repoRoot ? passesGate(plan, { repoRoot }) : true;
}

async function reask(cases, { call, change = null, model = null, repoRoot = null }) {
  const rows = [];
  for (const c of cases) {
    const row = { taskId: c.taskId, model: model || c.model, before: { chars: c.reply.length, finished: isFinished(c.reply, { repoRoot }) } };
    rows.push(row);
    if (c.planCall.tools) { row.skipped = 'the plan call had tools'; continue; }
    if (!model && !c.planCall.local) { row.skipped = 'cloud model; pass --model to ask a local one'; continue; }
    try {
      const prompt = change ? change(c.prompt, c) : c.prompt;
      if (typeof prompt !== 'string' || !prompt) throw new Error('the change returned no prompt');
      row.changed = prompt !== c.prompt;
      const result = await call({
        prompt, model: row.model, think: c.planCall.think, temperature: c.planCall.temperature, numPredict: c.planCall.numPredict, allowEmpty: c.planCall.allowEmpty,
        allowSideFindings: false, gpuClass: 'audit', taskId: c.taskId, stage: 'plan-reask', source: 'plan-reask',
      });
      const reply = (result && result.response) || '';
      row.after = { chars: reply.length, finished: isFinished(reply, { repoRoot }), reply };
      if (result && result.degenerate) row.after.degenerate = String(result.degenerate);
    } catch (err) {
      row.error = String((err && err.message) || err);
    }
  }
  return rows;
}

function summarize(rows) {
  const asked = rows.filter((r) => r.after);
  return {
    cases: rows.length,
    asked: asked.length,
    skipped: rows.filter((r) => r.skipped).length,
    failed: rows.filter((r) => r.error).length,
    finishedBefore: asked.filter((r) => r.before.finished).length,
    finishedAfter: asked.filter((r) => r.after.finished).length,
  };
}

function parseArgs(argv) {
  const out = { pipelineDir: null, tasks: [], all: false, list: false, json: false, change: null, model: null, repo: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) throw new Error(`${a} needs a value`);
      return v;
    };
    if (a === '--task') out.tasks.push(value());
    else if (a === '--change') out.change = value();
    else if (a === '--model') out.model = value();
    else if (a === '--repo') out.repo = value();
    else if (a === '--all') out.all = true;
    else if (a === '--list') out.list = true;
    else if (a === '--json') out.json = true;
    else if (!a.startsWith('--') && !out.pipelineDir) out.pipelineDir = a;
    else throw new Error(`unknown argument ${a}`);
  }
  if (!out.pipelineDir) throw new Error('usage: plan-reask.js <pipelineDir> (--list | --task <id>... | --all) [--change <file.js>] [--model <tag>] [--repo <dir>] [--json]');
  if (!out.list && !out.all && !out.tasks.length) throw new Error('say which cases: --task <id> (repeatable) or --all');
  return out;
}

async function main(argv, { call = null, write = (s) => process.stdout.write(s) } = {}) {
  const args = parseArgs(argv);
  const cases = loadCases(path.resolve(args.pipelineDir), args.tasks);
  if (args.list) {
    for (const c of cases) write(`${c.taskId}  ${c.model}  prompt ${c.planCall.promptVersion}  reply ${c.reply.length} chars\n`);
    write(`${cases.length} stored case(s)\n`);
    return cases;
  }
  const change = args.change ? require(path.resolve(args.change)) : null;
  if (args.change && typeof change !== 'function') throw new Error('--change must export a function (prompt, case) -> prompt');
  // Loaded only here: listing cases needs no model client.
  const rows = await reask(cases, { call: call || require('./local-client.js').call, change, model: args.model, repoRoot: args.repo });
  const summary = summarize(rows);
  if (args.json) {
    write(`${JSON.stringify({ summary, rows }, null, 1)}\n`);
  } else {
    for (const r of rows) {
      const after = r.after ? `after ${r.after.finished ? 'finished' : 'not finished'} (${r.after.chars})` : r.skipped ? `skipped: ${r.skipped}` : `failed: ${r.error}`;
      write(`${r.taskId}  before ${r.before.finished ? 'finished' : 'not finished'} (${r.before.chars})  ${after}\n`);
    }
    write(`${summary.asked} of ${summary.cases} asked: finished ${summary.finishedBefore} before, ${summary.finishedAfter} after; ${summary.skipped} skipped, ${summary.failed} failed\n`);
  }
  return rows;
}

module.exports = { loadCases, isFinished, reask, summarize, parseArgs, main };

if (require.main === module) {
  main(process.argv.slice(2)).catch((err) => {
    process.stderr.write(`plan-reask failed: ${(err && err.message) || err}\n`);
    process.exit(1);
  });
}
