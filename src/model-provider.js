'use strict';

// Per-task-source model backend selection: routes local-draft.js's/review-task.js's
// default `call`/`majorityVote` between the local Ollama model (local-client.js) and
// Claude Code CLI under a subscription (claude-client.js), by task.source.
//
// Added 2026-08-16 alongside claude-client.js specifically so this doesn't repeat
// model-strategies.js's own fate -- that module (per-model generation-parameter
// overrides) shipped fully built and tested but was never actually wired into
// local-draft.js/local-client.js on the Linux port, so it's had zero real callers
// since. The mechanism here is deliberately the smallest thing that actually gets
// used: one env var, one lookup function, called from the one place selection happens.
//
// AGENT_MANAGER_CLAUDE_SOURCES: comma-separated task.source values that should draft
// (and, for review-task.js, vote) using Claude instead of the local model. Empty/unset
// means every source stays on the local model -- i.e. this integration is fully opt-in per
// source, never a silent default switch.
//
// 2026-09-01: the reasoning *tier* ('high') no longer routes to Claude. It only selects
// the worker-reasoning lane + bigger local budgets. Claude is reached solely through
// AGENT_MANAGER_CLAUDE_SOURCES / AGENT_MANAGER_FORCE_PROVIDER / a backend:'claude'
// modelProfile. See providerFor().

const local = require('./local-client.js');
const claude = require('./claude-client.js');
const { getRegisteredSource, resolveSourceName } = require('./task-source-registry.js');
const { getConfig } = require('./config.js');
const { getModelProfile } = require('./model-profile-registry.js');

// Unknown modelProfile names already warned about in this process, so a typo'd profile
// produces one visible warning instead of one per call (resolveModelProfile() runs on every
// providerFor()/labelFor() call).
const warnedUnknownProfiles = new Set();

const CLAUDE_SOURCES = new Set(
  (process.env.AGENT_MANAGER_CLAUDE_SOURCES || '').split(',').map((s) => s.trim()).filter(Boolean),
);

// Backend registry: name -> { module, label(), resolveEndpoint(override?) }. 'ornith' aliases
// the 'local' entry (same Ollama backend). Extend via registerBackend(); unknown names -> null.
const backends = new Map();

function registerBackend(name, entry) {
  backends.set(name, entry);
}

function getBackend(name) {
  return backends.get(name) || null;
}

registerBackend('local', {
  module: local,
  label: () => process.env.LOCAL_MODEL,
  resolveEndpoint: () => process.env.OLLAMA_URL || OLLAMA_DEFAULT_URL,
});
registerBackend('claude', {
  module: claude,
  label: () => `claude:${process.env.CLAUDE_MODEL || 'sonnet'}`,
  resolveEndpoint: () => null,
});
registerBackend('ornith', backends.get('local'));

// Accepts either a bare source-name string (legacy call shape, still used by
// model-provider.test.js and anywhere else that only has the string on hand) or a full
// task object -- normalized to a task-shaped object either way so reasoningTierFor() has
// one consistent input.
function normalizeTask(sourceOrTask) {
  return typeof sourceOrTask === 'string' ? { source: sourceOrTask } : (sourceOrTask || {});
}

