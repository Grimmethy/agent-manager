'use strict';

// Contract-name placement for a decompose split. A SHARED CONTRACT line of the form
// "subtask <n> defines a, b and c" names identifiers that subtask <n> must create. The step
// at index <n> has to mention each of them in its own text, or a later step that uses them
// blocks. This module is pure: no model call, no I/O.
//
// withContractNames(taskText, subtasks) -> { subtasks, findings }
//   - subtasks: a new array; a step missing one of its defined names gets a
//     "This step defines: ..." sentence appended. Steps that already name all of them are unchanged.
//   - findings: one entry per contract name whose subtask index has no step in the plan.
//     Those names are added to no step.

const DEFINES_RE = /\bsubtask\s+(\d+)\s+defines\s+([^\n.]+)/gi;

function parseDefinedNames(list) {
  return list
    .split(/\s*,\s*|\s+and\s+/i)
    .map((s) => s.trim().replace(/^[`'"]|[`'"]$/g, ''))
    .filter((s) => /^[A-Za-z_$][\w$]*$/.test(s));
}

function contractDefinitions(taskText) {
  const defs = [];
  const text = String(taskText || '');
  let m;
  const re = new RegExp(DEFINES_RE.source, 'gi');
  while ((m = re.exec(text)) !== null) {
    const index = Number(m[1]);
    const names = parseDefinedNames(m[2]);
    if (names.length) defs.push({ index, names });
  }
  return defs;
}

function mentions(text, name) {
  const re = new RegExp(`(^|[^\\w$])${name.replace(/\$/g, '\\$')}(?![\\w$])`);
  return re.test(text);
}

function withContractNames(taskText, subtasks) {
  const list = Array.isArray(subtasks) ? subtasks : [];
  const out = list.map((s) => ({ ...s }));
  const findings = [];
  for (const def of contractDefinitions(taskText)) {
    const step = out[def.index];
    if (!step) {
      for (const name of def.names) {
        findings.push({ subtaskIndex: def.index, name, reason: `subtask ${def.index} has no step in the plan` });
      }
      continue;
    }
    const raw = String(step.rawText || '');
    const missing = def.names.filter((n) => !mentions(raw, n));
    if (missing.length) {
      step.rawText = `${raw.trimEnd()} This step defines: ${missing.join(', ')}.`;
    }
  }
  return { subtasks: out, findings };
}

module.exports = { withContractNames, contractDefinitions };
