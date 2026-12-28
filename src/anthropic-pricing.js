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
// Rates, $ per MILLION tokens, input/output. Source for every row: the Anthropic pricing
// page, https://platform.claude.com/docs/en/about-claude/pricing, read 2026-12-26.
//   Opus 5.0:        $5 / $25
//   Opus 5.5, 5.6:   $4 / $20
//   Sonnet 5.5, 5.6 and other Sonnet names: $2 / $10 (standard rate; the planned rise on
//                    2026-09-01 was cancelled).
//   Fable 5, 5.1:    $10 / $50
//   Fable 5.2:       $8 / $40
//   Haiku 5.5:       $0.10 / $0.50 for prompts up to 100,000 tokens;
//                    $0.50 / $2.50 above 100,000 tokens.
//
// Cache reads (rate multiplier on the input rate): 0.05x for Opus 5.5/5.6 and Sonnet 5.5/5.6;
// 0.025x for Fable 5.1/5.2; 0.1x for every other model, Haiku 5.5 included. Cache writes are
// 1.25x input (5-minute). Same page, read 2026-12-26.
//
// A name with no version (e.g. "claude-opus-5" or "claude-fable") uses the newest version of
// its family. A name with a version this table does not list uses the family's rate and the
// 0.1x cache multiplier.
//
// Treat this table as a maintained approximation, not a contractual rate.
const CACHE_WRITE_MULTIPLIER = 1.25;
const DEFAULT_CACHE_READ_MULTIPLIER = 0.1;

// Versioned rate rows per family, oldest first: the LAST key of each family is its newest version.
const VERSIONED_RATES = {
  opus: {
    '5.0': { input: 5, output: 25 },
    '5.5': { input: 4, output: 20 },
    '5.6': { input: 4, output: 20 },
  },
  sonnet: {
    '5.5': { input: 2, output: 10 },
    '5.6': { input: 2, output: 10 },
  },
  fable: {
    '5.0': { input: 10, output: 50 },
    '5.1': { input: 10, output: 50 },
    '5.2': { input: 8, output: 40 },
  },
};

// Cache-read multipliers per family and version. Versions not listed use DEFAULT_CACHE_READ_MULTIPLIER.
const CACHE_READ_MULTIPLIERS = {
  opus: { '5.5': 0.05, '5.6': 0.05 },
  sonnet: { '5.5': 0.05, '5.6': 0.05 },
  fable: { '5.1': 0.025, '5.2': 0.025 },
};

// Family rows: the fallback rate, equal to the newest version's rate. Haiku uses tiers only.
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
  fable: { input: 8, output: 40 },
};

// Same resolution claude-client.js/model-provider.js/adhoc-agentic-draft.js already use
// for "which Claude model would this pipeline actually pick" -- reused here so the
// hypothetical estimate reflects the SAME model this call would really route to.
function defaultClaudeModel() {
  return process.env.CLAUDE_MODEL || 'sonnet';
}

// Pulls "5.6" out of "claude-opus-5-6" for family "opus". A name with no minor number
// ("claude-opus-5") returns null, meaning no version was given.
function parseVersion(bare, family) {
  const m = bare.match(new RegExp(`${family}-(\\d+)(?:[-.](\\d+))?`));
  return m && m[2] !== undefined ? `${m[1]}.${m[2]}` : null;
}

// Resolves a model name to a table key. An unrecognized NAMED model falls back to the
// default model's rate and is flagged guessed=true. A missing model is not a guess: it
// is the pipeline default by definition.
function resolveModel(model) {
  const bare = (model || '').replace(/^claude:/, '').toLowerCase();
  for (const key of Object.keys(PRICING_PER_MILLION_TOKENS)) {
    if (bare.includes(key)) return { key, guessed: false, version: parseVersion(bare, key) };
  }
  return { key: defaultClaudeModel(), guessed: bare !== '', version: null };
}

function normalizeModelName(model) {
  return resolveModel(model).key;
}

function newestVersion(rows) {
  const keys = Object.keys(rows);
  return keys[keys.length - 1];
}

// Rate row for a family at a version. A missing or unlisted version uses the newest row.
function versionedRates(key, version) {
  const rows = VERSIONED_RATES[key];
  if (!rows) return null;
  return rows[version] || rows[newestVersion(rows)];
}

// Cache-read multiplier for a family at a version. No version: the newest listed multiplier.
// A named version that is not listed: the default 0.1x.
function cacheReadMultiplierFor(key, version) {
  const rows = CACHE_READ_MULTIPLIERS[key];
  if (!rows) return DEFAULT_CACHE_READ_MULTIPLIER;
  if (version === null) return rows[newestVersion(rows)];
  return rows[version] !== undefined ? rows[version] : DEFAULT_CACHE_READ_MULTIPLIER;
}

// Picks the rate row for a model at a given total prompt size. Tiered models use their
// tier; others use the versioned row (or the family row as fallback).
function ratesFor(key, totalPromptTokens, version) {
  const entry = PRICING_PER_MILLION_TOKENS[key];
  if (entry.tiers) return entry.tiers.find((t) => totalPromptTokens <= t.upToPromptTokens);
  return versionedRates(key, version) || entry;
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
  const { key, guessed, version } = resolveModel(model);
  const prompt = promptTokens || 0;
  const cacheRead = cacheReadTokens || 0;
  const cacheWrite = cacheWriteTokens || 0;
  const rates = ratesFor(key, prompt + cacheRead + cacheWrite, version);
  const cost = (tokens, rate) => (tokens / 1_000_000) * rate;
  const cacheReadRate = rates.input * cacheReadMultiplierFor(key, version);
  const usd =
    cost(prompt, rates.input) +
    cost(cacheRead, cacheReadRate) +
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