// Single source of truth for "should this task run on the high-reasoning (Claude) or
// low-reasoning (local model) tier" -- used by providerFor()/labelFor() below AND by
// local-worker.sh's worker-lane claim filter (via a `node -e` call into this module), so
// the two can never disagree about which lane a task belongs on. Checked in order:
//   1. task.reasoningTier -- a per-instance override, e.g. the Brain Dump #77 automatic
//      high-reasoning retry for a needs-clarification task whose FIRST (low-tier) attempt
//      already failed to resolve confidently (see task-sources.js's
//      nextPathPrefetchResolveTask()) -- the same *source* (path_prefetch_resolve) needs
//      to run on different tiers depending on which attempt this is, which a static
//      per-source default alone can't express.
//   2. AGENT_MANAGER_TASK_TIERS -- the dashboard's Job List "Worker Type" column, a
//      per-source human override that wins over a source's own baked-in default (but not
//      over #1's one-off automatic escalation, which only applies to the specific task
//      that already failed once).
//   3. the task's registered source's own static `reasoningTier` (e.g. adhoc, registered
//      'high' in task-sources.js so the worker-reasoning lane -- which runs its own local
//      write-agentic draft tier -- claims it instead of worker-1).
//   4. AGENT_MANAGER_CLAUDE_SOURCES -- see providerFor(); the ONLY thing here that still
//      forces a Claude backend, and only for the sources explicitly listed.
//   5. default: 'low'.
function reasoningTierFor(task) {
  const t = normalizeTask(task);
  if (t.reasoningTier) return t.reasoningTier;
  const sourceName = resolveSourceName(t);
  // getConfig() throws when AGENT_MANAGER_REPO_ROOT is unset (config.js's own hard
  // requirement, for fields this function has nothing to do with) -- reasoningTierFor()
  // used to be a lightweight, env-independent function callable from any context
  // (including tests, and local-worker.sh's own `node -e` worker-lane filter call),
  // and taskTierOverrides itself is derived purely from AGENT_MANAGER_TASK_TIERS with no
  // real repoRoot dependency at all (see config.js), so a missing/misconfigured repoRoot
  // must not block this function the same "a capability check failing here must never
  // block real work" way gpu-guard.js/model-inflight-lock.js's own best-effort reads do.
  let taskTierOverrides;
  try {
    ({ taskTierOverrides } = getConfig());
  } catch (err) {
    console.warn(`[model-provider] Failed to load taskTierOverrides from config; falling back to defaults: ${err.message}`);
    taskTierOverrides = null;
  }
  if (taskTierOverrides && taskTierOverrides[sourceName]) return taskTierOverrides[sourceName];
  const entry = getRegisteredSource(sourceName);
  if (entry && entry.reasoningTier) return entry.reasoningTier;
  if (CLAUDE_SOURCES.has(t.source)) return 'high';
  return 'low';
}

// AGENT_MANAGER_FORCE_PROVIDER ('local'|'claude'): per-process override set by
// local-worker.sh's refresh_active_model() when the Workers tab's worker-reasoning
// dropdown picks a local model instead of a Claude one (2026-08-18, Grimmethy: "reasoning
// is set to only show subscription models -- I need to be able to select from both
// subscription and local models"). Only local-worker.sh's worker-reasoning* lane ever
// sets this; every other caller of providerFor() (worker-1's low-tier tasks, reviewer's
// votes, etc.) is unaffected since the env var is unset in their process tree. Checked
// BEFORE reasoningTierFor()-based routing so it wins regardless of the task's own tier --
// but adhoc/research_task's agentic implement calls (local-draft.js's own
// resolveSourceName()==='adhoc'/'research_task' branches) bypass providerFor() entirely
// and are never affected either way; those need Claude Code CLI's real tool access
// (Read/Edit/Bash/WebSearch), which the local model cannot provide, so forcing them onto a local
// model would silently produce garbage instead of a real implementation -- this override
// only ever reaches the generic, non-agentic call/majorityVote path.
function forcedProvider() {
  const forced = process.env.AGENT_MANAGER_FORCE_PROVIDER;
  if (forced === 'local' || forced === 'claude') return getBackend(forced).module;
  return null;
}

// 2026-08-24 (model-profile-registry.js): resolves the task's registered source's own
// `modelProfile` flag (same convention emptyApproval/advisoryProse/candidateFulfillment
// already use -- an arbitrary property on the registerTaskSource() config, no schema
// enforced there) to a real profile, or null if none is declared. Checked AFTER
// forcedProvider() -- a human's dashboard/env override always wins outright, same
// precedence AGENT_MANAGER_FORCE_PROVIDER already had over reasoningTierFor() -- so a
// profile only ever applies when nothing more specific overrides it. Returns null (not a
// throw) for an unknown profile name, same fail-open convention getRegisteredSource()
// itself uses for an unregistered source: a typo'd profile name falls back to today's
// tier-based default instead of crashing task generation.
function resolveModelProfile(sourceOrTask) {
  if (forcedProvider()) return null;
  const t = normalizeTask(sourceOrTask);
  const entry = getRegisteredSource(resolveSourceName(t));
  const profileName = entry && entry.modelProfile;
  if (!profileName) return null;
  const profile = getModelProfile(profileName);
  if (profile) return profile;
  // Fail-open stays (return null below), but a typo'd profile name must not be silent: warn
  // once per name per process.
  if (!warnedUnknownProfiles.has(profileName)) {
    warnedUnknownProfiles.add(profileName);
    console.warn(`[model-provider] Source '${resolveSourceName(t)}' declares unknown modelProfile '${profileName}'; falling back to tier-based routing.`);
  }
  return null;
}

