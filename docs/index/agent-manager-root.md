# agent-manager: root folder

<!-- wiki-index:start -->
Back to the [[doc/index/agent-manager|repo map]].

## budget

- `budget-monitor.js` -- Determines whether to spend Claude tokens by checking rate-limit status from session transcripts.
- `budget-monitor.test.js` -- Unit tests for budget-monitor.js's rate-limit ceiling estimation logic.

## package

- `package-lock.json` -- Records exact dependency versions for reproducible Node.js installations.
- `package.json` -- This package.json defines an npm package named "agent-manager" version 0.1.0 with a description of an unattended Plan, Draft, Review, Apply pipeline, test and script entries, and verifier checks.

## plugins

- `plugins-catalog.json` -- A catalog listing plugins with metadata, source URLs, versions, and pricing for an agent-manager system.
- `plugins.example.json` -- Example configuration defining a GPU broker plugin with its UI tab and script path.

## schedule

- `schedule.example.json` -- A JSON schema example defining scheduled tasks with their timing, execution commands, and migration metadata.
- `schedule.json` -- A daily scheduled job that runs the 'scripts/shm-scratch-sweep.js' Node script to clean up scratch files.

## other

- `.desktop` -- A desktop launcher entry that starts the agent-manager daemons (worker, reviewer, task applier, queue watcher) in the background via a bash script.
- `.gitattributes` -- Git attributes file that assigns a custom "candidates-doc" merge driver to all Docs/*_CANDIDATES.md files.
- `.gitignore` -- A .gitignore file listing ignore patterns for node_modules, logs, env and config files, runtime databases and state files, caches, and generated output directories.
- `AGENTS.md` -- Persistent repo guidance for coding agents in 'agent-manager', covering how to build pipeline mechanisms rather than hand-fixing stuck tasks, audit-friendly logging, and avoiding model or manual steps where code is deterministic.
- `AUDIT.md` -- Routes local-provider (Ollama) dispatch paths in the HUB0033 investigation and audits whether the chat preempt gate applies to each, with a verdict per path.
- `CHANGE-NOTES-fetched-content-set.md` -- Change notes for step 1 of a fetched-content set module, listing test results, grep outputs, and unresolved questions.
- `CLAUDE.md` -- This is the repo-level guidance file for Claude Code working in the 'agent-manager' repository, covering its build-the-mechanism-not-the-instance philosophy, issue tracker, triage labels, domain docs, skills, and codebase map conventions.
- `CONTEXT.md` -- This file is the glossary of shared terms and their definitions for the agent pipeline repository, with pointers to design docs for longer incident write-ups.
- `LICENSE` -- MIT license granting free permission to use, copy, modify, and distribute the Software, with no warranty.
- `README.md` -- A README for agent-manager, a pipeline that delegates coding and documentation tasks to a local LLM via Ollama, with a deterministic apply step and plugin registry for task sources.
- `_moved-on.patch` -- The patch adds a check that closes a stalled-task question at the claim when its task has moved on, and it includes tests for merged, archived, requeued, and unreadable-record cases.
- `agent-manager.env.example` -- A template env file that tells the user to copy it to agent-manager.env and fill in values for configuring the agent-manager pipeline, including repo paths, optional task sources, GPU lanes, and Ollama and TokenFold settings.
- `deep-dive-grounding-test.out` -- This is a TAP (Test Anything Protocol) test output file listing 25 passing subtests for a grounding-check module, including checks for fabricated symbols, file paths, '__all__' lists, and the 'runGroundingCheck' and 'parseGroundingVerdict' functions.
- `lanes.example.json` -- Configuration file that defines which GPU or provider lanes (Ollama endpoints, cloud, or scripts) handle which task classes.
- `pre-validate-cited-paths.test.js` -- Three Node.js unit tests verify that the preValidateCitedPaths function in fact-checker.js correctly flags fabricated file paths and out-of-range line numbers while passing valid citations.
- `searxng.service` -- Runs a local SearXNG metasearch web server, bound to loopback, as a hardened systemd user service.
- `token` -- A file containing a test token string, apparently used to check or stand in for an authentication credential during testing.
<!-- wiki-index:end -->
