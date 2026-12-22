'use strict';

// huggingface.js: adapter that queries the Hugging Face models API and maps results
// to the prior-art row contract.
//
// Endpoint: https://huggingface.co/api/models?search=<query>
// The API returns an array of model objects. Each model has:
//   - modelId: string identifier (e.g. "bert-base-uncased")
//   - likes: number of likes (used as stars)
//   - tags: array of strings, may include "license:<value>" entries
//   - pipeline_tag: task category
//   - author: namespace/author
//
// Stars are taken directly from the `likes` field.
// License is extracted from tags of the form "license:<value>" (e.g. "license:mit"),
// falling back to null when no license tag is present.
//
// The fetch function is injected so tests can stub it without touching the network.
// It must return a Response-like object (with `.json()` and `.status`) or reject with
// an Error on transport failure.
//
// A 429 (rate limit) or transport-level error (network failure) is treated as
// retryable so the prior-art-core pacing layer can back off and retry.

const TRANSPORT_CODES = new Set([
  'ECONNREFUSED',
  'ETIMEDOUT',
  'ECONNRESET',
  'ECONNABORTED',
  'ENOTFOUND',
  'EAI_AGAIN',
]);

const HF_MODELS_API = 'https://huggingface.co/api/models';

function extractLicense(tags) {
  if (!Array.isArray(tags)) return null;
  for (const tag of tags) {
    if (typeof tag !== 'string') continue;
    if (tag.startsWith('license:')) {
      return tag.slice('license:'.length) || null;
    }
  }
  return null;
}

function parseHfModelsOutput(data) {
  if (!Array.isArray(data)) {
    throw new Error('huggingface: unexpected response shape (expected array)');
  }
  return data.map((model) => {
    if (!model || typeof model !== 'object') return null;
    const modelId = model.modelId || null;
    const likes = typeof model.likes === 'number' ? model.likes : 0;
    const tags = Array.isArray(model.tags) ? model.tags : [];
    const license = extractLicense(tags);
    const pipelineTag = model.pipeline_tag || null;
    const author = model.author || null;
    const url = modelId ? `https://huggingface.co/${modelId}` : null;
    return {
      name: modelId,
      url,
      license,
      stars: likes,
      pipelineTag,
      author,
    };
  }).filter((row) => row !== null);
}

function isRetryable(err) {
  if (err === null || typeof err !== 'object') return false;
  if (err.status === 429 || err.statusCode === 429) return true;
  if (err.code && TRANSPORT_CODES.has(err.code)) return true;
  if (err.message && /rate limit/i.test(err.message)) return true;
  return false;
}

function wrapTransportError(err) {
  const wrapped = new Error(`huggingface search failed: ${err.message}`);
  wrapped.cause = err;
  return wrapped;
}

async function search(query, { fetch: fetchFn } = {}) {
  if (typeof fetchFn !== 'function') {
    throw new Error('huggingface adapter requires a fetch function to be injected');
  }
  const encoded = encodeURIComponent(query);
  const url = `${HF_MODELS_API}?search=${encoded}`;
  let response;
  try {
    response = await fetchFn(url);
  } catch (err) {
    throw wrapTransportError(err);
  }
  if (response.status === 429) {
    const err = new Error(`huggingface search rate limited: ${url}`);
    err.status = 429;
    throw err;
  }
  if (response.status >= 400) {
    const err = new Error(`huggingface search failed with status ${response.status}: ${url}`);
    err.status = response.status;
    throw err;
  }
  let data;
  try {
    data = await response.json();
  } catch (err) {
    throw wrapTransportError(err);
  }
  return parseHfModelsOutput(data);
}

module.exports = { search, parseHfModelsOutput, extractLicense, isRetryable };
