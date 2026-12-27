'use strict';

// What the scratch cleaner may remove: the age, root, name and keep rules, in one place (src/shm-scratch-sweep.js applies them).
//
// /dev/shm      every entry older than one day that the current user owns (owner rule, 2026-12-01).
// /tmp and the test temp folder (<repos>/_work/tmp-tests)
//               only KNOWN TEST LEFTOVERS older than one day: a name that is a known temp prefix (or says "test") followed by the random
//               ending mkdtemp gives it. Everything else in those folders is left alone and counted.
// Everywhere: nothing in use, no git worktree any repo lists, nothing named for Claude or the system, no mount point, no symlink.

const path = require('path');

const DAY_MS = 24 * 60 * 60 * 1000;

// Names that must never be removed, in any root.
const KEEP_LIST = Object.freeze([
  'agent-manager-queue-cache',
  'agent-manager-fetch-stamps',
  // extension slot: append future keep-list names here
]);

// Claude and system folders, never removed whatever their age.
const NEVER_RE = /^(claude|\.claude|systemd|snap|tmux-|ssh-|dbus-|\.X|\.ICE|\.font|\.Test-unix)/;

// The random ending: 6 letters or digits (node mkdtemp, mktemp) or 8 of a-z, 0-9, _ (python tempfile). It must also look random (a capital
// or a digit, for python a digit), so that a name like "plugin-server" is not read as a prefix plus an ending.
const RANDOM_ENDINGS = [
  { length: 6, shape: /^(?=.*[A-Z0-9])[A-Za-z0-9]{6}$/ },
  { length: 8, shape: /^(?=.*[0-9])[a-z0-9_]{8}$/ },
];

// A prefix that says it is a test's: "...-test-", "test-...", "...selftest-...".
const SAYS_TEST_RE = /^[A-Za-z0-9._-]*?(^|[-_.])(self)?tests?([-_.])([A-Za-z0-9._-]*[-_.])?$/;

