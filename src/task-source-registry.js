const { ownerAllows } = require('./source-owner-guard.js');
const { logPipelineEvent } = require('./pipeline-history.js');
const { ConfigReadError, readRepoRoot } = require('./lib/read-config.js');

/** Per-source count of owner-mismatch suppressions, keyed by source name. */
const ownerMismatchCounts = {};

/**
 * Returns the running repo root needed by the owner guard.
 * @returns {string} The configured `repoRoot`.
 * @throws {ConfigReadError} if `config.js` cannot be read or `repoRoot` is missing.
 */
function runningRootForOwnerGuard() {
  return readRepoRoot('runningRootForOwnerGuard');
}

/**
 * Returns the pipeline directory for owner-mismatch history events.
 * @returns {string} The resolved pipeline directory.
 * @throws {ConfigReadError} if `config.js` cannot be read and no fallback (env var or repoRoot) is available.
 */
function pipelineDirForHistory() {
  let config;
  let readError = null;
  try {
    config = require('./config.js').getConfig();
  } catch (err) {
    readError = err;
  }
  if (config && config.pipelineDir) return config.pipelineDir;
  if (process.env.AGENT_MANAGER_PIPELINE_DIR) return process.env.AGENT_MANAGER_PIPELINE_DIR;
  if (config && config.repoRoot) return config.repoRoot;
  if (readError) {
    throw new ConfigReadError('pipelineDirForHistory', 'config.js', readError && readError.message);
  }
  throw new ConfigReadError('pipelineDirForHistory', 'pipelineDir', 'no pipelineDir, AGENT_MANAGER_PIPELINE_DIR, or repoRoot configured');
}

/**
 * Record one owner-mismatch suppression for a single source: a history event and a per-source counter.
 * taskId is not known at the gate (the source has not produced a task yet), so it is logged as null.
 *
 * Two outcomes:
 * - recorded: the history event is written to the pipeline directory.
 * - not recorded: either `pipelineDirForHistory()` could not resolve a directory (ConfigReadError) or the
 *   write failed (logPipelineEvent returned false or threw); a warning is written to stderr.
 * In both cases the per-source counter still increments, and the error is never rethrown, so the gate
 * still returns null for the caller.
 */
function recordOwnerMismatch(sourceName, runningRoot, owners) {
  const entry = {
    source: sourceName,
    taskId: null,
    runningRoot,
    owners,
    reason: 'owner-mismatch',
  };
  try {
    const dir = pipelineDirForHistory();
    if (logPipelineEvent(dir, 'owner-mismatch', entry)) {
      ownerMismatchCounts[sourceName] = (ownerMismatchCounts[sourceName] || 0) + 1;
    } else {
      process.stderr.write(`[owner-mismatch] source "${sourceName}": failed to write owner-mismatch event to "${dir}"; event NOT recorded\n`);
    }
  } catch (err) {
    if (err instanceof ConfigReadError) {
      process.stderr.write(`[owner-mismatch] source "${sourceName}": pipeline directory not configured (${err.message}); owner-mismatch event NOT recorded\n`);
    } else {
      process.stderr.write(`[owner-mismatch] source "${sourceName}": error recording owner-mismatch event (${err && err.message}); event NOT recorded\n`);
    }
  }
}

/**
 * Internal storage: plain object keyed by source name.
 */
const registry = {};

/**
 * task.source string -> registry name, for sources whose generated tasks carry a `source`
 * field that differs from the name they registered under (e.g. unused_export stamps
 * source: 'deadcode_triage'). A plugin declares its own quirk via registerSourceAlias()
 * instead of this file needing to know every consumer's naming. This package's own built-ins
 * ('manual' -> adhoc) are seeded through the same call by seedBuiltinAliases() at module load.
 */
const sourceAliases = {};

/** task.domain string -> registry name (e.g. 'adhoc' -> 'adhoc'). Filled via registerDomainAlias(). */
const domainAliases = {};

/** Unresolved-task drops, keyed by task id + raw source + raw domain. */
const unresolvedDrops = new Map();

/** Cap on recorded updateTaskSource collisions; the oldest entries are dropped past this. */
const UPDATE_COLLISION_CAP = 500;

/** Overwrites of an already-set field by updateTaskSource: [{ name, field, previous, next, at }]. */
const updateCollisions = [];

/** Markers for gated next() wrappers, so a function is never double-wrapped. */
const gatedNextFns = new WeakSet();

