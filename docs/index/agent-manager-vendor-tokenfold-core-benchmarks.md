# agent-manager: vendor/tokenfold/core/benchmarks/

<!-- wiki-index:start -->
Back to the [[doc/index/agent-manager|repo map]].

## run

- `vendor/tokenfold/core/benchmarks/run_phase1.py` -- Runs every tokenizer over the Phase 1 corpus representations, writes token counts to phase1.json, and prints a summary matrix.
- `vendor/tokenfold/core/benchmarks/run_phase2.py` -- Benchmark script that measures token savings from the tokenfold encoder across a simulated multi-turn coding-agent session for several models and modes.
- `vendor/tokenfold/core/benchmarks/run_quality.py` -- Runs a quality harness that compares answers from a local model with compression off versus on, using multi-turn tasks to check whether compression degrades memory of earlier facts.
<!-- wiki-index:end -->
