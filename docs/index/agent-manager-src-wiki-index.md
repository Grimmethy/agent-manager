# agent-manager: src/wiki-index/

<!-- wiki-index:start -->
Back to the [[doc/index/agent-manager|repo map]].

## cloud

- `src/wiki-index/cloud.js` -- Gated cloud helper that sends a repo's remote-default-branch file contents to a Haiku gateway for description, but only for repos the user's local config lists as public.
- `src/wiki-index/cloud.test.js` -- Its tests check that a wiki indexer describes only published git content through a Haiku cloud gateway and keeps unpublished or unlisted files local.

## codebase

- `src/wiki-index/codebase-map.js` -- Generates a codebase map for repos lacking one, writing it as a markdown file of linked tables and publishing it through the normal branch and merge path.
- `src/wiki-index/codebase-map.test.js` -- Tests that a codebase map page is generated only when missing, passes link and file checks, is never overwritten, and publishes correctly to a git branch.

## describe

- `src/wiki-index/describe.js` -- Writes one description line per file for index pages, using a local model or, for repos marked public, cloud Haiku.
- `src/wiki-index/describe.test.js` -- This file is a Node.js test suite that checks how describeFiles generates one-line descriptions for files, using a fake model, temporary directories, and assertions on the results.

## files

- `src/wiki-index/files.js` -- Lists the git-tracked files a wiki index must cover, classifying each as text, binary, data, or submodule and grouping them by folder.
- `src/wiki-index/files.test.js` -- Tests that 'listFiles' in 'files.js' reports git-tracked files with their folder and kind (text, binary, data, submodule), excludes untracked files, dedupes merge-conflict paths, and reports failure reasons.

## fork

- `src/wiki-index/fork-page.js` -- Writes a one-page wiki entry for a forked or copied repository, recording its name, origin URL (credentials stripped), and top-level folders, without listing its files.
- `src/wiki-index/fork-page.test.js` -- Tests for the wiki-index fork page feature, covering fork page generation, origin handling, the system index linking, rollout modes, and checks that the link walk ignores other repos' index links.

## generate

- `src/wiki-index/generate.js` -- Generates per-repo index pages in a state folder by listing, planning, describing, and rendering files, withholding descriptions that fail a privacy check, then printing the changed pages.
- `src/wiki-index/generate.test.js` -- Unit tests for the wiki-index generator, checking page building, dry-run and off modes, damaged-page handling, the system index, and the registered projects list.

## map

- `src/wiki-index/map-status.js` -- Records which registered repos lack a codebase map (and any map errors) into a state-folder JSON file, then prints the status.
- `src/wiki-index/map-status.test.js` -- Tests that check the map-status feature reports each repo's codebase map state, including missing, unreadable, copied, or broken-link cases, and that it saves timestamps between runs.

## on

- `src/wiki-index/on-merge.js` -- Runs when a branch merge triggers it, regenerating a repo's wiki index pages, codebase map, and system index, and filing a friction task on failure.
- `src/wiki-index/on-merge.test.js` -- Tests for the wiki-index on-merge workflow, checking that merged branches trigger indexing only in scope, that dry runs publish nothing, and that failures file friction tasks.

## plan

- `src/wiki-index/plan.js` -- Builds the three-level wiki index plan for a repo, mapping each folder of text files to its own area page under docs/index.
- `src/wiki-index/plan.test.js` -- Tests for the wiki-index planner, checking that it assigns each text file to exactly one index page, lists binary files by folder count, and names pages without collisions.

## privacy

- `src/wiki-index/privacy.js` -- This file is a Node.js module that gates the wiki index's publishing by running the privacy checker (push_check.py) on text and returning only line numbers and categories of any matches, never the matched words.
- `src/wiki-index/privacy.test.js` -- Node.js test file checking that the wiki index generator and publisher block any output containing private addresses or names before anything is pushed.

## publish

- `src/wiki-index/publish.js` -- Publishes generated wiki index pages to main by committing them to a scratch-worktree agent/ branch, pushing it to origin, and recording a task for the merger.
- `src/wiki-index/publish.test.js` -- Test file checking that publishPages sends wiki index pages to an agent branch on origin with a task record, skips no-op publishes, blocks new branches while one awaits merge, and rejects non-index paths.

## render

- `src/wiki-index/render.js` -- Renders wiki index pages as markdown, keeping hand-written content outside generated marker lines and linking folders and files.
- `src/wiki-index/render.test.js` -- Tests for the wiki-index renderer, checking generated repo map and file pages, marker-based preservation of hand-written text, and handling of damaged markers.

## rollout

- `src/wiki-index/rollout.js` -- Runs the one-time manual indexing pass over registered repos, building their wiki pages, codebase maps, and system index, and reports per-repo results.
- `src/wiki-index/rollout.test.js` -- Tests for the wiki-index rollout, checking that repos are indexed, reported on failure, published once when enabled, and that project registration runs the map step.

## stage1

- `src/wiki-index/stage1-check.js` -- Runs a manual Stage 1 check that verifies every tracked file in the repo is within three steps of the system index, printing pass/fail, counts, and any islands or broken links.
- `src/wiki-index/stage1-check.test.js` -- Test that checks stage1Check passes only when a repo has no unreachable "island" files, reports islands by name, and reports "not checked" when the wikilink binary is missing.

## other

- `src/wiki-index/fixture.js` -- Test helpers for the wiki index that build temporary git repos and provide stub versions of the wikilink command and push checker.
- `src/wiki-index/gpu-class.test.js` -- Tests that verify how GPU-class arbiter tickets, local model calls, and turn-taking locks are routed for wiki-index model requests.
- `src/wiki-index/local-config.test.js` -- Tests that the local JSON config file supplies the index mode and wikilink binary path, with environment variables taking precedence, and that missing, broken, or invalid config falls back to defaults.
- `src/wiki-index/reach.js` -- Reports how many repo files are reachable within three wiki link steps from the system index, flagging islands and broken links.
- `src/wiki-index/state.js` -- Stores the wiki index's machine-local settings, state directory, and registered repo list, read from environment variables and a config file.
- `src/wiki-index/system.js` -- Writes the system-wide index linking each indexed repo's map page (or fork page) into the state folder, and lists repos not yet indexed.
<!-- wiki-index:end -->
