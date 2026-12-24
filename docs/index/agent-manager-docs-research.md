# agent-manager: docs/research/

<!-- wiki-index:start -->
Back to the [[doc/index/agent-manager|repo map]].

## dspy

- `docs/research/dspy-01-signatures.md` -- Research note comparing DSPy's declarative signatures and structured parse errors with agent-manager's prompt-string directives and regex-based output heuristics.
- `docs/research/dspy-chain-of-thought.md` -- This document explains that DSPy's chain-of-thought is just a schema change that prepends a 'reasoning' output field, and contrasts it with agent-manager's heavier two-call plan-then-implement architecture, which suits durable, human-gated, GPU-locked constraints.

## other

- `docs/research/bits-ai-dual-surface-findings-2026-09-27.md` -- Research notes on Datadog Bits AI's dual-surface behavior (posting investigations to Slack and the incident timeline) remain partly unresolved, with field-level evidence blocked by client-side rendering and a static-file route on GitHub left unexplored.
- `docs/research/tokenfold-vendor-report.md` -- A read-only vendor investigation report on TokenFold, a transparent token-compression reverse proxy for LLM traffic, covering its metadata, its consumers across the repo, and its tokenizer asset footprint.
<!-- wiki-index:end -->
