# agent-manager: src/wiki-index/

<!-- wiki-index:start -->
Back to the [[doc/index/agent-manager|repo map]].

## cloud

- `src/wiki-index/cloud.js` -- Gated cloud helper that sends a repo's remote-default-branch file contents to a Haiku gateway for description, but only for repos the user's local config lists as public.
- `src/wiki-index/cloud.test.js` -- This file is a Node.js test suite that checks how a describer sends a repo's published files to a cloud model and keeps unpublished files local.

## codebase

- `src/wiki-index/codebase-map.js` -- Generates a codebase map for a repo without one as file tables with wiki links, and never overwrites an existing map.
- `src/wiki-index/codebase-map.test.js` -- Tests that a codebase map page is generated only when missing, passes link and file checks, is never overwritten, and publishes correctly to a git branch.

## describe

- `src/wiki-index/describe.js` -- Source for a one-line file description generator that routes calls to a local model or cloud Haiku, with GPU leasing, batching, and endpoint privacy checks.
- `src/wiki-index/describe.test.js` -- This file is a Node.js test suite for a file-description module, checking how it describes files via a model, handles failures and unreachable models, rejects non-local hosts, and describes short notes without calling the model.

## feature

- `src/wiki-index/feature-status-state.js` -- Reads and writes previous feature statuses as a JSON file in a caller-given folder, and plans open-to-complete transitions for completion announcements.
- `src/wiki-index/feature-status-state.test.js` -- Node.js test file that checks reading and writing a feature-status state file and planning status transitions, with tests for missing, unreadable, invalid, and non-object state files, plus transition cases.
- `src/wiki-index/feature-status.js` -- Script that writes per-feature status rows, counting done top-level checklist items and each request page's Repo line.
- `src/wiki-index/feature-status.test.js` -- A Node.js test file that checks a feature-status wiki index generator, covering checklist counting, section splitting, link reachability, missing-folder handling, and cross-process announcement behavior.

## files

- `src/wiki-index/files.js` -- Lists the repo files a wiki index must cover, taken from git-tracked paths, with read failures reported rather than skipped.
- `src/wiki-index/files.test.js` -- Tests that 'listFiles' in 'files.js' reports git-tracked files with their folder and kind (text, binary, data, submodule), excludes untracked files, dedupes merge-conflict paths, and reports failure reasons.

## fork

- `src/wiki-index/fork-page.js` -- Writes a one-page wiki entry for a forked or copied repository, recording its name, origin URL (credentials stripped), and top-level folders, without listing its files.
- `src/wiki-index/fork-page.test.js` -- Tests for the wiki-index fork page feature, covering fork page generation, origin handling, the system index linking, rollout modes, and checks that the link walk ignores other repos' index links.

## generate

- `src/wiki-index/generate-remote.test.js` -- Tests that page generation, the codebase map and publishing read the remote's head, not a lagging working tree.
- `src/wiki-index/generate.js` -- Generates a repo's index pages in the state folder, never writing into the repo or deleting pages.
- `src/wiki-index/generate.test.js` -- Unit tests for the wiki-index generator, checking page building, dry-run and off modes, damaged-page handling, the system index, and the registered projects list.

## machine

- `src/wiki-index/machine-describe.js` -- Module that writes one-line descriptions of machine files outside repos via a local model, caching by size and mtime.
- `src/wiki-index/machine-describe.test.js` -- A JavaScript test file with six node:test cases checking that describeMachine skips name-only files, avoids re-asking unchanged files, refuses cloud addresses, and handles failed model calls.
- `src/wiki-index/machine-files.js` -- A JavaScript module that walks the machine's configured root folders, yielding entries for folders, files, repos, links, loops, and unreadable paths.
- `src/wiki-index/machine-files.test.js` -- The file is a Node.js test suite with cases that walk directories, handle symlink loops, unreadable folders, configured roots, process priority, and streaming, and check the source for hardcoded paths and timers.
- `src/wiki-index/machine-pages.js` -- Builds per-folder wiki index pages and a machine page from walker entries, then writes them to the state folder.
- `src/wiki-index/machine-pages.test.js` -- This file is a Node.js test suite that checks machine page generation, including folder reachability via links, bulk folder summarizing, failed-write handling that keeps prior pages, and that all writes stay within the state directory.
- `src/wiki-index/machine-rows.js` -- Module that builds index rows per machine, linking machines with pages or marking others not indexed yet with a date.
- `src/wiki-index/machine-rows.test.js` -- This test file checks that a 'machineRows' function builds linked and not-indexed rows per machine, and that 'readLastPages' and 'writeLastPages' read and write a machine-last-pages JSON state file.
- `src/wiki-index/machine-secrets.js` -- JavaScript module whose mayDescribeContents function allows describing only .md or .txt files not matching secret folder or name patterns.
- `src/wiki-index/machine-secrets.test.js` -- A JavaScript test file using Node's built-in test runner that checks a 'mayDescribeContents' function, verifying it denies secret-looking file names and non-note extensions, allows normal .md notes, and returns error reasons on failure.

## map

- `src/wiki-index/map-status.js` -- Node.js script that records which registered repos lack a codebase map or have map problems, storing the results in a state-folder JSON file.
- `src/wiki-index/map-status.test.js` -- This file is a Node.js test suite that checks the status of codebase map files across repositories, including missing links, unreadable repos, forks, and cached status records.

## node

