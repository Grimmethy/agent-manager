# agent-manager: python/

<!-- wiki-index:start -->
Back to the [[doc/index/agent-manager|repo map]].

## graph

- `python/graph_build.py` -- Entry point for the graph build pipeline that assembles config, import-graph building, community detection, and the CLI/'check_due' scheduling from its helper modules.
- `python/graph_communities.py` -- Helpers that name and identify file communities in a Python import graph, with an Ollama-based model naming fallback to directory heuristics.
- `python/graph_constants.py` -- Shared constants for the code-graph builder, including file-extension sets, directories to skip, import and template regexes, and the graph rebuild interval.
- `python/graph_edge_resolution.py` -- Provides caller-closed Python edge-resolution functions, moved from build_graph.py, that map relative and sibling imports, and Flask templates, to in-repo files for the graph.

## requirements

- `python/requirements-dspy-pilot.txt` -- This file lists the dspy>=3.2.1 dependency for the DSPy brain-dump sorting pilot script, kept separate from the dashboard's requirements with install notes.
- `python/requirements.txt` -- Lists the Python dependencies (networkx, pyvis, flask, psutil, requests) with minimum version requirements for the python project.

## test

- `python/test_build_graph.py` -- Regression tests for the symlink-resolution fix and file-cache behavior of graph_build.py's import-graph builder, run with Python's unittest.
- `python/test_build_note_graph.py` -- Unit tests for the build_note_graph.py Second Brain tool, checking wikilink parsing, target resolution, and graph construction that excludes isolated notes.
- `python/test_clarification_text.py` -- Unit tests verifying that 'fold_answer' in the clarification dashboard correctly prepends decision blocks, preserves prior decisions and the original task text, and replaces stale 'Files:' lines.
- `python/test_discard_stats_compute.py` -- Unit tests for the 'discard_stats.py --compute' script, which prices discarded, merged, and needs-work branches using model call stats from temporary fixture databases.
- `python/test_graph_communities_pinned.py` -- Unit tests verifying that the graph communities naming function pins Ollama's num_ctx and keep_alive so the model is never reloaded.
- `python/test_wikilink_note_edges.py` -- Tests that the note graph builder takes its links from the wikilink command and keeps the old links when the two disagree or the command fails.

## other

- `python/build_note_graph.py` -- Builds a Second Brain graph of markdown notes linked by 'wikilinks', with community detection, outputting JSON for the dashboard.
- `python/dspy_brain_dump_sort_pilot.py` -- A standalone offline DSPy pilot that compares a baseline classifier against a BootstrapFewShot-optimized version on real captured brain-dump entries, scored by the production validation rules.
- `python/visualize_graph.py` -- Renders graph.json as an interactive, community-colored HTML network view so a human can review it in a browser.
- `python/wikilink_note_edges.py` -- Optionally cross-checks the note graph's wikilink edges against the wikilink command's output, keeping the command's links only when both agree.
<!-- wiki-index:end -->
