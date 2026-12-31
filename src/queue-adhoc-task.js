#!/usr/bin/env node
// Queue ad-hoc tasks: lets a human or an orchestrating agent inject one-off work that
// preempts every deterministic source in task-sources.js (see nextAdhocTask() there).

const fs = require('fs');
const path = require('path');
const { getConfig } = require('./config.js');
const { writeAtomicSync } = require('./atomic-write.js');
const { findDiffs } = require('./lib/exact-patch.js');
const { requestLines, requestLineProblem } = require('./plan-principles.js');

function slugify(str) {
  return str.toLowerCase().replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '').replace(/[^a-z0-9]+/g, '-');
}

// Cap on the slug embedded in an adhoc task id (2026-11-14): an uncapped 230-character title made the
// id, and so the queue file name <id>.json and branch agent/<id>, exceed the filesystem's 255-byte limit (ENAMETOOLONG).
const MAX_SLUG = 100;

// Shortens a slug to at most MAX_SLUG characters, cutting at the last '-' boundary when there is one.
// A slug of MAX_SLUG characters or fewer is returned unchanged, so existing ids are byte-for-byte identical.
function capSlug(slug) {
  if (slug.length <= MAX_SLUG) return slug;
  const head = slug.slice(0, MAX_SLUG + 1); // +1 lets a dash at index MAX_SLUG count as a boundary
  const cut = head.lastIndexOf('-');
  const out = cut > 0 ? head.slice(0, cut) : slug.slice(0, MAX_SLUG);
  return out.replace(/-+$/, '');
}

// Port of app.py's default_task_domain() (2026-09-06): picking the first key in
// task-domains.json with no regard for whether it's a sane generic default is what once
// queued two real tasks with domain='adhoc' into a project whose task-domains.json
// didn't even list 'adhoc', permanently blocking them with "Unknown task domain: adhoc".
// Tries 'default' then 'adhoc' first, only falling back to the first key if a project
// defines neither.
function defaultTaskDomain(validDomains) {
  for (const candidate of ['default', 'adhoc']) {
    if (validDomains.includes(candidate)) return candidate;
  }
  return validDomains[0];
}

// Extracted (2026-09-06) so callers other than this CLI -- e.g. Chat's
// queue_reviewed_task tool in local-tool-client.js, handing off a risky git action
// instead of executing it directly -- can queue a real adhoc task without shelling out
// to this script. Throws on an invalid domain rather than the CLI's own
// print-and-exit(1), since a library call has no business calling process.exit.
// stacked (2026-11-04, Needs-Work repair loop piece 2): the target of a REPAIR task -- an existing agent/* branch the task's commit rides on.
// apply's prepareApplyBranch (apply-branch-prep-route.js) reads exactly these three keys: a stacked record with seq > 1 goes through
// prepareStackedBranch(branch) and adds a commit ON the branch; seq 1 would delete and recreate the branch off main, the opposite of a repair,
// so it is refused here. A repair never targets main or a non-agent branch.
function normalizeStacked(stacked) {
  if (!stacked || typeof stacked !== 'object' || Array.isArray(stacked)) {
    throw new Error('queueAdhocTask: stacked must be an object {branch, seq, total}');
  }
  const extra = Object.keys(stacked).filter((k) => !['branch', 'seq', 'total'].includes(k));
  if (extra.length) throw new Error(`queueAdhocTask: stacked has unknown key(s): ${extra.join(', ')}`);
  const { branch, seq, total } = stacked;
  if (typeof branch !== 'string' || !branch.startsWith('agent/') || branch === 'agent/' || /\s/.test(branch) || branch.includes('..')) {
    throw new Error(`queueAdhocTask: stacked.branch must be an existing agent/* branch name without whitespace or '..' (got ${JSON.stringify(branch)})`);
  }
  if (!Number.isInteger(seq) || seq < 2) {
    throw new Error(`queueAdhocTask: stacked.seq must be an integer >= 2 (seq 1 would recreate the branch off main) (got ${JSON.stringify(seq)})`);
  }
  if (!Number.isInteger(total) || total < seq) {
    throw new Error(`queueAdhocTask: stacked.total must be an integer >= stacked.seq (got ${JSON.stringify(total)})`);
  }
  return { branch, seq, total };
}

