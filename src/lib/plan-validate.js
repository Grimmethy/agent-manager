'use strict';

// plan-validate.js -- extracted from src/local-draft.js ([[hub-task-integration]] node-module decompose).

const fs = require('fs');
const path = require('path');
const { parseJsonMaybeFenced } = require('../json-fence.js');
const { usesGroupB } = require('./apply-core.js');

async function preFlightConflictCheck(task, { pipelineDir, repoRoot }) {
  if (!pipelineDir || !repoRoot) return null;
  try {
    const proposedFiles = task.promptContext?.proposeFiles || task.promptContext?.files || [];
    if (!proposedFiles.length) return null;
    
    const openBranches = [];
    const pendingDir = path.join(pipelineDir, 'queue', 'pending');
    if (fs.existsSync(pendingDir)) {
      const files = fs.readdirSync(pendingDir).filter(f => f.endsWith('.json'));
      for (const file of files) {
        if (file === `${task.id}.json`) continue; // Skip self
        try {
          const otherTask = JSON.parse(fs.readFileSync(path.join(pendingDir, file), 'utf8'));
          if (otherTask.id?.startsWith('adhoc/triage-queue')) continue;
          const match = otherTask.id?.match(/^agent\/(.+)$/);
          if (match) {
            const branch = match[1];
            const r = await new Promise((resolve) => {
              const { execFileSync } = require('child_process');
              try {
                const out = execFileSync('git', ['diff', '--name-only', 'origin/main', `origin/${branch}`], { cwd: repoRoot, encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, timeout: 30_000 });
                resolve({ files: out.split('\n').map(l => l.trim()).filter(Boolean) });
              } catch (e) {
                resolve({ files: [] });
              }
            });
            openBranches.push({ branch, files: r.files });
          }
        } catch (e) {
          // Skip unreadable
        }
      }
    }
    
    const conflicts = [];
    for (const open of openBranches) {
      const overlap = proposedFiles.filter(pf => open.files.includes(pf));
      if (overlap.length) {
        conflicts.push({ branch: open.branch, files: overlap });
      }
    }
    
    if (conflicts.length) {
      return {
        verdict: 'needs-human-decision',
        reason: `it conflicts with ${conflicts.length} other open branch(es) that touch the same files (${conflicts.map(c => c.branch).join(', ')}); keep one`,
        conflicts,
      };
    }
  } catch (e) {
    // Best-effort: a conflict check failure must never break the draft
    console.error(`Conflict check failed: ${e.message}`);
  }
  return null;
}

function isImplementOutputCompliant(task, implementResponse) {
  // Scoped to sources that actually use groupBJsonInstructions (prompts.js) -- the
  // instruction block this FALSE POSITIVE escape line lives in, and the only shape this
  // gate knows how to validate. A source with its own custom apply() (usesGroupB false --
  // advisoryProse candidate write-ups, product_spec's outline/markdown, etc.) was never
  // asked to produce JSON or a FALSE POSITIVE line in the first place; its own compliant
  // output is prose by design, so there is nothing for this gate to check. Confirmed live:
  // without this scoping, an advisoryProse source's normal "### AC-NNN" candidate
  // write-up and a product_spec_outline's markdown both got misread as non-compliant,
  // triggering a spurious extra implement call.
  if (!usesGroupB(task)) return true;
  const trimmed = (implementResponse || '').trim();
  if (trimmed.includes('FALSE POSITIVE')) return true;
  try {
    const parsed = parseJsonMaybeFenced(trimmed);
    return parsed !== null && parsed !== undefined;
  } catch {
    return false;
  }
}

module.exports = { preFlightConflictCheck, isImplementOutputCompliant };
