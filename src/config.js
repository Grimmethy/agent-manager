'use strict';

// Single source of truth for every env-var-driven setting this package reads. A consumer
// project sets these in its own environment/launcher before invoking any
// script in this package -- there is no per-project config FILE the package loads itself,
// matching the env-var style already established by local-client.js's OLLAMA_URL/
// LOCAL_MODEL and review-runner.ps1's SECOND_BRAIN_DIR, rather than inventing a second
// config mechanism alongside it.
//
// REPO_ROOT is the one REQUIRED setting -- there is no sensible package-relative default
// once this code no longer lives inside the consumer's own repo.

// The dashboard's own "Build Graph" button (Project tab) and arch_discovery/
// path-prefetch.js's graph consumers used to point at two entirely different files --
// confirmed live 2026-08-16: a user built a graph via the dashboard, expecting it to
// feed both, and neither arch_discovery nor the new path-prefetch feature ever saw it,
// since the dashboard writes to <repoRoot>/.agent-manager-cache/<grepDirsSlug>/graph.json
// (python/dashboard/app.py's project_cache_paths/_grepdirs_slug) while the Node-side
// default here pointed at <repoRoot>/graphify-out/graph.json -- a path nothing in this
// package ever actually writes to on its own (only ever populated by someone manually
// running python/build_graph.py's CLI directly, which is how this went unnoticed).
//
// Resolution order: (1) .agent-manager-cache/default/graph.json -- the common case, no
// grepDirs configured, a predictable non-hashed path per _grepdirs_slug's own "'default'
// for the common no-grepDirs case" comment; (2) if that's missing, the most recently
// modified graph.json across any .agent-manager-cache/<hash>/ subdirectory (a grepDirs-
// scoped build) -- picking freshest rather than replicating Python's exact hash algorithm
// here, which would just be two implementations to keep in sync for no real benefit;
// (3) the old graphify-out/graph.json location, kept as a last-resort fallback for
// anyone who already has one from manually running build_graph.py's CLI -- not
// regressing that existing (if rare) usage just because the dashboard button now has
// its own, preferred path.
const graphPathCache = new Map();