// replaces (HUB1087): the ids of existing tasks this filing supersedes. Accepts an array or a comma-separated string; returns the trimmed, de-duplicated
// list in first-seen order. Any other type, or an id that could escape the queue folder, is refused before anything is written.
function normalizeReplaces(replaces) {
  if (replaces === undefined || replaces === null) return [];
  let parts;
  if (Array.isArray(replaces)) parts = replaces;
  else if (typeof replaces === 'string') parts = replaces.split(',');
  else throw new Error('queueAdhocTask: replaces must be an array or comma-separated string');
  const out = [];
  for (const part of parts) {
    if (typeof part !== 'string') throw new Error('queueAdhocTask: replaces must be an array or comma-separated string');
    const id = part.trim();
    if (!id) continue;
    if (id.includes('/') || id.includes('\\') || id.includes('..')) throw new Error(`queueAdhocTask: replaces id is not a plain task id (got ${JSON.stringify(id)})`);
    if (!out.includes(id)) out.push(id);
  }
  return out;
}

// Friction fields (Feature Forge work-queue-data-and-page FF-1): a friction fix says so on its record at filing, with the tasks it blocks and how badly.
// The overseer's ordering reads `blocks`, the Work queue page reads all three. No priority number is written here: rank comes from the overseer's order file.
const SEVERITIES = ['red', 'orange', 'yellow'];
function normalizeFriction({ kind, blocks, severity }) {
  const given = (value) => value !== undefined && value !== null;
  if (!given(kind)) {
    if (given(blocks) || given(severity)) throw new Error("queueAdhocTask: blocks and severity need kind 'friction'");
    return {};
  }
  if (kind !== 'friction') throw new Error(`queueAdhocTask: kind must be 'friction' (got ${JSON.stringify(kind)})`);
  if (given(severity) && !SEVERITIES.includes(severity)) throw new Error(`queueAdhocTask: severity must be one of ${SEVERITIES.join(', ')} (got ${JSON.stringify(severity)})`);
  let ids = [];
  if (given(blocks)) {
    ids = typeof blocks === 'string' ? blocks.split(',') : blocks;
    if (!Array.isArray(ids) || !ids.every((id) => typeof id === 'string')) throw new Error('queueAdhocTask: blocks must be an array or comma-separated string');
    ids = [...new Set(ids.map((id) => id.trim()).filter(Boolean))];
    if (!ids.length) throw new Error('queueAdhocTask: blocks names no task id');
    const unsafe = ids.find((id) => id.includes('/') || id.includes('\\') || id.includes('..') || /\s/.test(id));
    if (unsafe) throw new Error(`queueAdhocTask: blocks id is not a plain task id (got ${JSON.stringify(unsafe)})`);
  }
  return { kind, ...(ids.length ? { blocks: ids } : {}), ...(given(severity) ? { severity } : {}) };
}

// Folders that may hold a replaced task's <id>.json: each queue state under the pipeline dir and under queue/, plus every done/_archived* folder.
// Folders that do not exist are skipped, so a missing archive folder never refuses a valid target.
function replacesSearchDirs(pipelineDir) {
  // adhoc, drafting/<lane> and awaiting-confirm too: the task most often replaced is one still waiting or being drafted.
  const states = ['adhoc', 'pending', 'review', 'approved', 'blocked', 'done', 'coordinating', 'needs-clarification', 'awaiting-confirm'];
  const dirs = [];
  for (const root of [pipelineDir, path.join(pipelineDir, 'queue')]) {
    for (const state of states) dirs.push(path.join(root, state));
    const drafting = path.join(root, 'drafting');
    if (fs.existsSync(drafting)) for (const lane of fs.readdirSync(drafting, { withFileTypes: true })) if (lane.isDirectory()) dirs.push(path.join(drafting, lane.name));
    const doneDir = path.join(root, 'done');
    if (fs.existsSync(doneDir)) {
      for (const entry of fs.readdirSync(doneDir, { withFileTypes: true })) {
        // done/_archived/<YYYY-MM>/, done/_archived_no_action/ and done/_superseded/: the archive folder itself AND its dated subfolders (the real layout puts
        // an archived task at done/_archived/2026-11/<id>.json, so looking only at the folder would call a real archived task missing).
        if (!entry.isDirectory() || !(entry.name.startsWith('_archived') || entry.name === '_superseded')) continue;
        const archive = path.join(doneDir, entry.name);
        dirs.push(archive);
        for (const sub of fs.readdirSync(archive, { withFileTypes: true })) if (sub.isDirectory()) dirs.push(path.join(archive, sub.name));
      }
    }
  }
  return dirs.filter((dir) => fs.existsSync(dir));
}

