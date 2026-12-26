'use strict';

// Hub priority (2026-09-09, Grimmethy: "I'd like the hubs to be sortable either
// alphabetically by name or by priority ... Right now Hubs seem to be handled at random
// with new hubs being worked on before old hubs are finished ... The highest priority hub
// should always be worked on next until it is either ready to merge or gets blocked").
//
// A coordinating hub (queue/coordinating/<id>.json) may carry an integer `hubPriority`:
// LOWER means more urgent (same convention as task-source-registry priorities and
// next-claimable-task.js's `priority` sort). It is operator-set from the Hub Tasks tab
// (POST /api/task-anywhere/<id>/hub-priority) and never auto-cleared -- it survives every
// coordinator-sweep reconcile, same discipline as `premiumPriority`.
//
// Ordering rule, used identically by the dashboard's Hub Tasks tab AND by the worker
// claim path (task-sources.js's nextAdhocTask, next-claimable-task.js's ranking) so the
// two can never disagree about which hub is "next":
//
//   1. hubs with an explicit numeric hubPriority, ascending by that number
//   2. then hubs with no hubPriority: fewest unbuilt pieces first (closest to done), then oldest-first by `createdAt`
//      (FIFO -- directly answers "new hubs being worked before old hubs are finished")
//
// A hub child inherits its owning hub's key. The child -> hub link is already plumbed
// everywhere: apply-task.js copies promptContext.decomposedFrom onto task.parentHub, and
// every decompose producer (apply-adhoc-diff.js, file-decompose-to-hub.js,
// product-spec-to-hub.js) stamps promptContext.decomposedFrom.

const fs = require('fs');
const path = require('path');
const { QUEUE_STATES } = require('./task-anywhere.js');
const { isSilentNoop } = require('./silent-noop.js');
const { dependencyReleased } = require('./dependency-release.js');   // the ONE rule for "is this dependency finished" (leaf module, node built-ins only)

// A hub with no explicit priority sorts AFTER every explicitly-ranked hub. Kept finite so
// callers can do plain arithmetic sorts without special-casing Infinity.
const UNRANKED_HUB_PRIORITY = 1e9;

// Hub-work claim tier (2026-09-30, Grimmethy: hub sub-tasks need a slot below premiumPriority -- which resolves to
// -Infinity and beats everything -- but ahead of ordinary work). A task that is hub work (an `atomic` decompose child, or a
// child of a LIVE coordinating hub) ranks here in next-claimable-task.js, so it outranks every registered source priority
// (all >= 1) without a per-task stamp that could drift from hub membership. Within the tier the existing hub key
// (hubPriority asc, hub createdAt asc) then mtime still decide. Priority ordering only -- sequencing between siblings stays
// the generation-time siblingHolds gate.
const HUB_TIER_PRIORITY = -1000;

// Accepts whatever the dashboard route was handed; returns an integer, or null to mean
// "clear it / unranked". Non-finite, non-numeric -> null.
function normalizeHubPriority(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.trunc(n);
}

// The owning-hub id for a task, or null. `parentHub` (stamped by apply-task.js) wins;
// promptContext.decomposedFrom is the raw link every decompose producer writes.
function hubIdForTask(task) {
  if (!task || typeof task !== 'object') return null;
  if (typeof task.parentHub === 'string' && task.parentHub.trim()) return task.parentHub.trim();
  const ctx = task.promptContext;
  if (ctx && typeof ctx.decomposedFrom === 'string' && ctx.decomposedFrom.trim()) return ctx.decomposedFrom.trim();
  return null;
}

// Pieces of a hub not yet built (progress.total - progress.built), or null when the record does not say. Closest-to-done ordering (owner 2026-11-06):
// finishing a hub takes it off the held list, so among hubs of equal rank the one with the fewest unbuilt pieces is worked first.
function remainingPieces(hub) {
  const p = hub && hub.progress;
  if (!p || !Number.isFinite(p.total) || !Number.isFinite(p.built)) return null;
  return Math.max(0, p.total - p.built);
}

