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

- `src/wiki-index/describe.js` -- The file is a JavaScript module that asks a local or cloud model for one-line descriptions of files for index pages, with GPU leasing, batching, and private-host checks.
- `src/wiki-index/describe.test.js` -- A Node test file checking describeFiles line generation, model failure handling, outside-address rejection, and short-note descriptions.

## feature

- `src/wiki-index/feature-status.js` -- This JavaScript file builds a feature status page that lists each feature's checklist progress ("N of M items done") and repo line, and writes it to the local state folder as an owner-only page.
- `src/wiki-index/feature-status.test.js` -- A Node.js test file containing assertions about feature status pages, checklist item counts, repo lines, and wiki link reachability.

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
- `src/wiki-index/machine-secrets.js` -- JavaScript module whose mayDescribeContents function allows describing only .md or .txt files not matching secret folder or name patterns.
- `src/wiki-index/machine-secrets.test.js` -- A JavaScript test file using Node's built-in test runner that checks a 'mayDescribeContents' function, verifying it denies secret-looking file names and non-note extensions, allows normal .md notes, and returns error reasons on failure.

## map

- `src/wiki-index/map-status.js` -- This Node.js script records, for each registered repo, whether it has a codebase map, when it went missing, and any problems in existing maps, saving the result to the state folder.
- `src/wiki-index/map-status.test.js` -- Tests that check the map-status feature reports each repo's codebase map state, including missing, unreadable, copied, or broken-link cases, and that it saves timestamps between runs.

## on

- `src/wiki-index/on-merge.js` -- The file says a merge generates a repo's index pages, sends them to main, and writes the system index.
- `src/wiki-index/on-merge.test.js` -- Tests for the wiki-index on-merge workflow, checking that merged branches trigger indexing only in scope, that dry runs publish nothing, and that failures file friction tasks.

## plan

- `src/wiki-index/plan.js` -- Builds the three-level wiki index plan for a repo, mapping each folder of text files to its own area page under docs/index.
- `src/wiki-index/plan.test.js` -- Tests for the wiki-index planner, checking that it assigns each text file to exactly one index page, lists binary files by folder count, and names pages without collisions.

## privacy

- `src/wiki-index/privacy.js` -- This file is a Node.js module that gates the wiki index's publishing by running the privacy checker (push_check.py) on text and returning only line numbers and categories of any matches, never the matched words.
- `src/wiki-index/privacy.test.js` -- Node.js test file checking that the wiki index generator and publisher block any output containing private addresses or names before anything is pushed.

## publish

- `src/wiki-index/publish.js` -- The file publishes generated wiki index pages by committing them to a scratch worktree on an agent/ branch, pushing to origin, and writing a done task record.
- `src/wiki-index/publish.test.js` -- This is a Node.js test file that checks a function named publishPages, which publishes wiki index pages to an origin git branch, covering branch creation, waiting and rejection states, path validation, and base-branch selection.

## remote

- `src/wiki-index/remote-head.js` -- This JavaScript module reads a repo's remote base-branch head via git commands, never the local checkout, and exports helpers for resolving refs and reading files from them.
- `src/wiki-index/remote-head.test.js` -- A Node.js test file that asserts behavior of resolveHead, writeSystemIndex, mapStatus, and measureReach on git repositories.

## render

- `src/wiki-index/render.js` -- This file is a JavaScript module that renders markdown index pages for a wiki, using generated sections between start and end markers and keeping hand-written text outside them.
- `src/wiki-index/render.test.js` -- Tests for the wiki-index renderer, checking generated repo map and file pages, marker-based preservation of hand-written text, and handling of damaged markers.

## rollout

- `src/wiki-index/rollout.js` -- Runs the one-time manual indexing pass over registered repos, building their wiki pages, codebase maps, and system index, and reports per-repo results.
- `src/wiki-index/rollout.test.js` -- Tests for the wiki-index rollout, checking that repos are indexed, reported on failure, published once when enabled, and that project registration runs the map step.

## split

- `src/wiki-index/split-describe.js` -- The file is a JavaScript module that splits a long source file into pieces, describes each piece through an injected call function, and joins the answers into one description.
- `src/wiki-index/split-describe.test.js` -- This file is a Node.js test suite that checks a module named split-describe.js, covering piece splitting, ordered combination of model responses, error propagation, degenerate-piece reporting, argument validation, and a ban on certain client and call settings.

## stage1

- `src/wiki-index/stage1-check.js` -- Runs a manual Stage 1 check that verifies every tracked file in the repo is within three steps of the system index, printing pass/fail, counts, and any islands or broken links.
- `src/wiki-index/stage1-check.test.js` -- Test that checks stage1Check passes only when a repo has no unreachable "island" files, reports islands by name, and reports "not checked" when the wikilink binary is missing.

## other

- `src/wiki-index/fixture.js` -- Test helpers for the wiki index that build temporary git repos and provide stub versions of the wikilink command and push checker.
- `src/wiki-index/gpu-class.test.js` -- Tests that verify how GPU-class arbiter tickets, local model calls, and turn-taking locks are routed for wiki-index model requests.
- `src/wiki-index/local-config.test.js` -- Tests that the local JSON config file supplies the index mode and wikilink binary path, with environment variables taking precedence, and that missing, broken, or invalid config falls back to defaults.
- `src/wiki-index/reach.js` -- Counts a repo's files reachable within three link steps from the system index, lists islands, and stores results per repo.
- `src/wiki-index/state.js` -- Stores the wiki index's machine-local settings, state directory, and registered repo list, read from environment variables and a config file.
- `src/wiki-index/system.js` -- Code that writes a system index, linking each indexed repo's map page, into the state folder.
<!-- wiki-index:end -->