// Every id must exist as <id>.json in at least one searched folder. Checks all ids (no early exit) and throws ONE error naming every missing id.
function resolveReplaces(ids, { pipelineDir }) {
  if (!ids.length) return;
  const dirs = replacesSearchDirs(pipelineDir);
  const missing = ids.filter((id) => !dirs.some((dir) => fs.existsSync(path.join(dir, `${id}.json`))));
  if (missing.length) {
    throw new Error(`queueAdhocTask: replaces target(s) not found: ${missing.join(', ')} (searched ${dirs.length} folder(s) under ${pipelineDir})`);
  }
}

// A request with a patch is never planned, so a bad P- line of its own would only be seen at review, after a build: refused here instead.
function refuseBadPatchLines(promptContext, repoRoot) {
  if (!findDiffs(promptContext.rawText) || !requestLines(promptContext.rawText).length) return;
  const problem = requestLineProblem(promptContext.rawText, { repoRoot: repoRoot || getConfig().repoRoot });
  if (problem) throw new Error(`queueAdhocTask: not filed, ${problem.reason}. ${problem.detail}`);
}

function queueAdhocTask({ title, promptContext, domain, dependsOn, premiumPriority, premiumSetBy, project, generatedForRepoRoot, stacked, raisedFrom, featureSlug, replaces, kind, blocks, severity }, { pipelineDir, domainsPath }) {
  if (!title) throw new Error('queueAdhocTask: title is required');
  if (!promptContext) throw new Error('queueAdhocTask: promptContext is required');
  refuseBadPatchLines(promptContext, generatedForRepoRoot);
  const cleanStacked = stacked === undefined || stacked === null ? undefined : normalizeStacked(stacked);
  const cleanRaisedFrom = raisedFrom === undefined || raisedFrom === null ? undefined : raisedFrom;
  if (cleanRaisedFrom !== undefined && (typeof cleanRaisedFrom !== 'string' || !cleanRaisedFrom.trim())) {
    throw new Error('queueAdhocTask: raisedFrom must be a non-empty string');
  }

  const cleanFeatureSlug = featureSlug === undefined || featureSlug === null ? undefined : featureSlug;
  if (cleanFeatureSlug !== undefined && (typeof cleanFeatureSlug !== 'string' || !cleanFeatureSlug.trim())) {
    throw new Error('queueAdhocTask: featureSlug must be a non-empty string');
  }

  const validDomains = Object.keys(JSON.parse(fs.readFileSync(domainsPath, 'utf8')));
  // A repair (stacked) task defaults to domain 'adhoc' when the caller names none and the project lists 'adhoc'
  // (otherwise it would be refused as an unknown domain); ordinary tasks keep defaultTaskDomain() unchanged.
  const stackedDefaultDomain = cleanStacked && validDomains.includes('adhoc') ? 'adhoc' : undefined;
  const resolvedDomain = domain || stackedDefaultDomain || defaultTaskDomain(validDomains);
  if (!validDomains.includes(resolvedDomain)) {
    throw new Error(`Invalid domain '${resolvedDomain}'. Valid domains: ${validDomains.join(', ')}`);
  }

  const friction = normalizeFriction({ kind, blocks, severity });

  // Validate replaces before anything is created: a refused filing must leave no adhoc directory or file behind.
  const cleanReplaces = normalizeReplaces(replaces);
  resolveReplaces(cleanReplaces, { pipelineDir });

  const id = `adhoc-${capSlug(slugify(title))}-${Date.now()}`;
  const adhocDir = path.join(pipelineDir, 'queue', 'adhoc');
  fs.mkdirSync(adhocDir, { recursive: true });

  const cleanDependsOn = Array.isArray(dependsOn) ? dependsOn.filter(Boolean) : undefined;
  const record = {
    id, domain: resolvedDomain, source: 'manual', title, promptContext,
    // humanQueued (2026-09-07, Grimmethy: "tasks that come from bot findings get sorted
    // into a lower priority than human entered adhoc tasks") -- this CLI (and its
    // library form, queueAdhocTask() as called by e.g. Chat's queue_reviewed_task tool)
    // is one of exactly two genuinely human-directed adhoc entry points (the other is
    // app.py's api_brain_dump_prioritize, "Process this now"); see
    // next-claimable-task.js's effectivePriority() for why this can't be derived from
    // `source` alone (task-sources.js's own loader force-overrides source:'manual' on
    // every queue/adhoc/ file it reads, human- or bot-written).
    humanQueued: true,
    // premiumPriority (2026-09-16, Grimmethy: "any tasks that chat is working on
    // directly should be labelled premium priority") -- opt-in, not a blanket default
    // for every queueAdhocTask() caller (the plain CLI has no reason to assume this):
    // Chat's own queue_reviewed_task tool passes it explicitly. Same field
    // /api/task-anywhere/<id>/premium-priority sets by hand -- see that route's own
    // header for what it actually does (next-claimable-task.js's effectivePriority()
    // sorts it ahead of every other pending item, survives every retry/requeue cycle).
    // This was previously a manual step an operator had to remember to do after every
    // Chat-queued task; automating it here closes that gap.
    ...(premiumPriority ? { premiumPriority: true } : {}),
    // Provenance of the premium flag (premiumSetBy: operator-ui | operator-bulk | chat-queue | cli | source; premiumSetAt: ISO),
    // shown in the task modal next to the Premium Priority button. Chat's queue_reviewed_task passes 'chat-queue'; any other
    // caller that asks for premium without a label is recorded as 'cli'. Display only: claim order reads premiumPriority alone.
    ...(premiumPriority ? { premiumSetBy: premiumSetBy || 'cli', premiumSetAt: new Date().toISOString() } : {}),
    ...(cleanDependsOn && cleanDependsOn.length ? { dependsOn: cleanDependsOn } : {}),
    // The registered project this task was filed for (Chat's queue_reviewed_task passes it); informational.
    ...(project ? { project } : {}),
    // generatedForRepoRoot (2026-10-23, owner: "what could we upgrade permanently") --
    // stamped by the --scratch hand-carry path so the task's later blocked/needs-clarification
    // transitions know which repo to sync into without a post-hoc fix.
    ...(generatedForRepoRoot ? { generatedForRepoRoot } : {}),
    // The branch a repair task rides on (see normalizeStacked); absent for every ordinary task.
    ...(cleanStacked ? { stacked: cleanStacked } : {}),
    // raisedFrom: optional provenance label (e.g. 'brain-dump-<serial>'), top-level so brain-dump-existing-work.js's taskMatchesEntry() reads it; absent when not given.
    ...(cleanRaisedFrom !== undefined ? { raisedFrom: cleanRaisedFrom } : {}),
    // featureSlug: the Feature Forge feature this task belongs to (--feature-slug). Top-level, so the claim order can look its rank up in the shared
    // rank map (src/feature-rank.js) at claim time; the rank itself is never stored on the task.
    ...(cleanFeatureSlug !== undefined ? { featureSlug: cleanFeatureSlug.trim() } : {}),
    // replaces (HUB1087): the superseded task ids, written only when non-empty so filings without it stay byte-identical.
    ...(cleanReplaces.length ? { replaces: cleanReplaces } : {}),
    // kind, blocks, severity: only on a friction filing (normalizeFriction); every other filing stays byte-identical.
    ...friction,
  };
  const filePath = path.join(adhocDir, `${id}.json`);
  // Written through a temp file and a rename: the record appears whole or not at all.
  try {
    writeAtomicSync(filePath, JSON.stringify(record, null, 2) + '\n');
  } catch (e) {
    throw new Error(`queueAdhocTask: the task was not filed, writing ${filePath} failed: ${e.message}`);
  }
  enqueueOnFiling(record, pipelineDir);
  return { record, filePath };
}