/**
 * Generic eligibility gate. Wraps a source's next() so EVERY caller -- retrieval
 * (getRegisteredSource / getRegisteredSources) or direct invocation -- gets null whenever the
 * source's `gate` returns falsy. The gate is evaluated on each call, never cached at registration time.
 * @param {Function} gate - predicate; falsy means next() returns null without calling the source
 * @param {Function} next - the source's next() implementation
 * @returns {Function} the gated next()
 */
// The one source a node still generates from (its pulled tasks are adhoc records promoted by nextAdhocTask).
const NODE_GENERATING_SOURCES = new Set(['adhoc']);

function nodeOnlyWhenLedgerOwner(next) {
  return (...args) => (require('./node-generated-lease.js').nodeMayGenerateFulfillment() ? next(...args) : null);
}

function gateNext(gate, next) {
  if (gatedNextFns.has(next)) return next;
  const gated = (...args) => (gate() ? next(...args) : null);
  gatedNextFns.add(gated);
  return gated;
}

/** Throws unless `config.gate` is absent or a function. */
function validateGate(name, config) {
  if (config && config.gate !== undefined && config.gate !== null && typeof config.gate !== 'function') {
    throw new Error(`Task source "${name}": gate must be a function`);
  }
}

/**
 * Register a task source.
 * @param {string} name - Unique identifier for the source.
 * @param {object} config - Configuration to store (no validation).
 * @returns {object} The stored entry, or undefined if already registered.
 */
function registerTaskSource(name, config) {
  if (registry[name] !== undefined) {
    throw new Error(`Task source "${name}" is already registered`);
  }
  // `gate` (optional function): evaluated on every next() call; a falsy result makes next() return null without
  // calling the source. Wrapped here so EVERY caller -- getNextTask, the always-run watchdog sweeps that call a
  // source directly -- sees the gate, not just the priority ladder.
  validateGate(name, config);
  // On a node (AGENT_MANAGER_NODE_ID set and not wok) only the 'adhoc' source generates: the tasks a node works come from wok through the pull and arrive as adhoc records. Every other source,
  // core or plugin, generates on the ledger owner only (src/node-generated-lease.js nodeMayGenerateFulfillment); on a node its tasks cannot be delivered to wok and pile up in pending.
  if (config && !NODE_GENERATING_SOURCES.has(name) && typeof config.next === 'function') {
    config = { ...config, next: nodeOnlyWhenLedgerOwner(config.next) };
  }
  if (config && typeof config.gate === 'function' && typeof config.next === 'function') {
    config = { ...config, next: gateNext(config.gate, config.next) };
  }
  // Owner guard (per source, no shared state): when this source declares owners, each generation call checks whether the
  // running root is one of them via ownerAllows() from source-owner-guard.js. A mismatch returns null for this source only,
  // records one owner-mismatch history event, and increments this source's own counter. Other sources are unaffected.
  if (config && config.owners !== undefined && typeof config.next === 'function') {
    const ownedNext = config.next;
    const owners = config.owners;
    config = {
      ...config,
      next: (...args) => {
        let runningRoot;
        try {
          runningRoot = runningRootForOwnerGuard();
        } catch (err) {
          if (err instanceof ConfigReadError) {
            process.stderr.write(`[owner-guard] ${err.message}; owner-gated source "${name}" disabled\n`);
            return null;
          }
          throw err;
        }
        if (ownerAllows(runningRoot, owners)) return ownedNext(...args);
        recordOwnerMismatch(name, runningRoot, owners);
        return null;
      },
    };
  }
  // `variantOf` (task-atomization plugin, docs/design-notes/task-atomization-plugin.md): this source is a smaller-scoped VARIANT of another source -- the
  // same kind of work shaped for a smaller model. Metadata only: the scorecard / dashboards group a variant with its parent. Validated shape-wise here;
  // the parent need not be registered yet (plugins load in any order).
  if (config && config.variantOf !== undefined && config.variantOf !== null) {
    if (typeof config.variantOf !== 'string' || !config.variantOf.trim() || config.variantOf === name) {
      throw new Error(`Task source "${name}": variantOf must name a different source (got ${JSON.stringify(config.variantOf)})`);
    }
  }
  registry[name] = { name, ...config };
}

/**
 * Get all registered sources sorted by priority.
 * @returns {object[]} Array of stored entries.
 */