// The temp-folder prefixes of the tests and test helpers in the registered repos, as found on disk on 2026-12-14. A new test whose
// prefix neither says "test" nor is listed is left alone and shows up in the run's "unknown" count: add it here.
const TEST_PREFIXES = new Set(`
abds-stages- abr- ac212- accessible-roots- accessible-roots-reg- accessible-roots-repo- act-parked- adhoc-nc-guidance- adhoc-replaces- adhoc-stale-
adhoc-stale-other- adhoc-stale-repo- agentic-common-stacked-origin- agentic-common-worktree-origin- alias- already-exists- already-exists-repo-
anchor-moved- anchor-repo- anchor-stacked-origin- anchor-stacked-repo- answer-digest- answer-q- answer-q-id- answer-q-sorted- apply-adhoc-diff-chain-
apply-adhoc-diff-depth- apply-adhoc-diff-disposition- apply-adhoc-diff-pipeline- apply-adhoc-diff-scratch- apply-bd-dup-pair-
apply-bd-targetcheck-off- apply-bd-targetcheck-ok- apply-bd-targetcheck-ovr- apply-brain-dump-content- apply-brain-dump-existing-
apply-brain-dump-infra- apply-brain-dump-infra-exhaust- apply-brain-dump-recover- apply-brain-dump-selfref- apply-brain-dump-stale-
apply-brain-dump-stale-actioned- apply-brain-dump-stale-ctl- apply-brain-dump-stale-pr- apply-brain-dump-stale-raw- apply-brain-dump-terminal-
apply-brain-dump-wiki- apply-compute- apply-compute-single- apply-gen- apply-group-a-roundtrip- apply-hint- apply-hint-reg- apply-hint-scratch-
apply-pkg- apply-project-search- apply-retry-net- apply-task-gates-pipeline- arb-cli- arb-lanes- arbiter-stub-core- arch-fc- arch-grep-
arch-import-fetch-inproc- arch-reloc- attempt-record- auditor- auto-confirm-stacked-origin- auto-confirm-stacked-repo- backlog-carry- bcand-
bd-disposition-env- bd-existing-work- bd-resolution-env- bd-resolve- bd-sweep- bev- bhub- bidx- blocked-drain-zh- blocked-ids- borrowed-lanes-
branch-relay- brem- brl- bs-checks- burn-decide- burn-evidence- burn-exec- burn-limit- burn-paths- cand-hub- cap-debrief- cap-debrief-empty-
cap-debrief-read- cap-debrief-state- cap-debrief-suspect- cap-instances- carry-hold-nodir- carry-pins- cd-dep- cd-split- ceo-skill- cf-accounts-env-
cf-arch- cf-autofill- cf-bad- cf-common- cf-img- cf-jobs- cf-linked- cf-nonutf8- cf-order- cf-prof- cf-py- cf-rank- cf-regen- cf-send- cf-squad-
cf-trash- cfg-failure- chat-command-allowlist- chat-github-tools- chat-projects- chat-queue-project- chat-task-project- checker-mutants-
checker-trial- checkerorph- child-record- churn- claim-scope- clone-dirt- clone-dirt-pipe- cloud-dial- cloud-dial-worker- cloud-plan-limit-
cloud-plan-limit-worker- cloud-review- cmp-cache- concept-backfill- concept-backfill-bare- concepts-precreate- concern- conflict-carry-
conflict-carry-store- conflict-readmit- context-audit-broken- context-log-sweep- context-log-sweep-sb- coord-bad- coord-cli- coordinator-sweep-empty-
cp-limit- cpi-src- cpkg-repo- cpkg-wt- crash-units- critical-audit- critical-cli-a- critical-cli-b- critical-cli-shared- critical-instances-
critical-pipe- critical-proj-a- critical-proj-b- critical-shared- critical-state- cs-stream- ctx-files- ctx-switch- cw-impact- dam-led- dash-
dc-images- dd-ground-casing-home- dd-ground-home- dd-ground-plausible- dedupe-gate- dedupe-gate-cli- defect-readmit- dep-rule- deps- deps-none-
derived-gate- derived-sweep- dg-origin- dg-other- dg-pipe- dg-repo- diff-gate-a- diff-gate-b- dismiss- disp- dispatch-claim- dispatch-cleanup-
dispatch-enqueue- dispatch-hold- dispatch-hostpause- dispatch-writer- diverged-origin- done-archive- done-unmerged- done-unmerged-repo- dossier-
dossier-fr- dossier-fr2- dossier-fr3- dossier-fr4- dossier-q3- dossier-reg- dossier-retire- dossier-write- dqs-guard- dqs-ok- draft-file-guard-
draft-quota- drafting-model- drain- drain-reg- drain-reg-cli- dry-run-test2- dse-del- ead-cli- ead-cli2- edit-set-syntax- edit-tiers- endpoint-budget-
ensure-domains- entry-points-plugin- esc-lanes- ess-tools- evidence-pack- evidence-pack-marker- evidence-pack-norepo- exec- exec-net- exec-refile-
exec-refile-dedup- exec-refile-fail- exec-refile-inflight- expiry-premium- expiry-sweep- expiry-sweep-enoent- export-bundle- fact-checker-absent-
fact-checker-ambig- fact-checker-imprecise- fact-checker-revert-noac- fact-checker-revert-nogit- fact-checker-stacked-origin-
fact-checker-stacked-repo- fact-checker-via- failure-reader- failure-render-home- failure-sources- failure-sweep- failures-cache- failures-cli-
failures-marks- fake-shm- farm-trial- fdt- fdt-cache- feature-search- ff-search- ff4-lock- ff4-trig- ff6-dirty-episode- ff6-notify-cleared-
ff6-notify-dedup- files-hint-premise- find-recheck- findings- findings2- fixsig- fixsig-manifest- flr-bf- flr-core- flr-home- flr-pipes- flr-stuck-
flr-trig- forensic-bundle-winners- forge-mode- fpr- friction- friction-filing- frt- ft- ft-refuse- ft2- fthr- fthr-rec- gate-helpers- gate-own-
gate-pm- gate-readmit- gate-replay-empty- gate-replay-pipe- gate-replay-wt- gateway-budget- gen-priority- gen-throttle- gitlock- gitlock-real- gitto-
glu- gpu-guard-lanes- gpu-guard-script-lanes- grill-alive- grill-alive-ledger- grill-bin- grill-frontier- grill-items- grill-model- grill-nc-func-
grill-orient- grill-record- grill-review- grill-trigger- grill-wait- grounding-fields-e2e- grounding-fields-e2e-narrow- grounding-nonadhoc-
grounding-nonrawtext- grounding-noobjgrep- grounding-objgrep- grounding-rawtext- grounding-recorded- grounding-stale-worklog-
groupb-worktree-apply-target- groupb-worktree-stacked-origin- groupb-worktree-stacked-repo- grs- gs-origin- gs-repo- gw- hb-project-
health-audit-cross-hour-dedup- health-audit-cross-hour-newtype- health-audit-fake-home- held-deps- held-ids- held-limit- hit-count-gate-
hit-count-repo- host-pause- hub-add-piece- hub-done-refresh- hub-evidence- hub-foreign- hub-prereq- hub-prereq-none- hub-rename- hub-restack-
hub-serial- hub-splits- hub0184-sweep- hub1154-home- hub1182-repo- hyginv-git- hyginv-home- hyginv-pipe- hyginv-pipe-none- hyginv-pipe-snip-
hyginv-pipe2- hyginv-pipe3- hyginv-pipe4- hyginv-pipe5- idle-meter- impact-repo- import-bundle- import-cycles- incident-amplification-pipeline-
inconclusive-retry- inert-done- inert-flags- inflight-ids- infra-outage- infra-recovery-home- infra-recovery-state- insert-piece-foreign-
intake-dispatch- invisible- io-churn- jf-handoff- js-runner- kff-stacked- known-assert-clean- known-recover- lane-health- lane-health-cloud-
lane-health-ctx- lane-health-deg- lane-health-lease- lane-health-pipe- lane-health-script- lane-health-swap- lane-rules- lanes-json- lanes-node-
lc-vote-sf- lcr- lease-events- lease-ledger- lease-settle- ledger- ledger-backfill- ledger-budget- leftover-refs- lend-dispatch- lend-task- list-375-
load-spike- local-client-local-timeout- local-client-numctx- local-client-p40-model-mix- local-client-p40-timeout- local-draft-manifest-
local-draft-plugin- local-draft-script-extract-origin- loop-state- ltc-other- ltc-reg- ltc-sibling- m- main-gate-origin- main-gate-pipe-
main-gate-repo- main-push- main-push-gate- main-push-parity- main-push-sha- managed-refile- managed-refile-file- map-ground- mclose-git- mclose-pipe-
mech- memmarker- memrep- merge-drivers- merged-work-sweep-pipeline- merged-work-sweep-repo- merged-work-sweep-sched- migrate-history- model-check-
model-override- moved-entry- nc-dec- nc-dispatch2- nc-reasons- nc-triage-elsewhere- nc-triage-nodir- next-claimable-task-instances-
next-claimable-task-review- next-claimable-task-reviewpin- no-blocked-dir- no-rank-map- node-affinity- node-affinity-cache- node-behind-
node-behind-mark- node-carry- node-claim- node-claim-blocked- node-claim-blocked1- node-claim-dep- node-claim-skip- node-claim-widen- node-heartbeat-
node-heartbeat-e2e- node-intake- node-pipeline-dirs- node-registry- node-restamp- node-routes- node-send- node-settle- node-skills- node-trust-check-
noop-release- not-a-repo- notify-sum- nw-close- nw-close-plain- nw-sup- nw-unsticks- ollama-proxy- order-rows- orient-reuse- orphans-dryrun-
other-project- overseer-carry-row- overseer-drain-loop- overseer-fleet- overseer-grill-turn-http- overseer-missing- owner- owner-decisions-
owner-guard- owner-root- owner-wait- pa-overflow- pa-switch- package-bundle- package-intake- path-prefetch-alt-graph- pause-add- pause-atom-
pause-corrupt- pause-def- pause-imp- pause-missing- pause-res- pause-res2- pinned-lane- pinned-lane-adhoc- pinned-lane-settle- pinned-off-
pipeline-debrief-guidance- pipeline-forensics-guidance- plan-grounding- plan-grounding-manifest- plan-grounding-plugin- plan-limit-quota-
plan-target-guard- plugin- plugin-api-lease- plugin-boundary- plugins-manifest- pmfw- po-atomizer- po-yield- po-yield-state- policy-report-
policy-rrc- pool-fp- pool-projects- poolsig- prefiling-wiring- preflight-driver- preflight-home- premise-recheck- premise-suffix- premium-gen-
prior-art-gate- prior-art-runner- process-restart-real- project-sync- promote-adhoc- propose-command-turn- prov-gateway- prt-repo- prune-retracted-
ps-dups- ps-hub- ps-outline-apply- ps-outline-empty- ps-outline-existing- pta- pta-miss- pta-src- pushto- pushto-real- pv-hit- pv-principles- pv-repo-
pv-run- pwl- pws- qev- qo-cli- queue- queue-adhoc-long-title- queue-adhoc-scratch- queue-presence- ra-cli- ram-hold- reader-cache- reclaim-borrowed-
reconcile-detach- refactor-filer- refactor-state- refile-nc- refresh-ctx- reg- reg-reconcile- reg-release- registry- registry-variants-
reground-stage- reject-retry-adhoc- rejected-hub-backfill-empty- relay-cli- relay-cli-e2e- release-nodes- release-pipe- reloc- reloc-deep-
reloc-strong- remote-url- repair-infra- replaces-done- replay-report- repo-apply-hold- reposcout-exec- reposcout-tick- reqplug- rereview-
resolution-next-pipe- resolution-next-repo- retired-lanes- retired-lanes-empty- retraction-gate- review-advisory- review-claim- review-claim-race-
review-claim-stale- review-dgates- review-early- review-ev-e2e- review-grounding- review-package- review-prevote- review-task-premium-
review-task-stacked-script-extract- review-unclaimed- review-verify-tmp- review-vote- review-wait- rh- route-disabled- route-health- routing-inst-
rpws- rq-bare- rrc-critique- rrc-feedback- rtc- run-bash-other- run-bash-path- safe-class- sandbox-normals- sandbox-worktree-
sandbox-worktree-missing- sandbox-wt-args- sb-migrate- sbpath- sbr- sbx-js-prep- sbx-links- sbx-origin- sbx-outside- sbx-py-origin- sbx-py-prep-
sbx-py-repo- sbx-py-wt- sbx-real-nm- sbx-repo- sbx-target- sbx-target-link- sbx-wt-parent- scope-pipe- scoped-clar-other- scoped-clar-queue-
script-handler-dep- script-handler-draft- searxng-home- sf-origin- shared-branch- shc-core- shc-pipe- shc-proj- shc-real-pipe- shc-real-proj-
shepherd- shf- side-effects- side-finding-sweep- silent-noop-hub- silent-noop-report- singleton-bg- site-monitor- site-monitor-cli- site-monitor-main-
size-check- size-check-al- size-on-merge- size-ratchet- size-regen- slow-detach- slug-backfill- some-other-core- sp- spend- stacked-grounding-origin-
stacked-grounding-repo- stale-false-retire- stale-files-line- stale-home- stale-origin- stale-premise-repo- stale-repo- stale-report- stale-tmp-
staleness-other-repo- stall- stalled- stranded- sub-cwd- subhub- supersede-a- supersede-b- supersede-j1- supersede-j2- supersede-j3- supersede-j4-
supersede-j5- supersede-j6- supersede-j7- supersede-j8- supersede-real- supersede-real2- supersede-reg- sweep-carried- sweep-diff- sweep-fixtures-
sweep-gate-wiring- switch- switch-inst- sym-check- symclaim- syn-py- system-health- system-report-root- task-compute- task-images-
task-selection-loaders- task-sources-both- task-sources-hubslug- task-sources-origin- task-sources-rank- task-sources-replacement- task-status-
testtmp-sandbox- tfp- tfw- tick- tl-compute- tl-compute-db- tlr- tlr-amp-root- tlr-broken-ctx-root- token-eff- tool-loop-audit-bad-
tool-loop-audit-cli- tool-loop-audit-off- tool-loop-audit-privacy- tool-loop-audit-write- traj-bad- traj-off- traj-prune- traj-write- trig- trigger-
ts-dedupe- ts-slow- ts-tools- unattr-assert-clean- verify-home- verify-tmp- vexec- vote-files- vote-tags- vswitch- vtick- waitchg- windows-retired-
wmo- wok-side- worker-borrow- worker-defer- worker-dispatch- worker-hostpause- worker-laneoff- worker-oncerel- worker-outbox- worker-pkg-
worker-recorded- worker-switch- worker-switch-escape- worker-switch-msg-until- worker-trigger-fd- worker-trigger-lock- wsm- wtt- xhub- xhub-empty-
yield-git-
`.trim().split(/\s+/));

