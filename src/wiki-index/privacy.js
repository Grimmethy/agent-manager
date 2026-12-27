'use strict';

// The privacy check of the wiki index: nothing that fails it is published. The rules and the matching are those of push_check.py (the
// skills repo), loaded from that file, so there is one checker. A checker that is missing or cannot run means nothing is published.
//
// Settings (environment): WIKI_INDEX_PUSH_CHECK, the path of push_check.py (default: the agent-manager-skills-plugin checkout beside
// this one); PRIVACY_RULES_FILE, read by the checker itself.

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const DEFAULT_CHECKER = path.resolve(__dirname, '..', '..', '..', 'agent-manager-skills-plugin', 'scripts', 'push_check.py');
const CHECK_TIMEOUT_MS = 120_000; // source: push_check.py bounds each of its own git calls at 120 seconds

const SCRIPT = `import importlib.util, json, sys
spec = importlib.util.spec_from_file_location('push_check', sys.argv[1])
checker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(checker)
rules = checker.load_rules(checker.rules_path())
json.dump([[[number, category] for (_, number, category, _) in checker.scan_text(text, rules, '')] for text in json.load(sys.stdin)], sys.stdout)
`;

const checkerPath = (env = process.env) => env.WIKI_INDEX_PUSH_CHECK || DEFAULT_CHECKER;

// texts: [string]. -> { ok: true, hits: [[{ line, category }] per text] } | { ok: false, reason }. The matched words are never returned.
function privacyHits(texts, env = process.env) {
  const checker = checkerPath(env);
  const fail = (reason) => ({ ok: false, reason: `the privacy check cannot run: ${reason}` });
  if (!fs.existsSync(checker)) return fail(`no checker at ${checker}`);
  const done = spawnSync('python3', ['-I', '-B', '-c', SCRIPT, checker], {
    input: JSON.stringify(texts), encoding: 'utf8', env: { ...process.env, ...env }, timeout: CHECK_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024,
  });
  if (done.error) return fail(done.error.message);
  if (done.status !== 0) return fail(String(done.stderr).trim().split('\n').pop().slice(0, 300));
  let found;
  try { found = JSON.parse(done.stdout); } catch { return fail('its answer cannot be read'); }
  if (!Array.isArray(found) || found.length !== texts.length) return fail('its answer does not cover every text');
  return { ok: true, hits: found.map((list) => list.map(([line, category]) => ({ line, category }))) };
}

module.exports = { privacyHits, checkerPath };
