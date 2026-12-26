# agent-manager: docs/audit/

<!-- wiki-index:start -->
Back to the [[doc/index/agent-manager|repo map]].

## files

- `docs/audit/local-provider-dispatch-paths.md` -- Audit table of every code path that dispatches work to the local Ollama provider, marking which ones bypass the chat preempt gate ('_preempt_pipeline_for_chat').
- `docs/audit/queue-flow.md` -- Hub pieces stuck in queue/adhoc/ never reach the claim path, which only reads queue/pending/, so 51 hidden hubs stall for up to 18 days.
<!-- wiki-index:end -->
