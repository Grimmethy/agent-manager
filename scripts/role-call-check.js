#!/usr/bin/env node
// role-call-check: runs the newest recorded question of one role through the real src/claude-client.js (one callOnce, the role's own options) and prints one line. It carries out no action and writes nothing.
// Usage: node scripts/role-call-check.js <role>
// Exit codes: 0 passed (usable answer), 1 failed (refused usage label, sign-in, call, or unusable reply), 3 no recorded question, 4 unknown role.

const fs = require('fs');
const path = require('path');

// consumer must match READ_CONSUMER in src/question-handler.js (copied because that constant is not exported and the handler must not be edited).
const ROLES = {
  'dev-manager': { consumer: 'other:question-handler-stalled-critical' },
};

// Same read-only tools the role's call gets (READ_TOOLS in src/question-handler.js).
const READ_TOOLS = 'Read,Grep,Glob';
const SOURCE = 'role_question';

function walkJson(dir, out = []) {
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    if (e.code === 'ENOENT') return out;
    throw e;
  }
  for (const ent of entries) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) walkJson(p, out);
    else if (ent.isFile() && ent.name.endsWith('.json')) out.push(p);
  }
  return out;
}

// Newest waiting question held by role, read only. Returns the record or null.
function newestQuestion(role, pipelineDir) {
  const found = [];
  for (const file of walkJson(path.join(pipelineDir, 'queue'))) {
    let record;
    try {
      record = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
      continue;
    }
    if (record && record.source === SOURCE && record.question && record.question.holder === role && record.question.state === 'waiting') found.push(record);
  }
  found.sort((a, b) => String(a.filedAt || '').localeCompare(String(b.filedAt || '')));
  return found.length ? found[found.length - 1] : null;
}

function pipelineDirOf(env) {
  return env.AGENT_MANAGER_PIPELINE_DIR || path.join(__dirname, '..');
}

// Maps a thrown error to the one reason the output line carries (never the question body).
function failureOf(e) {
  const msg = (e && e.message) || String(e);
  if (/consumer/i.test(msg)) return { code: 1, line: `failed: refused usage label: ${msg}` };
  if (/subscription login|sign-in|no subscription/i.test(msg)) return { code: 1, line: `failed: sign-in failed: ${msg}` };
  return { code: 1, line: `failed: call failed: ${msg}` };
}

async function runCheck({ role, env = process.env, claude, questionSource, out, consumer } = {}) {
  const emit = (r) => {
    if (out) out(r.line);
    return r;
  };
  const spec = ROLES[role];
  if (!spec) return emit({ code: 4, line: `role-call-check: unknown role ${role}; known: ${Object.keys(ROLES).join(', ')}` });
  const pipelineDir = pipelineDirOf(env);
  const task = questionSource ? questionSource(role, pipelineDir) : newestQuestion(role, pipelineDir);
  if (!task) return emit({ code: 3, line: `role-call-check ${role}: no recorded question` });
  const q = task.question;
  const queueDir = path.join(pipelineDir, 'queue');
  const handler = require('../src/question-handler.js');
  const prompt = handler.buildPrompt(task, '', handler.referencePages(q, env), false, { id: task.id, queueDir });
  try {
    const client = claude || require('../src/claude-client.js');
    const result = await client.callOnce({
      prompt,
      model: env.STALLED_CRITICAL_MODEL || 'sonnet',
      allowedTools: READ_TOOLS,
      cwd: pipelineDir,
      addDirs: [queueDir],
      maxTurns: Infinity,
      allowSideFindings: false,
      taskId: task.id,
      consumer: consumer || spec.consumer,
      subscriptionLogin: true,
    });
    try {
      handler.parseReply(result && result.response, false, true);
    } catch (e) {
      return emit({ code: 1, line: `failed: unusable reply: ${(e && e.message) || String(e)}` });
    }
    return emit({ code: 0, line: `role-call-check ${role}: passed (usable answer)` });
  } catch (e) {
    return emit(failureOf(e));
  }
}

module.exports = { runCheck, ROLES, newestQuestion };

if (require.main === module) {
  runCheck({ role: process.argv[2], out: (l) => console.log(l) }).then(
    (r) => process.exit(r.code),
    (e) => {
      console.log(`failed: call failed: ${(e && e.message) || String(e)}`);
      process.exit(1);
    },
  );
}