function resolveGraphPath(repoRoot) {
  const fs = require('fs');
  const path = require('path');
  const { canonicalPath } = require('./utils/canonical-path.js');

  const key = canonicalPath(path.resolve(repoRoot));
  if (graphPathCache.has(key)) return graphPathCache.get(key);

  const cacheDir = path.join(repoRoot, '.agent-manager-cache');

  const defaultCacheGraph = path.join(cacheDir, 'default', 'graph.json');
  if (fs.existsSync(defaultCacheGraph)) {
    graphPathCache.set(key, defaultCacheGraph);
    return defaultCacheGraph;
  }

  try {
    const candidates = fs.readdirSync(cacheDir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => path.join(cacheDir, e.name, 'graph.json'))
      .filter((p) => fs.existsSync(p))
      .map((p) => ({ p, mtime: fs.statSync(p).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime);
    if (candidates.length > 0) {
      graphPathCache.set(key, candidates[0].p);
      return candidates[0].p;
    }
  } catch {
    // cacheDir itself doesn't exist -- fall through to the legacy default below.
  }

  const fallback = path.join(repoRoot, 'graphify-out', 'graph.json');
  graphPathCache.set(key, fallback);
  return fallback;
}

const coveragePathCache = new Map();

function resolveCommunityCoveragePath(repoRoot, pipelineDir) {
  const fs = require('fs');
  const path = require('path');
  const { canonicalPath } = require('./utils/canonical-path.js');

  const key = canonicalPath(path.resolve(repoRoot));
  if (coveragePathCache.has(key)) return coveragePathCache.get(key);

  const cacheDir = path.join(repoRoot, '.agent-manager-cache');

  const defaultCacheCoverage = path.join(cacheDir, 'default', 'coverage.json');
  if (fs.existsSync(defaultCacheCoverage)) {
    coveragePathCache.set(key, defaultCacheCoverage);
    return defaultCacheCoverage;
  }

  try {
    const candidates = fs.readdirSync(cacheDir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => path.join(cacheDir, e.name, 'coverage.json'))
      .filter((p) => fs.existsSync(p))
      .map((p) => ({ p, mtime: fs.statSync(p).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime);
    if (candidates.length > 0) {
      coveragePathCache.set(key, candidates[0].p);
      return candidates[0].p;
    }
  } catch {
    // cacheDir itself doesn't exist -- fall through to the legacy default below.
  }

  const fallback = path.join(pipelineDir, 'community-coverage.json');
  coveragePathCache.set(key, fallback);
  return fallback;
}

function getConfig() {
  const path = require('path');
  const repoRoot = process.env.AGENT_MANAGER_REPO_ROOT;
  if (!repoRoot) {
    throw new Error('AGENT_MANAGER_REPO_ROOT env var is required (absolute path to the consumer repo this pipeline operates on).');
  }

  const pipelineDir = process.env.AGENT_MANAGER_PIPELINE_DIR || repoRoot;
  // applyRepoRoot (2026-09-07, Grimmethy: "I'd love to fix the auto-stash situation...
  // it wasn't enough of an issue before the second GPU was plugged in"): git-runner.js's
  // resetToMain() runs `git stash push -u` + `git reset --hard origin/<main>` against
  // repoRoot on every apply -- necessary for a clean apply, but repoRoot is also the SAME
  // directory a human edits live in interactive sessions. That collision has repeatedly
  // stashed real uncommitted work mid-session (documented in git-runner.js's own header:
  // "this repo is sometimes edited live in the same working tree the pipeline operates
  // on"), and a second GPU raised real task throughput enough that resetToMain() now
  // fires often enough to make the collision a routine occurrence rather than a rare one.
  // AGENT_MANAGER_APPLY_REPO_ROOT lets apply-task.js's own destructive git operations
  // (and the file writes that precede them -- see applyTask's own `repoRoot` param,
  // which both writeArtifact and createRealGitRunner share) target a SEPARATE, dedicated
  // worktree instead, while every OTHER consumer of `repoRoot` (grounding, harness
  // search, the dashboard) keeps reading the shared interactive checkout exactly as
  // before -- unset, this defaults to `repoRoot` so nothing changes for a deployment
  // that hasn't set up a dedicated apply worktree.
  const applyRepoRoot = process.env.AGENT_MANAGER_APPLY_REPO_ROOT || repoRoot;
  const secondBrainDir = getSecondBrainDir();
  // Default '.' (the whole repo), not a guessed 'frontend/src,backend/src' split --
  // root-caused 2026-09-16 via docs/arch-import-pipeline.md's own pre-flight checklist
  // ("Confirm AGENT_MANAGER_GREP_DIRS actually covers agent-manager's own repo layout...
  // a silent empty-grep result would make every arch_import draft ungrounded without any
  // obvious error"): the old default only ever matched a literal frontend+backend split
  // repo layout, so ANY consumer without that exact structure -- including this package's
  // own repo before AGENT_MANAGER_GREP_DIRS was added to agent-manager.env -- got a
  // silent 0-hit grounding search with no error, just quietly ungrounded drafts. A guessed
  // directory list can never fit every consumer; falling back to the repo root when unset
  // means grounding at least searches something real instead of silently searching
  // nothing, and a consumer that wants a narrower/faster scope still sets the env var
  // exactly as before -- this only changes the UNSET fallback.
  const grepAllowedDirs = (process.env.AGENT_MANAGER_GREP_DIRS || '.')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  // Where unused-export-scan.js looks. scanDirs = dirs whose files are scanned for
  // (CommonJS) export definitions; searchDirs = dirs walked for call sites of each export.
  // Both are repoRoot-relative and default to grepAllowedDirs (the same code roots the grep
  // tool is scoped to), so a consumer that already sets AGENT_MANAGER_GREP_DIRS gets sane
  // behavior for free; override independently only when scan- and search-scope must differ.
  const splitDirs = (v) => v.split(',').map((s) => s.trim()).filter(Boolean);
  const unusedScanDirs = splitDirs(process.env.AGENT_MANAGER_UNUSED_SCAN_DIRS || grepAllowedDirs.join(','));
  const unusedSearchDirs = splitDirs(process.env.AGENT_MANAGER_UNUSED_SEARCH_DIRS || grepAllowedDirs.join(','));

  // Sensible-default, overridable paths for the built-in task sources that read/write a
  // project doc file. Defaults match this pipeline's own original layout; a consumer with
  // a different docs-folder convention overrides via env var.
  //
  // These `Docs/*.md` files are all APPEND-then-`git add`-then-commit-straight-to-main
  // targets of a `directToMain` source's apply (arch_discovery, pipeline_forensics,
  // observability_review, change_review, product_spec, ...). apply-task.js runs that write
  // + `git add` inside `applyRepoRoot`, so the path MUST be rooted there too -- rooting it
  // at `repoRoot` (the interactive checkout) when the two diverge makes `git add` fail
  // with "<abs path> is outside repository at '<applyRepoRoot>'" and the task exhausts its
  // apply retries (regression from the 2026-09-07 AGENT_MANAGER_APPLY_REPO_ROOT split;
  // ~7 tasks stuck this way as of 2026-09-10). `applyRepoRoot` defaults to `repoRoot`, so
  // this is a no-op for any deployment without a dedicated apply worktree. Grounding reads
  // of these docs (nextCandidateFulfillmentTask) now come from `applyRepoRoot` too, which
  // resetToMain() keeps origin-fresh -- fresher than the interactive checkout, which only
  // updates on a manual pull.
  const troubleLogPath = process.env.AGENT_MANAGER_TROUBLE_LOG_PATH || path.join(applyRepoRoot, 'Docs', 'TROUBLE_LOG.md');
  const archReviewCandidatesPath = process.env.AGENT_MANAGER_ARCH_CANDIDATES_PATH || path.join(applyRepoRoot, 'Docs', 'ARCH_REVIEW_CANDIDATES.md');
  const archImportCandidatesPath = process.env.AGENT_MANAGER_ARCH_IMPORT_CANDIDATES_PATH || path.join(applyRepoRoot, 'Docs', 'ARCH_IMPORT_CANDIDATES.md');
  const communityCoveragePath = process.env.AGENT_MANAGER_COMMUNITY_COVERAGE_PATH || resolveCommunityCoveragePath(repoRoot, pipelineDir);
  const graphPath = process.env.AGENT_MANAGER_GRAPH_PATH || resolveGraphPath(repoRoot);
  // Owned exclusively by change_review's per-commit dirty-flagging (2026-09-24) --
  // arch_discovery only ever reads it. Deliberately a SEPARATE file from
  // communityCoveragePath: that file is already owned by the daily build_graph.py rebuild,
  // and two independent processes (a Python cron and a Node per-commit hook) writing the
  // same file invites a lost-update race neither side would ever see locally. See
  // SecondBrain/Research/architecture-review.md's staleness section for why this exists
  // alongside (not instead of) arch_discovery's own content-hash staleness check --
  // redundant, structurally independent detection of the same "this community changed"
  // fact, so a bug in one path doesn't silently blind the whole mechanism.
  const communityDirtySignalsPath = process.env.AGENT_MANAGER_COMMUNITY_DIRTY_SIGNALS_PATH || path.join(pipelineDir, 'community-dirty-signals.json');
  const domainsPath = process.env.AGENT_MANAGER_DOMAINS_PATH || path.join(pipelineDir, 'task-domains.json');
  // project_search's apply target lives OUTSIDE any single project's repo root by design
  // (see ADR-0018) -- a cross-project lead ledger, not something scoped to repoRoot the way
  // every other path above is. No repoRoot-relative default makes sense here; the fallback
  // below matches this operator's actual UsefulProjectIndex location as of 2026-07-19.
  const projectSearchIndexPath = process.env.AGENT_MANAGER_PROJECT_SEARCH_INDEX_PATH
    || path.join(path.dirname(repoRoot), 'UsefulProjectIndex', 'INDEX.md');
  // deep_dive (ADR-0019) is project_search's consumer -- its clones, per-project analysis
  // docs, and coverage tracker all live alongside INDEX.md by default (same
  // UsefulProjectIndex directory), derived from projectSearchIndexPath rather than a
  // separate repoRoot-relative default, since none of this is scoped to any one project's
  // repo any more than INDEX.md itself is.
  const deepDiveCoveragePath = process.env.AGENT_MANAGER_DEEP_DIVE_COVERAGE_PATH
    || path.join(pipelineDir, 'deep-dive-coverage.json');
  // observability_review -- REDIRECTED 2026-08-20 (Grimmethy: "What tangible benefits are
  // we getting from the huge number of observability review tasks?" -> "Make sure it's
  // fixing our project.") from scanning deep_dive's cloned EXTERNAL repos to scanning
  // repoRoot (the active project) itself: findings in someone else's unmaintained clone,
  // with no fix mechanism at all, were pure triage cost with zero shipped value (2,025
  // real Ollama calls / ~5.6h wall-clock over 5 days, 313 "genuine" verdicts, 0 fixes).
  // Unlike a frozen external clone, repoRoot changes constantly (real commits landing),
  // so "scan once, never again" no longer fits -- this now tracks a single lastScannedAt
  // (re-scan once per OBSERVABILITY_RESCAN_INTERVAL_MS) instead of a per-project map.
  const observabilityCoveragePath = process.env.AGENT_MANAGER_OBSERVABILITY_COVERAGE_PATH
    || path.join(pipelineDir, 'observability-coverage.json');
  // Where a "genuine issue" verdict now actually lands as a real, fixable candidate --
  // same format/consumer machinery as ARCH_REVIEW_CANDIDATES.md (nextCandidateFulfillmentTask
  // is fully generic), reused rather than reinvented. This closes the gap the prompt used
  // to promise ("a genuine issue becomes a separate follow-up task later") but never
  // actually built.
  const observabilityFixCandidatesPath = process.env.AGENT_MANAGER_OBSERVABILITY_FIX_CANDIDATES_PATH
    || path.join(applyRepoRoot, 'Docs', 'OBSERVABILITY_FIX_CANDIDATES.md');
  // performance_review (Brain Dump #94, 2026-08-18) -- REDIRECTED 2026-08-20, same
  // reasoning/shape as observability_review's own redirect just above ("Do the same for
  // performance_review"): 355 done tasks, 297 (84%) false positive, 56 (16%) genuine,
  // scanning deep_dive's cloned EXTERNAL repos with no follow-up mechanism, zero fixes
  // ever shipped. Now scans repoRoot directly; tracks a single lastScannedAt instead of
  // a per-project map.
  const performanceCoveragePath = process.env.AGENT_MANAGER_PERFORMANCE_COVERAGE_PATH
    || path.join(pipelineDir, 'performance-coverage.json');
  // Where a "genuine issue" verdict lands as a real, fixable candidate -- same mechanism
  // as observabilityFixCandidatesPath just above.
  const performanceFixCandidatesPath = process.env.AGENT_MANAGER_PERFORMANCE_FIX_CANDIDATES_PATH
    || path.join(applyRepoRoot, 'Docs', 'PERFORMANCE_FIX_CANDIDATES.md');
  const importCoveragePath = process.env.AGENT_MANAGER_IMPORT_COVERAGE_PATH
    || path.join(pipelineDir, 'import-coverage.json');
  // pipeline_self_audit (2026-08-19: "how can we turn this into a self improving
  // process?") -- tracks which failure signatures (see pipeline-self-audit.js) have
  // already had an audit task filed, so the same blocked-task cluster doesn't generate a
  // new audit task every tick once it's been reported once.
  const selfAuditCoveragePath = process.env.AGENT_MANAGER_SELF_AUDIT_COVERAGE_PATH
    || path.join(pipelineDir, 'self-audit-coverage.json');
  // staleness_audit (2026-08-22, see staleness-audit.js's own header) -- tracks which
  // individual blocked/needs-clarification task IDs have already had a staleness-audit
  // task filed for them, keyed by task id (not a failure signature like selfAuditCoveragePath
  // above, since staleness is a per-task property). Unlike self-audit's own coverage, a
  // covered entry is re-eligible after a cooldown (see staleness-audit.js's cooldownMs())
  // rather than suppressed forever.
  const stalenessAuditCoveragePath = process.env.AGENT_MANAGER_STALENESS_AUDIT_COVERAGE_PATH
    || path.join(pipelineDir, 'staleness-audit-coverage.json');
  // second_brain_opportunities (2026-09-02, Second Brain note "second-brain-recurring-
  // sweep.md": "we need a set of recurring tasks that sort through second brain, turning
  // knowledge into opportunities") -- per-note cursor tracking which Research/Ideas notes
  // have already been scored and when, so the sweep doesn't re-score the same note every
  // tick. Keyed by relPath from the vault root, mirroring stalenessAuditCoveragePath's own
  // per-item (not per-signature) shape and cooldown-based re-eligibility.
  const secondBrainOpportunitiesCoveragePath = process.env.AGENT_MANAGER_SECOND_BRAIN_OPPORTUNITIES_COVERAGE_PATH
    || path.join(pipelineDir, 'second-brain-opportunities-coverage.json');
  // pipeline_forensics (2026-09-01, Grimmethy: "break [the forensic study we've done by
  // hand 3 times] into a formal task agent-manager can reproduce") -- see
  // pipeline-forensics.js / forensic-bundle.js. Deep sibling of pipeline_self_audit:
  // clusters needs-clarification tasks / flags a low-shipped-value source / an on-demand
  // request, assembles an evidence bundle (incl. a contrast set of tasks that SUCCEEDED),
  // and drafts a ranked root-cause report. Coverage keys are a mix of failure signatures
  // (reported once, forever) and `value::<source>` entries (re-eligible after a cooldown,
  // via an eligibleAgainAt field on the entry) -- see pipeline-forensics.js.
  const forensicsCoveragePath = process.env.AGENT_MANAGER_FORENSICS_COVERAGE_PATH
    || path.join(pipelineDir, 'forensics-coverage.json');
  // Where pipeline_forensics' confirmed root-cause reports file their recommended fix as a
  // `### AC-NNN` candidate block, consumed by the pipeline_forensics_fix source -- same
  // shape as observabilityFixCandidatesPath / archReviewCandidatesPath, but the Files:
  // line points at this pipeline's OWN src/.
  const pipelineFixCandidatesPath = process.env.AGENT_MANAGER_PIPELINE_FIX_CANDIDATES_PATH
    || path.join(applyRepoRoot, 'Docs', 'PIPELINE_FIX_CANDIDATES.md');
  // pipeline_debrief (2026-09-06, "The Debrief" concept, Grimmethy: "a whole phase where we
  // go through actually completed work to analyze for patterns... What / So What / Now
  // What") -- see debrief-bundle.js. The cursor advanced past is a timestamp
  // (lastDebriefedAt), not a signature/source key like the coverage files above: a debrief
  // window is a bounded slice of queue/done/'s own timeline, so "already covered" means
  // "already inside a prior window," tracked the same single-cursor way as
  // changeReviewCursorPath's commit walk.
  const debriefCoveragePath = process.env.AGENT_MANAGER_DEBRIEF_COVERAGE_PATH
    || path.join(pipelineDir, 'debrief-coverage.json');
  // doc_drift_fix (2026-09-06, "Project Documentation" concept -- drift-scan.js already
  // detected README.md's task-source table silently missing 6 real registered sources,
  // correctly, every tick, but nothing ever turned that detection into a fix; a human had
  // to notice queue/drift-flags.json or the watchdog log line themselves). Keyed by the
  // exact flagged gap-state (label + sorted missing/stale names, see drift-fix.js's own
  // signatureFor), not a timestamp -- a signature is unique to a real drift state and can
  // never recur once actually fixed (the next scan would show a different, smaller gap).
  const driftFixCoveragePath = process.env.AGENT_MANAGER_DRIFT_FIX_COVERAGE_PATH
    || path.join(pipelineDir, 'drift-fix-coverage.json');
  // change_review (agent-manager-hygiene, 2026-09-04) -- diff-scoped correctness review of
  // each unit merged to the main branch. Confirmed regressions land here as `### AC-NNN`
  // candidates (same format as PIPELINE_FIX_CANDIDATES.md) and change_review_fix turns them
  // into real diffs. repoRoot/Docs so the candidate doc travels with the reviewed repo's
  // own history, like archReviewCandidatesPath.
  const changeReviewCandidatesPath = process.env.AGENT_MANAGER_CHANGE_REVIEW_CANDIDATES_PATH
    || path.join(applyRepoRoot, 'Docs', 'CHANGE_REVIEW_CANDIDATES.md');
  // The SHA cursor for change_review's commit walk -- { lastReviewedSha, updatedAt }. Only
  // ever advanced over commits whose review task is already queued/done (taskIdExistsInQueue),
  // so it is a pure optimization, not the idempotency key (the sha is in the task id). Lives
  // in pipelineDir with the other cross-run state files; must be gitignored when
  // pipelineDir === repoRoot, same as forensics-coverage.json.
  const changeReviewCursorPath = process.env.AGENT_MANAGER_CHANGE_REVIEW_CURSOR_PATH
    || path.join(pipelineDir, 'change-review-cursor.json');
  // job-type-counters.js (Job List tab, 2026-08-23: "we should add a field that tracks how
  // many times each job type has been performed") -- a long-term debugging counter, per
  // source name, that survives independently of any individual task record's lifecycle
  // (deletion/archiving never touches it). Lives in pipelineDir alongside the other
  // cross-run state files above, not inside queue/ which gets pruned.
  const jobTypeCountersPath = process.env.AGENT_MANAGER_JOB_TYPE_COUNTERS_PATH
    || path.join(pipelineDir, 'job-type-counters.json');
  // product_spec (Grimmethy, 2026-08-20: "it should build its own plugins... is agent-
  // manager ready to start automatically building a CRM plugin?") -- the living spec doc a
  // greenfield target project's feature work is grounded against, same "one doc, versioned
  // with the code, read as real content before every draft" shape ARCH_REVIEW_CANDIDATES.md
  // already proves for candidates. Lives in repoRoot (not pipelineDir) so it travels with
  // the target project's own git history, same reasoning as troubleLogPath/
  // archReviewCandidatesPath above.
  const productSpecPath = process.env.AGENT_MANAGER_PRODUCT_SPEC_PATH
    || path.join(applyRepoRoot, 'Docs', 'PRODUCT_SPEC.md');
  // backlog_decomposition (2026-08-20, the other half of "is agent-manager ready to build
  // a whole plugin": product_spec answers "what does this product need," this answers
  // "what order do we build it in") -- same AC-NNN candidate-doc format
  // ARCH_REVIEW_CANDIDATES.md already uses, so nextCandidateFulfillmentTask (fully
  // generic, task-sources.js) can consume it for free with zero new consumption code.
  const backlogCandidatesPath = process.env.AGENT_MANAGER_BACKLOG_CANDIDATES_PATH
    || path.join(applyRepoRoot, 'Docs', 'BACKLOG_CANDIDATES.md');
  // product_spec BROWNFIELD outline doc (2026-08-30): a brownfield spec request is
  // decomposed into ordered `### AC-NNN` section candidates here (product_spec_outline),
  // then drafted one section at a time on the LOCAL model (product_spec_section, a
  // candidate-fulfillment consumer of this exact doc). Same AC-NNN format and repoRoot/Docs
  // home as backlogCandidatesPath, for the same "reuse the generic writer/consumer" reason.
  const productSpecOutlineCandidatesPath = process.env.AGENT_MANAGER_PRODUCT_SPEC_OUTLINE_CANDIDATES_PATH
    || path.join(applyRepoRoot, 'Docs', 'PRODUCT_SPEC_OUTLINE.md');

  // brain_dump_sort's queue -- same file the dashboard's Brain Dump tab reads/writes
  // (python/dashboard/app.py's brain_dump_path()). Env var name kept byte-identical across
  // both languages on purpose; there is no other link between them.
  const brainDumpPath = process.env.AGENT_MANAGER_BRAIN_DUMP_PATH
    || path.join(pipelineDir, 'brain-dump.json');
  const deepDiveClonesDir = process.env.AGENT_MANAGER_DEEP_DIVE_CLONES_DIR
    || path.join(path.dirname(projectSearchIndexPath), 'clones');
  const deepDiveAnalysisDir = process.env.AGENT_MANAGER_DEEP_DIVE_ANALYSIS_DIR
    || path.join(path.dirname(projectSearchIndexPath), 'analysis');
  // The domain this package's own code-repo-facing built-in sources (trouble_log,
  // arch_review, arch_discovery) stamp onto the tasks they generate -- must match a real
  // key in the consumer's domainsPath file. 'adhoc' and 'secondbrain' are NOT covered by
  // this: those two are a fixed contract (see resolveSourceName in task-source-registry.js),
  // not configurable, since their whole identity IS their domain.
  const defaultDomain = process.env.AGENT_MANAGER_DEFAULT_DOMAIN || 'default';

  // Side-effect require: the consumer's own file(s) that call registerTaskSource/
  // updateTaskSource for every task source they want (both fully local ones and ones built
  // from this package's exported prompt-builder/apply helpers). Every CLI entry point in
  // this package that needs a populated registry (get-grounding-source.js, apply-task.js,
  // task-sources.js's getNextTask) requires it via this single hook instead of each
  // hardcoding a sibling file name -- the old single-consumer-only pattern this replaces.
  //
  // Comma-separated: a deployment can point at more than one independently-versioned
  // plugin (e.g. `.../agent-manager-hygiene/register.js,.../my-other-plugin/register.js`).
  // ensureRegistered() requires each in listed order; a single path is the common case.
  const registerPath = process.env.AGENT_MANAGER_REGISTER_PATH;

  // Optional allowlist restricting getNextTask() (task-sources.js) to specific source
  // names -- e.g. the dashboard's "Project Search" run mode sets this to just
  // ["project_search"] so that source (priority 85, the lowest of the 10 built-ins) is
  // guaranteed to actually get picked, rather than starving behind arch_discovery/
  // arch_review/etc whenever they have pending work. Empty/unset means no restriction,
  // matching every existing consumer's behavior unchanged.
  const rawSourceAllowlist = process.env.AGENT_MANAGER_TASK_SOURCES || '';
  const taskSourceAllowlist = rawSourceAllowlist.split(',').map((s) => s.trim()).filter(Boolean);

  // Optional per-source priority overrides -- lets the dashboard's Job List tab make a
  // source's claim-order priority live-editable without a code change. Format:
  // "name:number,name:number", e.g. "deep_dive:60,project_search:65". A source not listed
  // here keeps whatever default its own registerTaskSource(name, {priority}) call passes.
  // Read fresh by every `node task-sources.js` invocation (a new process each worker
  // tick), so an edit here takes effect on the very next tick -- no pipeline restart.
  const rawPriorities = process.env.AGENT_MANAGER_TASK_PRIORITIES || '';
  const taskPriorityOverrides = {};
  rawPriorities.split(',').forEach((pair) => {
    const [name, num] = pair.split(':').map((s) => s.trim());
    if (name && num && !Number.isNaN(Number(num))) taskPriorityOverrides[name] = Number(num);
  });

  // Three-tier approval mode (harnss's per-tool approval_mode pattern, adapted
  // 2026-07-26): 'auto' (apply-runner.ps1 applies automatically once the local model approves),
  // 'approve' (waits in queue/approved/ for a human to manually apply via the dashboard's
  // per-task Apply button), 'prompt' (same as 'approve' -- still requires an explicit
  // human click, never auto-applies on a timeout -- but the dashboard actively badges it
  // rather than leaving it as a plain count, so it doesn't just sit unnoticed). Same
  // sparse-override format/semantics as AGENT_MANAGER_TASK_PRIORITIES. A source with no
  // override falls back to defaultApprovalMode below, derived from the existing
  // AGENT_MANAGER_INCLUDE_APPLY global toggle -- so nothing changes for an existing setup
  // until a source is explicitly configured here.
  const rawApprovalModes = process.env.AGENT_MANAGER_APPROVAL_MODES || '';
  const approvalModeOverrides = {};
  const VALID_APPROVAL_MODES = ['auto', 'prompt', 'approve'];
  rawApprovalModes.split(',').forEach((pair) => {
    const [name, mode] = pair.split(':').map((s) => (s || '').trim());
    if (name && VALID_APPROVAL_MODES.includes(mode)) approvalModeOverrides[name] = mode;
  });
  const defaultApprovalMode = process.env.AGENT_MANAGER_INCLUDE_APPLY === 'true' ? 'auto' : 'approve';

  // Per-source worker-type (reasoning tier) overrides -- lets the dashboard's Job List tab
  // make "which worker (local-model/low-reasoning vs the Claude-backed reasoning worker) claims
  // this source's tasks" live-editable without a code change. Same sparse-override format
  // as AGENT_MANAGER_TASK_PRIORITIES/AGENT_MANAGER_APPROVAL_MODES ("name:tier,name:tier").
  // Consulted by model-provider.js's reasoningTierFor() BEFORE a source's own static
  // registerTaskSource({reasoningTier}) default, but AFTER any per-instance task.reasoningTier
  // (e.g. the automatic high-reasoning retry) -- an explicit human override should win over
  // a source's baked-in default, but never override a one-off automatic escalation for a
  // task that already failed once. Note adhoc/research_task's actual draft call is hardcoded
  // to Claude regardless (see model-provider.js) -- overriding those two to 'low' here
  // only changes which worker's claim filter picks the task up, not what drafts it.
  const rawTaskTiers = process.env.AGENT_MANAGER_TASK_TIERS || '';
  const taskTierOverrides = {};
  const VALID_TASK_TIERS = ['low', 'high'];
  rawTaskTiers.split(',').forEach((pair) => {
    const [name, tier] = pair.split(':').map((s) => (s || '').trim());
    if (name && VALID_TASK_TIERS.includes(tier)) taskTierOverrides[name] = tier;
  });

  return {
    privateTopics: require('./private-topics.js').loadPrivateTopics(process.env.AGENT_MANAGER_PRIVATE_TOPICS),
    repoRoot, applyRepoRoot, pipelineDir, secondBrainDir, grepAllowedDirs, unusedScanDirs, unusedSearchDirs, registerPath,
    troubleLogPath, archReviewCandidatesPath, archImportCandidatesPath, communityCoveragePath, communityDirtySignalsPath, graphPath, domainsPath,
    projectSearchIndexPath,
    deepDiveCoveragePath, deepDiveClonesDir, deepDiveAnalysisDir, importCoveragePath, observabilityCoveragePath,
    observabilityFixCandidatesPath, performanceFixCandidatesPath,
    selfAuditCoveragePath,
    stalenessAuditCoveragePath,
    secondBrainOpportunitiesCoveragePath,
    forensicsCoveragePath,
    pipelineFixCandidatesPath,
    debriefCoveragePath,
    driftFixCoveragePath,
    changeReviewCandidatesPath, changeReviewCursorPath,
    jobTypeCountersPath,
    performanceCoveragePath,
    productSpecPath,
    backlogCandidatesPath,
    productSpecOutlineCandidatesPath,
    brainDumpPath,
    defaultDomain, taskSourceAllowlist, taskPriorityOverrides,
    approvalModeOverrides, defaultApprovalMode,
    taskTierOverrides,
    reviewMockSeamCheck: process.env.AGENT_MANAGER_REVIEW_MOCK_SEAM_CHECK || 'advisory',
  };
}

let registered = false;
function ensureRegistered() {
  if (registered) return;
  registered = true;

  // Preferred source of truth: the plugin manifest (plugins.json beside agent-manager.env),
  // which the dashboard's Plugins tab writes. Only enabled entries load. If there is no
  // manifest at all, fall back to splitting AGENT_MANAGER_REGISTER_PATH exactly as before
  // (an existing but empty manifest means "no plugins" and is honoured, no fallback).
  const { readPluginsManifest, enabledRegisterPaths } = require('./plugins-manifest.js');
  const manifest = readPluginsManifest();
  let paths;
  if (manifest !== null) {
    paths = enabledRegisterPaths(manifest);
  } else {
    const { registerPath } = getConfig();
    paths = registerPath ? registerPath.split(',').map((s) => s.trim()).filter(Boolean) : [];
  }
  // Realpath bookkeeping: two distinct configured entries that resolve to one file would
  // register the same plugin twice. Duplicates are collected and reported after the loop.
  const realpathOwners = new Map();
  const duplicates = [];
  for (const p of paths) {
    try {
      require(p);
    } catch (e) {
      // A plugin that throws on load (e.g. references a missing sibling) must not
      // crash every core process that loads the manifest (review-task.js, apply-task.sh,
      // workers). Log the failure and skip this plugin; the dashboard's Plugins tab
      // will surface it as a broken registration so a human can fix or disable it.
      // This is the guard the evidence (2026-11-13) shows is missing -- without it,
      // a single bad plugin crashes every apply and every worker, exactly as happened
      // when hygiene's register.js wired two unfinished sources.
      console.error(`[config] failed to load plugin ${p}: ${e.message}`);
      continue;
    }
    try {
      // require.resolve already follows symlinks, so compare the configured paths: two
      // different configured entries whose realpath matches are the same plugin twice.
      const abs = require('node:path').resolve(p);
      const real = require('node:fs').realpathSync(require.resolve(p));
      if (realpathOwners.has(real)) {
        const first = realpathOwners.get(real);
        if (first.configured !== abs) duplicates.push(`${first.configured} and ${abs} (both resolve to ${real})`);
      } else {
        realpathOwners.set(real, { configured: abs });
      }
    } catch (e) {
      console.error(`[config] could not resolve plugin ${p}: ${e.message}`);
    }
  }
  if (duplicates.length) {
    throw new Error(`[config] duplicate plugin registration: ${duplicates.join('; ')}`);
  }
}

function parseEnumEnv(name, allowed, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const normalized = String(raw).trim().toLowerCase();
  if (allowed.includes(normalized)) return normalized;
  console.warn(`${name}="${raw}" is not one of [${allowed.join(', ')}]; defaulting to ${fallback}`);
  return fallback;
}

function getSecondBrainDir() { return process.env.SECOND_BRAIN_DIR || null; }
function requireSecondBrainDir() {
  const d = getSecondBrainDir();
  if (!d) throw new Error('SECOND_BRAIN_DIR is not set. Export SECOND_BRAIN_DIR=<path> before running this command.');
  return d;
}

// JournalForge keep-and-resurface handoff URL (journal loop). Env JOURNALFORGE_URL: unset ->
// the loopback default; '' or 'off' -> null (handoff disabled). Read at call time so tests can set it per run.
function getJournalForgeUrl() {
  const raw = process.env.JOURNALFORGE_URL;
  if (raw === undefined) return 'http://127.0.0.1:7448';
  const v = String(raw).trim();
  if (v === '' || v.toLowerCase() === 'off') return null;
  return v;
}

module.exports = { getConfig, ensureRegistered, resolveGraphPath, resolveCommunityCoveragePath, parseEnumEnv, getSecondBrainDir, requireSecondBrainDir, getJournalForgeUrl };