// { found, rank, createdAt, remaining } for a hub id. `found` is false when no live coordinating
// record exists (the hub already completed and left coordinating/, or the id is a plain
// adhoc parent that never became a hub) -- callers use that to decide whether a child
// still counts as "hub work" for prioritisation.
function readHubOrderKey(pipelineDir, hubId, cache) {
  if (!hubId) return { found: false, rank: UNRANKED_HUB_PRIORITY, createdAt: null, remaining: null };
  if (cache && cache.has(hubId)) return cache.get(hubId);
  let key = { found: false, rank: UNRANKED_HUB_PRIORITY, createdAt: null, remaining: null };
  try {
    const raw = fs.readFileSync(path.join(pipelineDir, 'queue', 'coordinating', `${hubId}.json`), 'utf8');
    const hub = JSON.parse(raw);
    const norm = normalizeHubPriority(hub.hubPriority);
    key = {
      found: true,
      rank: norm === null ? UNRANKED_HUB_PRIORITY : norm,
      createdAt: typeof hub.createdAt === 'string' ? hub.createdAt : null,
      remaining: remainingPieces(hub),
    };
  } catch { /* no live hub record -- leave the not-found default */ }
  if (cache) cache.set(hubId, key);
  return key;
}

// The sort key for a task that may be a hub child. `isHubChild` is true only when a LIVE
// coordinating record backs the link, so a child whose hub already shipped falls back to
// ordinary ordering.
function hubOrderKeyForTask(pipelineDir, task, cache) {
  const key = readHubOrderKey(pipelineDir, hubIdForTask(task), cache);
  return { isHubChild: key.found, rank: key.rank, createdAt: key.createdAt, remaining: key.remaining };
}

// -1 / 0 / 1 comparing two { rank, createdAt } hub keys by the ordering rule above.
// A missing createdAt sorts last within the same rank.
function compareHubKeys(a, b) {
  if (a.rank !== b.rank) return a.rank - b.rank;
  const ar = Number.isFinite(a.remaining) ? a.remaining : Infinity;
  const br = Number.isFinite(b.remaining) ? b.remaining : Infinity;
  if (ar !== br) return ar < br ? -1 : 1;
  const ac = a.createdAt || '￿';
  const bc = b.createdAt || '￿';
  if (ac < bc) return -1;
  if (ac > bc) return 1;
  return 0;
}

// Hub-aware draft sequencing (2026-09-18, pipeline hardening -- Grimmethy: "These hub
// tasks are closely linked in reality, they should be closely linked in the code").
//
// Root-caused live: a 3-sub-task hub (add a gate carve-out -> guard the review path
// against it -> add tests proving both) had sub-task 2 draft/redraft THREE times while
// sub-tasks 0 and 1 sat at `pending-merge` -- approved and applied, but not yet actually
// merged into master. Every attempt hit the same wall: sub-task 2's own review ran
// against a checkout that didn't have sub-tasks 0/1's code yet, so the very behavior
// sub-task 2 was written to test (and needs present to pass its own review) simply wasn't
// there. dependsOn (see isDependencySatisfied's own header in task-sources.js) exists
// for exactly this and was even declared on the stuck task -- but its `stacked`-branch
// exemption reported the dependency satisfied the moment the prerequisite reached
// queue/done/, without confirming the REVIEW environment could actually see that code.
// A single dependsOn edge is also only as complete as whoever authored the decompose
// remembered to declare -- sub-task 2 here named only ONE of its two real prerequisites.
//
// Dependency-gated: a child should not be drafted while an EARLIER-ordered sibling in the
// SAME hub hasn't actually landed on main yet, but only when the child's `dependsOn` names
// that sibling, or the child is on a stacked branch and the sibling sits on the same
// branch (so the draft/review can see it). It sits alongside the fine-grained dependsOn
// check in task-sources.js, not in place of it; either one blocking is enough to hold a
// candidate. The pending-merge-on-same-stack exception remains: a sibling approved and
// applied to the same branch is already visible to the child's review environment.
//
// Resolved = no code from this sibling will EVER land on main, so there's nothing left
// to wait for. This is the full TERMINAL_STAGES set from task-disposition.js minus
// 'pending-merge' (the one terminal stage that means "real code exists and genuinely
// hasn't landed yet" -- the whole reason this check exists), plus classifyChildStatus's
// own 'gone' (record missing entirely). Confirmed live via a dry run against the real
// queue before this shipped: 8 real tasks across 5 hubs would have been held FOREVER
// without this -- each one's "earlier sibling" had already resolved as 'noop' (no code
// change was needed) or similar, so waiting for it to reach 'merged' specifically would
// never happen; that's a brand-new permanent deadlock, the exact failure class this
// feature exists to close, not open.
//   merged          -- landed on main, obviously resolved
//   applied-direct  -- committed straight to main (directToMain sources), already there
//   filed           -- apply wrote a doc/candidate-list entry, no branch was ever created
//   dismissed       -- reviewed and dismissed as a false positive, no code was produced
//   noop            -- apply concluded no change was needed
//   abandoned       -- branch gone, work lost -- a human already accepted that outcome
//   superseded      -- this task record's own identity is moot; whatever superseded it
//                      is a SEPARATE record this check will see on its own merits
//   gone            -- the task record can't be found at all (aged out, hand-removed)
const SIBLING_RESOLVED_STATUSES = new Set([
  'merged', 'applied-direct', 'filed', 'dismissed', 'noop', 'abandoned', 'superseded', 'aged-out', 'gone',
]);