function getRegisteredSources() {
  // applyOnly entries (src/lib/apply-core.js writeArtifact dispatch targets, AC-212) are not real task sources: never enumerate them.
  return Object.values(registry).filter((s) => !s.applyOnly).sort((a, b) => {
    const pa = a.priority ?? Infinity;
    const pb = b.priority ?? Infinity;
    return pa - pb;
  });
}

/**
 * Get a single registered source by name.
 * @param {string} name - The source name to look up.
 * @returns {object|undefined} The stored entry or undefined.
 */
function getRegisteredSource(name) {
  return registry[name] ?? undefined;
}

/**
 * Declare that tasks carrying `task.source === fromField` belong to the registry entry
 * `toName`. Called by a plugin's registration file (e.g.
 * registerSourceAlias('deadcode_triage', 'unused_export')) so resolveSourceName() doesn't
 * need a hardcoded `if` for every out-of-tree source's naming quirk. This maps a task.source stamp only;
 * routing by task.domain goes through registerDomainAlias(domain, toName).
 * @param {string} fromField - the value a generated task stamps on its `source` field
 * @param {string} toName - the registry key that source registered under
 */
function registerSourceAlias(fromField, toName) {
  sourceAliases[fromField] = toName;
}

/**
 * Declare that tasks carrying `task.domain === domain` belong to the registry entry `toName`.
 * Looked up at call time (never cached), so registration order between plugins does not matter.
 * @param {string} domain - the value a task stamps on its `domain` field
 * @param {string} toName - the registry key that source registered under
 */
function registerDomainAlias(domain, toName) {
  domainAliases[domain] = toName;
}

/** Register this package's own built-in domain/source quirks through the public alias calls. */
function seedBuiltinAliases() {
  registerDomainAlias('adhoc', 'adhoc');
  registerDomainAlias('secondbrain', 'secondbrain');
  // See resolveSourceName(): source:'manual' is adhoc-shaped whatever domain landed on the task.
  registerSourceAlias('manual', 'adhoc');
}

/**
 * Clear all registered sources, source aliases, domain aliases and unresolved-drop records, then
 * re-seed this package's own built-in aliases (they are not plugin-owned). Useful for testing.
 */
function clearRegistry() {
  Object.keys(registry).forEach(key => delete registry[key]);
  Object.keys(sourceAliases).forEach(key => delete sourceAliases[key]);
  Object.keys(domainAliases).forEach(key => delete domainAliases[key]);
  unresolvedDrops.clear();
  updateCollisions.length = 0;
  seedBuiltinAliases();
}

/** Total number of recorded unresolved-task drops (sum over all id/source/domain keys). */
function getUnresolvedSourceCount() {
  let n = 0;
  for (const d of unresolvedDrops.values()) n += d.count;
  return n;
}

/** Recorded unresolved drops: [{ taskId, source, domain, count }]. */
function getUnresolvedSources() {
  return [...unresolvedDrops.values()].map(d => ({ ...d }));
}

/**
 * Resolves which registry entry a task belongs to. Most sources register under the exact
 * same name as task.source, but two of this package's built-ins do not: adhoc tasks carry
 * domain: 'adhoc', source: 'manual'; secondbrain tasks carry domain: 'secondbrain', source:
 * 'inbox'. A consumer with its own non-matching source (e.g. this pipeline's own
 * unused_export, whose task.source is 'deadcode_triage') is covered by registering it instead of editing this function:
 * registerSourceAlias(task.source, name) for a task.source stamp, and registerDomainAlias(task.domain, name)
 * for a task.domain value. This function needs no change for a new consumer's naming quirk.
 *
 * task.source === 'manual' also resolves to 'adhoc' regardless of domain -- confirmed
 * live 2026-08-17 (Brain Dump #67): app.py's api_brain_dump_prioritize ("Process now")
 * stamps domain via default_task_domain(), which prefers the literal key 'default' over
 * 'adhoc' whenever a project's task-domains.json has BOTH (this project's own does) --
 * so "adhoc tasks carry domain: 'adhoc'" is only true for a consumer whose
 * task-domains.json has no 'default' key, not for this package's own self-hosted use.
 * source:'manual' is otherwise only ever set by queue-adhoc-task.js's CLI and
 * api_brain_dump_prioritize -- both adhoc-shaped regardless of which domain string
 * landed on the task -- so this is a safe, unambiguous second identifier, not a guess.
 *
 * Precedence: domain alias (registerDomainAlias), then source alias (registerSourceAlias),
 * then task.source unchanged.
 *
 * REQUIRES AN INITIALIZED REGISTRY: it only resolves against what has been registered so far.
 * Built-in aliases are seeded at module load; sources and plugin aliases register in their own
 * registration files. Called earlier, it returns the unresolved result (task.source unchanged) --
 * not an error, and the miss is never cached. When the registry has entries but the result is
 * not one of them, one drop is recorded (see getUnresolvedSources()), keyed by task id, raw
 * source and raw domain. With an empty registry nothing is recorded.
 * @param {object} task - The task record.
 * @returns {string} The registry name to look up.
 */