// FF-11: a filed task that can be claimed now gets its dispatch entry at once (src/dispatch-enqueue.js). The project is looked up by THIS pipeline dir,
// so a test's temp dir or a scratch pipeline (unregistered) adds nothing. A task with an unmet dependsOn gets no entry now (enqueueTask reads its
// record); its last dependency's merge adds it (enqueueReleasedDependents, called from the dashboard's merge stamp). Never fails the filing.
function enqueueOnFiling(record, pipelineDir) {
  try {
    require('./dispatch-enqueue.js').enqueueTask(record.id, pipelineDir, { event: 'filing' });
  } catch (e) {
    console.error(`dispatch enqueue on filing failed (the task is filed; the overseer lists it on its next pass): ${e && e.message ? e.message : e}`);
  }
}

// Flags whose empty or missing value must be refused, not skipped: a skipped one would file an ordinary task.
const STRICT_FLAGS = ['--stacked-branch', '--stacked-seq', '--stacked-total', '--kind', '--blocks', '--severity', '--depends-on'];

// These two take a list. Given more than once they add up (2026-12-29: only the last was kept, so a task could be built before what it needs).
// An empty value among them stays empty, so a flag that refuses an empty value still does.
const LIST_FLAGS = ['--depends-on', '--blocks', '--replaces'];
function setArg(args, flag, value) {
  if (LIST_FLAGS.includes(flag) && flag in args) args[flag] = args[flag] === '' || value === '' ? '' : `${args[flag]},${value}`;
  else args[flag] = value;
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    // The --stacked-* and friction flags are recorded even with an empty or missing value, so normalizeStacked/normalizeFriction refuse them (exit 1).
    // The generic rule below skips a flag whose next argument is falsy, which would silently turn `--stacked-branch ""` into an ORDINARY task off main.
    if (STRICT_FLAGS.includes(argv[i])) {
      setArg(args, argv[i], i + 1 < argv.length ? argv[++i] : '');
      continue;
    }
    if (argv[i] === '--premium') {
      args['--premium'] = true;
      continue;
    }
    if ((argv[i] === '--title' || argv[i] === '--prompt-context-file' || argv[i] === '--domain' || argv[i] === '--depends-on' || argv[i] === '--scratch' || argv[i] === '--repo-root' || argv[i] === '--feature-slug' || argv[i] === '--replaces') && argv[i + 1]) {
      setArg(args, argv[i], argv[++i]);
    }
  }
  return args;
}