// A stacked chain (queueSubTasks' `after` chain, or a file-decompose stacked hub) commits every step onto ONE shared branch, and each
// step's draft AND review read that branch's tip (stacked-grounding.js resolveGroundingRef), so an earlier sibling that is `pending-merge`
// ON THE SAME BRANCH is visible to this child -- the very thing this check exists to guarantee. Waiting for its merge would freeze the
// chain at "step 1 of N" until a human merged a half-built branch (PropertyForager function-length-fix-ac-2, 2026-09-20: piece 2 held
// with dependsOn satisfied, this check the only thing left). A non-stacked sibling, or one on a different branch, still holds.
// A sibling whose subTasks status says 'noop' may be a silent noop (src/silent-noop.js): apply closed it as
// 'no diff' although nothing was built. Read its done record; a silent noop is NOT resolved (2026-12-06).
function siblingIsSilentNoop(pipelineDir, siblingId) {
  if (!siblingId) return false;
  try {
    return isSilentNoop(JSON.parse(fs.readFileSync(path.join(pipelineDir, 'queue', 'done', `${siblingId}.json`), 'utf8')));
  } catch { return false; }
}

function siblingIsOnStackedBranch(pipelineDir, siblingId, branch) {
  if (!siblingId || !branch) return false;
  for (const state of QUEUE_STATES) {
    try {
      const rec = JSON.parse(fs.readFileSync(path.join(pipelineDir, 'queue', state, `${siblingId}.json`), 'utf8'));
      if (rec && rec.stacked && rec.stacked.branch === branch) return true;
    } catch { /* not in this state */ }
  }
  return false;
}

