'use strict';

// Bounded plan presence check. Pure except for the injected `search`, which is
// the only thing that reads the repo. Returns one status and evidence made only
// of task ids, repo-relative paths, symbol markers and match counts. Plan text
// is never copied into evidence.

function validateTargets(targets) {
  if (!targets || typeof targets !== 'object') {
    throw new TypeError('targets must be an object');
  }
  const { paths, symbols } = targets;
  if (!Array.isArray(paths) || !Array.isArray(symbols)) {
    throw new TypeError('targets.paths and targets.symbols must be arrays');
  }
  if (paths.length === 0 && symbols.length === 0) {
    throw new TypeError('targets must name at least one path or symbol');
  }
  for (const p of paths) {
    if (typeof p !== 'string' || p === '') {
      throw new TypeError('each path must be a non-empty string');
    }
  }
  for (const s of symbols) {
    if (!s || typeof s.name !== 'string' || s.name === '' || typeof s.path !== 'string' || s.path === '') {
      throw new TypeError('each symbol must be { name, path } with non-empty strings');
    }
  }
}

function countOf(value) {
  if (!Number.isInteger(value) || value < 0) {
    throw new TypeError('search must return a non-negative integer count');
  }
  return value;
}

function presenceCheck(targets, { search } = {}) {
  if (typeof search !== 'function') {
    throw new TypeError('search must be a function');
  }
  validateTargets(targets);

  const taskIds = Array.isArray(targets.taskIds)
    ? targets.taskIds.filter((id) => typeof id === 'string' && id !== '')
    : [];
  const evidence = taskIds.map((id) => `task ${id}`);
  const scoped = [];
  let wider = 0;
  let label = 'search';

  try {
    for (const p of targets.paths) {
      label = p;
      const n = countOf(search({ path: p }));
      scoped.push(n);
      evidence.push(`${p}: ${n} matches`);
    }
    for (const s of targets.symbols) {
      label = `${s.path}#symbol`;
      const n = countOf(search({ symbol: s.name, path: s.path }));
      scoped.push(n);
      evidence.push(`${s.path}#symbol: ${n} matches`);
    }
    if (!scoped.some((n) => n > 0)) {
      for (const s of targets.symbols) {
        label = `${s.path}#symbol`;
        const n = countOf(search({ symbol: s.name }));
        wider += n;
        evidence.push(`${s.path}#symbol repo-wide: ${n} matches`);
      }
    }
  } catch (err) {
    return { status: 'unknown', evidence: [...evidence, `read failed: ${label}`] };
  }

  let status;
  if (scoped.some((n) => n > 1)) status = 'multi';
  else if (scoped.every((n) => n === 1)) status = 'already-present';
  else if (scoped.some((n) => n > 0)) status = 'partial';
  else if (wider > 0) status = 'moved';
  else status = 'absent';

  return { status, evidence };
}

module.exports = { presenceCheck };