// CLI form of a stacked target: --stacked-branch <b> [--stacked-seq n] [--stacked-total n]; with only the branch, seq is 2 and total is seq.
// seq or total without a branch is an error (returns via throw, the callers print it and exit 1 like every other bad argument).
function stackedFromArgs(parsed) {
  const branch = parsed['--stacked-branch'];
  if (branch === undefined) {
    if (parsed['--stacked-seq'] !== undefined || parsed['--stacked-total'] !== undefined) {
      throw new Error('--stacked-seq and --stacked-total need --stacked-branch');
    }
    return undefined;
  }
  const seq = parsed['--stacked-seq'] === undefined ? 2 : Number(parsed['--stacked-seq']);
  const total = parsed['--stacked-total'] === undefined ? seq : Number(parsed['--stacked-total']);
  return { branch, seq, total };
}

const USAGE = `Usage: node queue-adhoc-task.js --title <text> --prompt-context-file <path> [--domain <name>] [--depends-on id1,id2] [--replaces id1,id2] [--scratch <dir>] [--repo-root <path>] [--stacked-branch <agent/branch> [--stacked-seq <n>] [--stacked-total <n>]] [--kind friction [--blocks id1,id2] [--severity red|orange|yellow]] [--premium]

Options:
  --feature-slug <slug>   the Feature Forge feature this task belongs to (stamped as featureSlug; the claim order ranks by it)
  --premium   mark the queued task premium priority; provenance recorded as premiumSetBy=cli
  --replaces id1,id2      the tasks this filing replaces; each must be a task record in this pipeline
  --kind friction         file a friction fix; --blocks names the tasks it blocks, --severity red (blocks work now), orange (blocks something
                          that is not urgent) or yellow (blocks nothing)`;

// The friction options as queueAdhocTask takes them; absent flags stay undefined.
const frictionFromArgs = (parsed) => ({ kind: parsed['--kind'], blocks: parsed['--blocks'], severity: parsed['--severity'] });