// { blocked, blockingSiblingId?, blockingSiblingStatus? } for a task that may be a hub
// child. `blocked: false` when the task isn't a hub child, its hub record can't be read,
// it isn't listed in the hub's own subTasks, or it's first in that list (nothing earlier
// to wait on). Otherwise reports the first (lowest-indexed) earlier sibling whose status
// isn't in SIBLING_RESOLVED_STATUSES yet.
function hubHasUnmergedEarlierSibling(pipelineDir, task, hubRecord = null) {
  const hubId = hubIdForTask(task);
  if (!hubId) return { blocked: false };
  const taskId = task && typeof task.id === 'string' ? task.id : null;
  if (!taskId) return { blocked: false };

  // `hubRecord`: the caller already holds a fresher copy (coordinator-sweep, mid-reconcile) than what is on disk.
  let hub = hubRecord;
  if (!hub) {
    try {
      hub = JSON.parse(fs.readFileSync(path.join(pipelineDir, 'queue', 'coordinating', `${hubId}.json`), 'utf8'));
    } catch {
      return { blocked: false }; // no live hub record -- nothing to sequence against
    }
  }
  const subTasks = Array.isArray(hub.subTasks) ? hub.subTasks : [];
  const myIndex = subTasks.findIndex((s) => s && s.id === taskId);
  if (myIndex <= 0) return { blocked: false }; // not listed, or first in order

  const myBranch = task && task.stacked && task.stacked.branch ? task.stacked.branch : null;
  const myDeps = Array.isArray(task.dependsOn) ? task.dependsOn : [];
  for (let i = 0; i < myIndex; i += 1) {
    const sib = subTasks[i];
    if (!sib) continue;
    if (!SIBLING_RESOLVED_STATUSES.has(sib.status) || (sib.status === 'noop' && siblingIsSilentNoop(pipelineDir, sib.id))) {
      // Pending-merge on the same stacked branch is visible to this child -- skip.
      if (myBranch && sib.status === 'pending-merge' && siblingIsOnStackedBranch(pipelineDir, sib.id, myBranch)) continue;
      // Block only when the child depends on this sibling, or the child is stacked and
      // this sibling sits on the same branch (so the child's draft/review can see it).
      const onSameStack = myBranch && siblingIsOnStackedBranch(pipelineDir, sib.id, myBranch);
      // 2026-12-15 (owner decision): a sibling the child NAMES in dependsOn is judged by the dependency rule (dependency-release.js), the same rule the
      // dispatch queue and the lane claim use, not by this hub's own status copy for that sibling. Before, a sibling the rule called finished (merged,
      // stacked and done, on main by commit trailer) still held its dependent here while the hub's status read 'pending-merge'/'in-progress', so
      // dispatch offered the piece and the claim always refused it. A dependency the rule does not release still holds, as before.
      const dependsHold = myDeps.includes(sib.id) && !dependencyReleased(pipelineDir, sib.id);
      if (dependsHold || onSameStack) {
        return { blocked: true, blockingSiblingId: sib.id, blockingSiblingStatus: sib.status };
      }
    }
  }
  return { blocked: false };
}

// Default hub-order hook bundle (hub-tasks extraction S1, 2026-09-23). task-sources.js and
// next-claimable-task.js resolve `orderCandidate`/`compareKeys`/`siblingHolds` through a
// source registration's optional `hubOrder` field instead of calling this file's named
// exports directly -- a future hub-tasks plugin registration can supply its own hub-order
// semantics there without either caller needing to change. Every source that doesn't
// declare `hubOrder` (i.e. everything except adhoc/derived_task today) falls back to this
// bundle, which is exactly the inline behaviour both callers already had -- unchanged
// unless a registration opts into something else.
function orderCandidate(pipelineDir, task, cache) {
  const hubKey = hubOrderKeyForTask(pipelineDir, task, cache);
  return { isHubWork: !!(task && task.atomic) || hubKey.isHubChild, hubKey };
}

function siblingHolds(pipelineDir, task, hubRecord) {
  return hubHasUnmergedEarlierSibling(pipelineDir, task, hubRecord).blocked;
}

// True when `task` belongs in the hub claim tier: atomic decompose child OR child of a live coordinating hub.
function isHubTierTask(pipelineDir, task, cache) {
  return !!orderCandidate(pipelineDir, task, cache).isHubWork;
}

const DEFAULT_HUB_ORDER = {
  orderCandidate,
  compareKeys: compareHubKeys,
  siblingHolds,
};

module.exports = {
  UNRANKED_HUB_PRIORITY,
  HUB_TIER_PRIORITY,
  isHubTierTask,
  normalizeHubPriority,
  hubIdForTask,
  readHubOrderKey,
  hubOrderKeyForTask,
  compareHubKeys,
  hubHasUnmergedEarlierSibling,
  DEFAULT_HUB_ORDER,
};
