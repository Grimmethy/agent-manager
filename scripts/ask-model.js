#!/usr/bin/env node
'use strict';

// Answers one prompt read from stdin with the named writer and prints only the answer.
//
//   node scripts/ask-model.js --writer local|haiku|sonnet|opus < prompt.txt
//
// --writer defaults to `local`. A writer whose client is `local` goes through src/local-client.js
// call(); a writer whose client is `claude` goes through src/claude-client.js call(). The model
// behind each writer name comes from config/ask-model-writers.json (the "model" field), never from
// this code. A null model for a Claude writer is refused with a non-zero exit.
//
// Output: the answer alone on stdout, exit 0. Any failure (unknown writer, empty prompt, no answer,
// client throw) writes a message to stderr and exits 1. No writer is retried here: the calling run
// picks its next writer. No timers, polls or watchers.

const fs = require('fs');
const path = require('path');

const SETTINGS_PATH = path.join(__dirname, '..', 'config', 'ask-model-writers.json');

function loadSettings(file = SETTINGS_PATH) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function argValue(argv, name) {
  const i = argv.indexOf(`--${name}`);
  return i !== -1 && argv[i + 1] !== undefined ? argv[i + 1] : null;
}

async function readStdin() {
  process.stdin.setEncoding('utf8');
  let text = '';
  for await (const chunk of process.stdin) text += chunk;
  return text;
}

// deps (optional, for tests): { settings, local: { call }, claude: { call } }
async function run(argv, stdinText, deps = {}) {
  const fail = (msg) => ({ exitCode: 1, stdout: '', stderr: `ask-model: ${msg}\n` });

  let settings;
  try {
    settings = deps.settings || loadSettings();
  } catch (e) {
    return fail(`cannot read writer settings: ${e.message}`);
  }
  const writers = (settings && settings.writers) || {};
  const allowed = Object.keys(writers);

  const writer = argValue(argv, 'writer') || 'local';
  const entry = Object.prototype.hasOwnProperty.call(writers, writer) ? writers[writer] : null;
  if (!entry) return fail(`unknown writer '${writer}'; allowed: ${allowed.join(', ')}`);

  const prompt = typeof stdinText === 'string' ? stdinText : '';
  if (!prompt.trim()) return fail('no prompt on stdin');

  let result;
  try {
    if (entry.client === 'local') {
      const local = deps.local || require('../src/local-client.js');
      result = await local.call({ prompt, model: entry.model || undefined, source: 'ask-model' });
    } else if (entry.client === 'claude') {
      if (!entry.model) return fail(`writer '${writer}' has no model set in config/ask-model-writers.json`);
      const claude = deps.claude || require('../src/claude-client.js');
      result = await claude.call({ prompt, model: entry.model, source: 'ask-model' });
    } else {
      return fail(`writer '${writer}' has unknown client '${entry.client}'`);
    }
  } catch (e) {
    return fail(`writer '${writer}' failed: ${e && e.message ? e.message : e}`);
  }

  const response = result && typeof result.response === 'string' ? result.response : '';
  if (!response.trim()) return fail(`writer '${writer}' gave no answer`);

  return { exitCode: 0, stdout: response.endsWith('\n') ? response : `${response}\n`, stderr: '' };
}

async function main() {
  const stdinText = await readStdin();
  const out = await run(process.argv.slice(2), stdinText);
  if (out.stdout) process.stdout.write(out.stdout);
  if (out.stderr) process.stderr.write(out.stderr);
  process.exitCode = out.exitCode;
}

if (require.main === module) {
  main().catch((e) => {
    process.stderr.write(`ask-model: ${e && e.message ? e.message : e}\n`);
    process.exitCode = 1;
  });
}

module.exports = { run, loadSettings, SETTINGS_PATH };
