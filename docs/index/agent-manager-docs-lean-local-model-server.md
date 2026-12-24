# agent-manager: docs/lean-local-model-server/

<!-- wiki-index:start -->
Back to the [[doc/index/agent-manager|repo map]].

## files

- `docs/lean-local-model-server/plan.md` -- A plan for a lean local model server, with a supervisor process that starts llama-server with explicit flags to replace the Ollama scheduler, a measurement procedure comparing Ollama and llama-server (HDD vs SSD), and an Ollama-only API inventory.
- `docs/lean-local-model-server/supervisor-config.example.json` -- The file is a JSON example config that sets a local listen address and port, an upstream port, a llama-server binary path, and per-model settings like context size, GPU layers, and cache types.
<!-- wiki-index:end -->
