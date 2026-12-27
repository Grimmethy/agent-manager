'use strict';

// Anthropic API per-token pricing, used to estimate "what would this call have cost
// on the API" for calls that DIDN'T go through the API at all -- a local Ollama call.
//
// Grimmethy, 2026-08-23: "Clarification on the anthropic costs. I'd like estimates for if
// we had used the API. Even if we used the local models." -- claude-client.js's own
// costUsd (Claude Code CLI's own total_cost_usd) already answers this for a call that
// genuinely WAS made to Claude; this module is the other half, for a call that ran on
// the local model instead, computed from the real prompt_eval_count/eval_count token
// counts Ollama already reports for every call.
//
// Rates, $ per MILLION tokens, input/output:
//   Opus 5.5:   $4 / $20          -- Anthropic pricing page, read 2026-12-24.
//   Haiku 5.5:  $0.10 / $0.50 for prompts up to 100,000 tokens;
//               $0.50 / $2.50 above 100,000 tokens (same page, read 2026-12-24).
//   Sonnet:     $2 / $10          -- UNVERIFIED after 2026-08-31. This was the introductory
//                                    rate; the standard rate from 2026-09-01 has not been
//                                    re-read. A human should confirm on the pricing page.
//   Fable 5:    $10 / $50         -- not re-read on 2026-12-24.
//
// Cache multipliers (cache read = 0.1x input, cache write = 1.25x input) are the standard
// Anthropic multipliers ASSUMED, not re-read from the pricing page. Verify before relying
// on cache-aware estimates.
//
// Treat this table as a maintained approximation, not a contractual rate.
const CACHE_READ_MULTIPLIER = 0.1;
const CACHE_WRITE_MULTIPLIER = 1.25;

const PRICING_PER_MILLION_TOKENS = {
  sonnet: { input: 2, output: 10 },
  opus: { input: 4, output: 20 },
  haiku: {
    // Size tiers keyed on total prompt tokens (input + cache read + cache write).
    tiers: [
      { upToPromptTokens: 100_000, input: 0.1, output: 0.5 },
      { upToPromptTokens: Infinity, input: 0.5, output: 2.5 },
    ],
  },
  fable: { input: 10, output: 50 },
};

// Same resolution claude-client.js/model-provider.js/adhoc-agentic-draft.js already use
// for "which Claude model would this pipeline actually pick" -- reused here so the
// hypothetical estimate reflects the SAME model this call would really route to.
function defaultClaudeModel() {
  return process.env.CLAUDE_MODEL || 'sonnet';
}

// Resolves a model name to a table key. An unrecognized NAMED model falls back to the
// default model's rate and is flagged guessed=true. A missing model is not a guess: it
// is the pipeline default by definition.
function resolveModel(model) {
  const bare = (model || '').replace(/^claude:/, '').toLowerCase();
  for (const key of Object.keys(PRICING_PER_MILLION_TOKENS)) {
    if (bare.includes(key)) return { key, guessed: false };
  }
  return { key: defaultClaudeModel(), guessed: bare !== '' };
}

function normalizeModelName(model) {
  return resolveModel(model).key;
}

// Picks the rate row for a model at a given total prompt size. Models without tiers
// always use their single row.
function ratesFor(key, totalPromptTokens) {
  const entry = PRICING_PER_MILLION_TOKENS[key];
  if (!entry.tiers) return entry;
  return entry.tiers.find((t) => totalPromptTokens <= t.upToPromptTokens);
}

/**
 * Estimates the Anthropic API cost of a call, with a flag saying whether the model name
 * was guessed. Returns usd 0 (not null) when all token counts are missing/zero.
 * @param {object} opts
 * @param {number} [opts.promptTokens] - Uncached input token count.
 * @param {number} [opts.completionTokens] - Output token count.
 * @param {number} [opts.cacheReadTokens] - Input tokens served from the prompt cache.
 * @param {number} [opts.cacheWriteTokens] - Input tokens written to the prompt cache.
 * @param {string} [opts.model] - Claude tier name; defaults to defaultClaudeModel().
 * @returns {{usd: number, guessed: boolean, model: string}}
 */
function estimateApiCostDetail({
  promptTokens = 0,
  completionTokens = 0,
  cacheReadTokens = 0,
  cacheWriteTokens = 0,
  model,
} = {}) {
  const { key, guessed } = resolveModel(model);
  const prompt = promptTokens || 0;
  const cacheRead = cacheReadTokens || 0;
  const cacheWrite = cacheWriteTokens || 0;
  const rates = ratesFor(key, prompt + cacheRead + cacheWrite);
  const cost = (tokens, rate) => (tokens / 1_000_000) * rate;
  const usd =
    cost(prompt, rates.input) +
    cost(cacheRead, rates.input * CACHE_READ_MULTIPLIER) +
    cost(cacheWrite, rates.input * CACHE_WRITE_MULTIPLIER) +
    cost(completionTokens || 0, rates.output);
  return { usd, guessed, model: key };
}

/**
 * Same as estimateApiCostDetail, returning only the USD number.
 * @returns {number}
 */
function estimateApiCostUsd(opts = {}) {
  return estimateApiCostDetail(opts).usd;
}

module.exports = {
  estimateApiCostUsd,
  estimateApiCostDetail,
  defaultClaudeModel,
  normalizeModelName,
  PRICING_PER_MILLION_TOKENS,
};
