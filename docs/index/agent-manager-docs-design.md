# agent-manager: docs/design/

<!-- wiki-index:start -->
Back to the [[doc/index/agent-manager|repo map]].

## files

- `docs/design/2026-09-16-capability-ceiling-pattern.md` -- This doc explains why two local-model structured-analysis outputs (the pipeline_debrief SO WHAT citation and the pipeline_forensics ranked root cause) keep failing as local-model capability limits, and sets out options for a human to choose between.
- `docs/design/D4-prior-art-overflow.md` -- Design note D4 defines when prior-art search calls fall back to Haiku: only when the local GPU is busy and the model never ran, routed through a cloud gateway.
- `docs/design/concept-wiki.md` -- Proposes a design for a concept wiki with linking, codebase-map, and renderer options, but records no decisions yet.
- `docs/design/wiki-kb-scope.md` -- This document lays out the scope of the first step for a plain-markdown wiki/knowledge-base under 'wiki-kb/': a filesystem storage adapter and wikilink parsing ported from the Python graph builder, with other features deferred.
<!-- wiki-index:end -->