function isTestLeftover(name) {
  for (const { length, shape } of RANDOM_ENDINGS) {
    const prefix = name.slice(0, -length);
    if (!prefix || !shape.test(name.slice(-length))) continue;
    if (TEST_PREFIXES.has(prefix) || SAYS_TEST_RE.test(prefix)) return true;
  }
  return false;
}

const isProtectedName = (name) => KEEP_LIST.includes(name) || NEVER_RE.test(name);

// The folders one run sweeps, each with the names it may remove there. AGENT_MANAGER_SCRATCH_ROOTS (':' separated, may be empty) replaces the
// two test folders. A run whose /dev/shm root is redirected (AGENT_MANAGER_SHM_ROOT, as tests do) never reaches the real test folders.
function sweepRoots(env, repoRoot) {
  const shm = env.AGENT_MANAGER_SHM_ROOT || '/dev/shm';
  let testRoots;
  if (env.AGENT_MANAGER_SCRATCH_ROOTS !== undefined) testRoots = env.AGENT_MANAGER_SCRATCH_ROOTS.split(':').filter(Boolean);
  else if (env.AGENT_MANAGER_SHM_ROOT) testRoots = [];
  else testRoots = ['/tmp', path.join(path.dirname(repoRoot), '_work', 'tmp-tests')];
  return [{ root: shm, match: () => true }, ...testRoots.map((root) => ({ root, match: isTestLeftover }))];
}

module.exports = { DAY_MS, KEEP_LIST, TEST_PREFIXES, isTestLeftover, isProtectedName, sweepRoots };