- `src/wiki-index/node-refresh-pending.js` -- It keeps a per-node list of repos awaiting a clean-copy refresh, adds repos to every registered node, and reads skipped refresh results from a state file.
- `src/wiki-index/node-refresh-pending.test.js` -- This test file checks that the pending-refresh and skipped-row functions track repos per node, handle bad JSON, and record a failing add as an error row without failing the merge.
- `src/wiki-index/node-refresh.js` -- This JavaScript module refreshes a node's clean repo copy by fast-forwarding it to the remote base branch and copying three wiki parts into the search index.
- `src/wiki-index/node-refresh.test.js` -- A Node.js test file that uses node:test and git fixtures to check refreshRepoCopy and nodeRefreshMode, covering gate modes, fast-forward copying, and skip reasons for dirty, ahead, other-branch, and in-use copies.

## on

- `src/wiki-index/on-merge.js` -- Describes what a merge does to a repo's index: generates pages, publishes them to main, writes the system index.
- `src/wiki-index/on-merge.test.js` -- A Node.js test file, with the text cut off mid-statement, that tests a wiki-index on-merge workflow covering scope checks, dry runs, publishing, and friction-task filing.

## plan

- `src/wiki-index/plan.js` -- Builds the three-level wiki index plan for a repo, mapping each folder of text files to its own area page under docs/index.
- `src/wiki-index/plan.test.js` -- Tests for the wiki-index planner, checking that it assigns each text file to exactly one index page, lists binary files by folder count, and names pages without collisions.

## privacy

- `src/wiki-index/privacy.js` -- This file is a Node.js module that gates the wiki index's publishing by running the privacy checker (push_check.py) on text and returning only line numbers and categories of any matches, never the matched words.
- `src/wiki-index/privacy.test.js` -- Node.js test file checking that the wiki index generator and publisher block any output containing private addresses or names before anything is pushed.

## publish

- `src/wiki-index/publish.js` -- This file is a Node.js module that publishes generated wiki index pages by committing them to an agent branch, pushing to origin, and checking for conflicts with the default branch.
- `src/wiki-index/publish.test.js` -- This file contains Node.js tests, using node:test and assert, for a 'publishPages' function that pushes wiki index pages to an origin branch and checks branch creation, the no-change case, rejected branches, and base-branch selection.

## remote

- `src/wiki-index/remote-head.js` -- The file is a Node.js module that resolves a repo's remote base-branch head for the wiki index, fetching from origin and reading git objects without writing to the checkout, and returns helper functions for those reads.
- `src/wiki-index/remote-head.test.js` -- Node test file that checks remote head resolution, index writing, map status, and reach measurement for repos lagging behind origin.

## render

- `src/wiki-index/render.js` -- This file is a JavaScript module that renders markdown index pages for a wiki, using generated sections between start and end markers and keeping hand-written text outside them.
- `src/wiki-index/render.test.js` -- Tests for the wiki-index renderer, checking generated repo map and file pages, marker-based preservation of hand-written text, and handling of damaged markers.

## rollout

- `src/wiki-index/rollout.js` -- Runs by hand to index registered repos, building pages, codebase maps, and counts for own repos, a single page for forks or copies, then writing the system index and map status.
- `src/wiki-index/rollout.test.js` -- This file is a Node.js test suite that checks the rollout of a wiki index across several repositories, including indexing, dry-run behavior, publishing, and map-step registration.

## split

- `src/wiki-index/split-describe.js` -- The file is a JavaScript module that splits a long source file into pieces, describes each piece through an injected call function, and joins the answers into one description.
- `src/wiki-index/split-describe.test.js` -- This file is a Node.js test suite that checks a module named split-describe.js, covering piece splitting, ordered combination of model responses, error propagation, degenerate-piece reporting, argument validation, and a ban on certain client and call settings.

## stage1

- `src/wiki-index/stage1-check.js` -- Runs a manual Stage 1 check that verifies every tracked file in the repo is within three steps of the system index, printing pass/fail, counts, and any islands or broken links.
- `src/wiki-index/stage1-check.test.js` -- Test that checks stage1Check passes only when a repo has no unreachable "island" files, reports islands by name, and reports "not checked" when the wikilink binary is missing.

## system

- `src/wiki-index/system.js` -- A Node.js module that writes a system index linking each indexed repo's map page, machine rows, and unindexed repos.
- `src/wiki-index/system.test.js` -- This file is a Node.js test suite that checks how a system index writes machine rows, including "not indexed yet" entries with since dates taken from the current time or stored last-pages data.

## other

- `src/wiki-index/fixture.js` -- Test helpers for the wiki index that build temporary git repos and provide stub versions of the wikilink command and push checker.
- `src/wiki-index/gpu-class.test.js` -- A Node.js test file with six tests checking that GPU class labels (such as "review", "direct", and "interactive") reach arbiter tickets, that local calls pass class and deadline options, and that lower-priority calls take a turn every tenth call inside a shared lock.
- `src/wiki-index/local-config.test.js` -- Tests that the local JSON config file supplies the index mode and wikilink binary path, with environment variables taking precedence, and that missing, broken, or invalid config falls back to defaults.
- `src/wiki-index/reach.js` -- Counts a repo's files reachable within three link steps from the system index, lists islands, and stores results per repo.
- `src/wiki-index/state.js` -- Stores the wiki index's machine-local settings, state directory, and registered repo list, read from environment variables and a config file.
<!-- wiki-index:end -->