function resolveSourceName(task) {
  const domainHit = task.domain !== undefined && Object.hasOwn(domainAliases, task.domain) ? domainAliases[task.domain] : undefined;
  const sourceHit = Object.hasOwn(sourceAliases, task.source) ? sourceAliases[task.source] : undefined;
  // A source alias that targets 'adhoc' wins over a non-adhoc domain alias (source:'manual' is adhoc-shaped whatever domain it carries).
  const resolved = (sourceHit === 'adhoc' ? sourceHit : (domainHit || sourceHit)) || task.source;
  if (registry[resolved] === undefined && Object.keys(registry).length > 0) {
    const key = JSON.stringify([task.id ?? null, task.source ?? null, task.domain ?? null]);
    const rec = unresolvedDrops.get(key);
    if (rec) rec.count += 1;
    else unresolvedDrops.set(key, { taskId: task.id ?? null, source: task.source ?? null, domain: task.domain ?? null, count: 1 });
  }
  return resolved;
}

/**
 * Merge additional fields into an ALREADY-registered source (e.g. attaching
 * buildPlanPrompt/buildImplementPrompt/apply/groundingFields after the initial
 * { priority, next } registration). Inverse safety check of registerTaskSource: that
 * throws if the name already exists, this throws if it does NOT.
 * @param {string} name - The source name to update.
 * @param {object} partialConfig - Fields to merge into the existing entry.
 */
function updateTaskSource(name, partialConfig) {
  if (registry[name] === undefined) {
    throw new Error(`Cannot update unregistered task source: "${name}"`);
  }
  // Same gate as registration: a gated source's next() must stay gated even when it is attached
  // or replaced after registration, or when a gate is attached later.
  validateGate(name, partialConfig);
  // Record every overwrite of an already-set field (before the gate reassignment below, so the
  // caller's own values are compared). The merge result itself is unchanged.
  for (const key of Object.keys(partialConfig)) {
    const previous = registry[name][key];
    if (previous !== undefined && previous !== partialConfig[key]) {
      updateCollisions.push({ name, field: key, previous, next: partialConfig[key], at: Date.now() });
      if (updateCollisions.length > UPDATE_COLLISION_CAP) updateCollisions.shift();
    }
  }
  const merged = { ...registry[name], ...partialConfig };
  if (typeof merged.gate === 'function' && typeof merged.next === 'function' && !gatedNextFns.has(merged.next)) {
    partialConfig = { ...partialConfig, next: gateNext(merged.gate, merged.next) };
  }
  Object.assign(registry[name], partialConfig);
}

/** Recorded updateTaskSource overwrites of already-set fields: [{ name, field, previous, next, at }]. Returns a copy. */
function getUpdateCollisions() {
  return updateCollisions.map(r => ({ ...r }));
}

/** The parent source `name` is a variant of, or null. Follows chains (a variant of a variant) to the root; cycle-safe. */
function variantParentOf(name) {
  let cur = name;
  const seen = new Set();
  while (registry[cur] && registry[cur].variantOf && !seen.has(cur)) {
    seen.add(cur);
    cur = registry[cur].variantOf;
  }
  return cur === name ? null : cur;
}

/** Names of the sources registered as (direct or indirect) variants of `parent`. */
function getVariantsOf(parent) {
  return Object.keys(registry).filter((n) => variantParentOf(n) === parent);
}

seedBuiltinAliases();

module.exports = { variantParentOf, getVariantsOf, registerTaskSource, getRegisteredSources, getRegisteredSource, clearRegistry, updateTaskSource, resolveSourceName, registerSourceAlias, registerDomainAlias, getUnresolvedSourceCount, getUnresolvedSources, getUpdateCollisions, ownerMismatchCounts };