if (require.main === module) {
  const rawArgs = process.argv.slice(2);
  const parsed = parseArgs(rawArgs);

  if (rawArgs.includes('--help') || rawArgs.includes('-h')) {
    console.log(USAGE);
    process.exit(0);
  }

  if (!parsed['--title'] || !parsed['--prompt-context-file']) {
    console.error(USAGE);
    process.exit(1);
  }

  let promptContext;
  try {
    const raw = fs.readFileSync(parsed['--prompt-context-file'], 'utf8');
    promptContext = JSON.parse(raw);
  } catch {
    console.error(`Invalid prompt context file: ${parsed['--prompt-context-file']}`);
    process.exit(1);
  }

  let stackedTarget;
  try {
    stackedTarget = stackedFromArgs(parsed);
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }

  if (parsed['--scratch']) {
    // --scratch: hand-carry a task into a scratch directory instead of the live pipeline.
    // Required companion: --repo-root (so the stamped generatedForRepoRoot knows where the
    // project actually lives). Without it we'd write a task with no repo context, which is
    // exactly the bug this flag exists to prevent.
    if (!parsed['--repo-root']) {
      console.error('Usage: node queue-adhoc-task.js --scratch <dir> --repo-root <path> --title <text> --prompt-context-file <path>');
      process.exit(1);
    }

    const { domainsPath: liveDomainsPath } = getConfig();
    const scratchDir = path.resolve(parsed['--scratch']);
    // scratchPipelineDir is the base pipeline dir; queueAdhocTask() appends /queue/adhoc itself.
    const scratchPipelineDir = scratchDir;
    const scratchDomainsPath = path.join(scratchDir, 'task-domains.json');

    // Copy task-domains.json into the scratch dir only when absent -- a subsequent scratch
    // run with the file already present must not clobber a possibly-customized copy.
    if (!fs.existsSync(scratchDomainsPath)) {
      fs.copyFileSync(liveDomainsPath, scratchDomainsPath);
    }

    // Point the pipeline at the scratch dir for the duration of this call. This ensures
    // any nested code that resolves paths via getConfig() (e.g. task-sources.js loaders)
    // sees the scratch layout, not the live one. The live queue is never touched.
    const oldPipelineDir = process.env.AGENT_MANAGER_PIPELINE_DIR;
    const oldDomainsPath = process.env.AGENT_MANAGER_DOMAINS_PATH;
    process.env.AGENT_MANAGER_PIPELINE_DIR = scratchPipelineDir;
    process.env.AGENT_MANAGER_DOMAINS_PATH = scratchDomainsPath;

    try {
      const { pipelineDir, domainsPath } = getConfig();
      const { filePath } = queueAdhocTask(
        { ...frictionFromArgs(parsed), title: parsed['--title'], promptContext, domain: 'adhoc', generatedForRepoRoot: parsed['--repo-root'], stacked: stackedTarget, featureSlug: parsed['--feature-slug'], replaces: parsed['--replaces'], premiumPriority: parsed['--premium'] === true, premiumSetBy: 'cli', dependsOn: parsed['--depends-on']
            ? parsed['--depends-on'].split(',').map((s) => s.trim()).filter(Boolean)
            : undefined },
        { pipelineDir, domainsPath },
      );
      console.log(`queued adhoc task: ${filePath}`);
    } catch (e) {
      console.error(e.message);
      process.exit(1);
    } finally {
      if (oldPipelineDir === undefined) delete process.env.AGENT_MANAGER_PIPELINE_DIR;
      else process.env.AGENT_MANAGER_PIPELINE_DIR = oldPipelineDir;
      if (oldDomainsPath === undefined) delete process.env.AGENT_MANAGER_DOMAINS_PATH;
      else process.env.AGENT_MANAGER_DOMAINS_PATH = oldDomainsPath;
    }
  } else {
    // dependsOn (2026-08-22): other adhoc task ids this one must not be drafted before --
    // see task-sources.js's nextAdhocTask()/isDependencySatisfied() for the enforcement
    // (satisfied only once a dependency is actually MERGED, not just done, since a fresh
    // draft's git worktree starts from origin/<mainBranch> and won't see an unmerged fix).
    const { pipelineDir, domainsPath } = getConfig();
    const dependsOn = parsed['--depends-on']
      ? parsed['--depends-on'].split(',').map((s) => s.trim()).filter(Boolean)
      : undefined;
    if (parsed['--depends-on'] !== undefined && (!dependsOn || dependsOn.length === 0)) {
      console.error('queueAdhocTask: --depends-on names no task id');
      process.exit(1);
    }

    try {
      const { filePath } = queueAdhocTask(
        { ...frictionFromArgs(parsed), title: parsed['--title'], promptContext, domain: parsed['--domain'], dependsOn, stacked: stackedTarget, featureSlug: parsed['--feature-slug'], replaces: parsed['--replaces'], premiumPriority: parsed['--premium'] === true, premiumSetBy: 'cli' },
        { pipelineDir, domainsPath },
      );
      console.log(`queued adhoc task: ${filePath}`);
    } catch (e) {
      console.error(e.message);
      process.exit(1);
    }
  }
}

module.exports = { queueAdhocTask, slugify, defaultTaskDomain, normalizeStacked, stackedFromArgs, normalizeReplaces, resolveReplaces, normalizeFriction };