// 2026-09-01 (Grimmethy: "Those reasoning workers are supposed to go through qwen. Claude
// needs to be removed as a dependency from that system."): the reasoning *tier* no longer
// implies a provider. 'high' still exists -- it puts the task on the worker-reasoning lane
// with bigger local turn/context budgets -- but drafting runs on the local model unless a
// deployment explicitly opts a source back onto Claude via AGENT_MANAGER_CLAUDE_SOURCES
// (or AGENT_MANAGER_FORCE_PROVIDER=claude / a backend:'claude' modelProfile). Nothing in
// the pipeline requires Claude any more; adhoc drafts via a local write-agentic tier and
// research_task blocks cleanly when Claude isn't configured.
function providerFor(sourceOrTask) {
  const forced = forcedProvider();
  if (forced) return forced;
  const profile = resolveModelProfile(sourceOrTask);
  const key = profile
    ? (profile.backend === 'claude' ? 'claude' : 'local')
    : (CLAUDE_SOURCES.has(normalizeTask(sourceOrTask).source) ? 'claude' : 'local');
  return (getBackend(key) || getBackend('local')).module;
}

// Display/stats label for whichever backend providerFor(source) actually picked --
// used for model-stats.db's `model` column (see model-stats-client.js) so a call
// routed to Claude is recorded as such instead of a generic local-backend label,
// which would have silently mislabeled every Claude-served call once this routing
// existed. Separate from providerFor() itself (rather than attaching `.label` to the
// local/claude module objects) so providerFor()'s return value stays exactly the
// required module -- model-provider.test.js asserts identity against it.
// No hardcoded fallback tag if LOCAL_MODEL is unset -- see local-client.js's own comment
// for why (2026-08-22, Grimmethy: "models should be fully interchangeable and their
// names should not be hardcoded anywhere").
function labelFor(sourceOrTask) {
  const forced = process.env.AGENT_MANAGER_FORCE_PROVIDER;
  if (forced === 'local' || forced === 'claude') return getBackend(forced).label();
  const profile = resolveModelProfile(sourceOrTask);
  if (profile) {
    return profile.backend === 'claude'
      ? `claude:${profile.model || process.env.CLAUDE_MODEL || 'sonnet'}`
      : (profile.model || process.env.LOCAL_MODEL);
  }
  // Mirrors providerFor(): 'high' no longer means Claude; only an explicit opt-in does.
  const key = CLAUDE_SOURCES.has(normalizeTask(sourceOrTask).source) ? 'claude' : 'local';
  return (getBackend(key) || getBackend('local')).label();
}

// AC-4 (arch_import_review candidate): a single, auditable place to resolve a provider's
// base URL, instead of leaving it scattered/duplicated across client modules. Exported
// only so AC-5's own unit tests can exercise it directly (the original candidate spec
// asked for this to stay unexported, but that's unworkable together with a companion
// "add unit tests for it" task) -- it plays no part in providerFor()/labelFor()'s actual
// routing, which is keyed by MODULE IDENTITY (the real `local`/`claude` objects above),
// not by a string key, so this introduces its own small string-keyed scheme rather than
// reusing one that doesn't actually exist yet.
//
// 'claude' has no real base-URL concept: claude-client.js invokes the `claude` CLI
// binary as a subprocess (CLAUDE_CLI_BIN), it never makes an HTTP call to any endpoint
// -- so there is no meaningful URL to default OR override for it. Only 'local'/'ornith'
// (both alias the same Ollama backend local-client.js talks to over HTTP) have one:
// OLLAMA_URL, already the live env var local-client.js itself reads, default
// 'http://localhost:11434'. An earlier draft attempt at this same candidate invented an
// unrelated PROVIDER_DEFAULT_URLS constant that appears nowhere in the real grounding
// source (flagged ungrounded-field, escalated to needs-clarification) -- this reuses the
// actual live default/env var instead of inventing a new one.
const OLLAMA_DEFAULT_URL = 'http://localhost:11434';
function getEndpoint(source, override) {
  if (override) return override;
  const entry = getBackend(source);
  return entry ? entry.resolveEndpoint() : null; // 'claude' (no HTTP endpoint) and unknown names -> null.
}

module.exports = { providerFor, labelFor, reasoningTierFor, resolveModelProfile, getEndpoint, registerBackend, getBackend };
