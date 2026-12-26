'use strict';

// Builds the post-op record for one finished feature. Pure and in-memory: it makes no model call and persists nothing.
// sources is an injected object of five getter functions, each called as getter(featureId):
//   triesPerPiece(featureId)  -> { [pieceId]: number of tries }
//   firstTryPasses(featureId) -> number of pieces that passed on their first try
//   stalls(featureId)         -> [{ durationMs, actor }], one entry per stall; actor is who stepped in
//   tokensByModel(featureId)  -> { [model]: number of tokens }
//   earlierFixes(featureId)   -> [{ id, count }], fixes that came before this record
// A getter that is missing, or returns no data (undefined, null, an empty array or an empty object), makes this throw, naming it.
// A numeric 0 is data.

const GETTERS = ['triesPerPiece', 'firstTryPasses', 'stalls', 'tokensByModel', 'earlierFixes'];

function hasNoData(value) {
  if (value === undefined || value === null) return true;
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === 'object') return Object.keys(value).length === 0;
  return false;
}

function buildPostOpRecord(featureId, sources) {
  if (!sources || typeof sources !== 'object') throw new Error('buildPostOpRecord: sources is required');
  for (const name of GETTERS) {
    if (typeof sources[name] !== 'function') throw new Error(`buildPostOpRecord: getter ${name} is missing or not a function`);
  }
  const data = {};
  for (const name of GETTERS) {
    const value = sources[name](featureId);
    if (hasNoData(value)) throw new Error(`buildPostOpRecord: getter ${name} returned no data for feature ${featureId}`);
    data[name] = value;
  }
  return { featureId, ...data };
}

module.exports = { buildPostOpRecord, GETTERS };
