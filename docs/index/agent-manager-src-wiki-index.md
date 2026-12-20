# agent-manager: src/wiki-index/

<!-- wiki-index:start -->
Back to the [[doc/index/agent-manager|repo map]].

## cloud

- `src/wiki-index/cloud.js` -- Gated cloud helper that sends a repo's remote-default-branch file contents to a Haiku gateway for description, but only for repos the user's local config lists as public.
- `src/wiki-index/cloud.test.js` -- Its tests check that a wiki indexer describes only published git content through a Haiku cloud gateway and keeps unpublished or unlisted files local.

## describe

- `src/wiki-index/describe.js` -- Describes how the wiki-index step generates one-line file summaries via local or cloud Haiku, with safety checks and caching by blob id.
- `src/wiki-index/describe.test.js` -- Tests the wiki-index describer: it checks that new or changed files get model-written one-line descriptions, failures are recorded as missing, and only private/local model addresses are used.

## files

- `src/wiki-index/files.js` -- Lists the git-tracked files a wiki index must cover, classifying each as text, binary, data, or submodule and grouping them by folder.
- `src/wiki-index/files.test.js` -- Tests that 'listFiles' in 'files.js' reports git-tracked files with their folder and kind (text, binary, data, submodule), excludes untracked files, dedupes merge-conflict paths, and reports failure reasons.

## generate

- `src/wiki-index/generate.js` -- Generates the per-repo wiki index pages into the state folder, describing and privacy-checking each file, without writing into the repo itself.
- `src/wiki-index/generate.test.js` -- Unit tests for the wiki-index generator, checking page building, dry-run and off modes, damaged-page handling, the system index, and the registered projects list.

## on

- `src/wiki-index/on-merge.js` -- Runs when a repo merges to regenerate its wiki index pages, publish them, and file a friction task if any step fails.
- `src/wiki-index/on-merge.test.js` -- Tests for the wiki-index on-merge hook, checking that merged branches trigger indexing, dry runs publish nothing, failures file a friction task, and sweeps and locks behave correctly.

## plan

- `src/wiki-index/plan.js` -- Generates the three-level wiki index plan for a repo, grouping its files by folder into map and area pages.
- `src/wiki-index/plan.test.js` -- Tests for the wiki-index planner, checking that it assigns each text file to exactly one index page, lists binary files by folder count, and names pages without collisions.

## privacy

- `src/wiki-index/privacy.js` -- This file is a Node.js module that gates the wiki index's publishing by running the privacy checker (push_check.py) on text and returning only line numbers and categories of any matches, never the matched words.
- `src/wiki-index/privacy.test.js` -- Node.js test file checking that the wiki index generator and publisher block any output containing private addresses or names before anything is pushed.

## publish

- `src/wiki-index/publish.js` -- Publishes generated wiki index pages to the repo's main branch by committing them to a scratch worktree on an agent/ branch, pushing it to origin, and recording a done task for the merger.
- `src/wiki-index/publish.test.js` -- Test file checking that publishPages sends wiki index pages to an agent branch on origin with a task record, skips no-op publishes, blocks new branches while one awaits merge, and rejects non-index paths.

## render

- `src/wiki-index/render.js` -- Generates and updates markdown index pages for a wiki, rewriting only the marker-delimited generated section and leaving hand-written text intact.
- `src/wiki-index/render.test.js` -- Tests for the wiki-index renderer, checking that generated repo-map pages list files and links correctly, preserve hand-written text around marker lines, and reject damaged markers.

## stage1

- `src/wiki-index/stage1-check.js` -- Runs a manual Stage 1 check that verifies every tracked file in the repo is within three steps of the system index, printing pass/fail, counts, and any islands or broken links.
- `src/wiki-index/stage1-check.test.js` -- Test that checks stage1Check passes only when a repo has no unreachable "island" files, reports islands by name, and reports "not checked" when the wikilink binary is missing.

## other

- `src/wiki-index/fixture.js` -- Test helpers for the wiki index that build temporary git repos and provide stub versions of the wikilink command and push checker.
- `src/wiki-index/local-config.test.js` -- Tests that the local JSON config file supplies the index mode and wikilink binary path, with environment variables taking precedence, and that missing, broken, or invalid config falls back to defaults.
- `src/wiki-index/reach.js` -- Measures how many wiki files a repo can reach within three link steps of the system index, and flags unreachable islands.
- `src/wiki-index/state.js` -- Stores the wiki index's machine-local settings, state directory, and registered repo list, read from environment variables and a local config file.
- `src/wiki-index/system.js` -- Writes the system index, a state-folder file linking each indexed repo's map page and listing repos that lack one.
<!-- wiki-index:end -->
