'use strict';

const { getGroundingSource } = require('./get-grounding-source.js');

function resolveGroundingSource(task) {
  const source = getGroundingSource(task);
  return {
    source: source || '',
    kind: task.domain,
    id: task.id,
  };
}

module.exports = { resolveGroundingSource };
