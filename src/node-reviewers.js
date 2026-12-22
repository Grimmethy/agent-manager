// 4a node reviewers: three Haiku votes for a node's review stage.
// Thin wrapper over claude-client.js majorityVote(); it adds no voting loop of its own.
const { majorityVote } = require('./claude-client');
const { consumerFor } = require('./usage-headers.js');

async function nodeReview({ prompt, classify, taskId, stage, model, effort, timeoutMs, callFn }) {
  if (typeof classify !== 'function') throw new Error('nodeReview: classify is required');
  return majorityVote({
    prompt,
    classify,
    n: 3,
    minAgreeing: 2,
    model,
    effort,
    timeoutMs,
    taskId,
    stage,
    consumer: consumerFor('review'),
    callFn,
  });
}

module.exports = { nodeReview };
