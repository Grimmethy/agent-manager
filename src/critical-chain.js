// Helpers for following 'replaced-by' link chains between task records.
//
// replacedById(record) -> taskId string or null
//   The taskId of the first links entry whose kind is 'replaced-by', or null
//   when the record is not an object, has no links array, or has no such entry.
//
// resolveChainEnd(startId, loadRecord, isFinished) -> { status, openId }
//   Follows 'replaced-by' links from startId. loadRecord(id) returns the record or
//   a falsy value; isFinished(record) returns true when that record is finished.
//   Statuses:
//     'finished' -- the chain ends in a finished record. openId is null.
//     'open'     -- an unfinished record has no replaced-by link. openId is its id.
//     'loop'     -- the walk revisits an id. openId is the revisited id.
//     'missing'  -- a link points at an absent record. openId is that id.
//   For every status other than 'finished', openId is the id where the walk stopped.
//
// Pure in-memory logic: no file or network access. loadRecord and isFinished are
// called synchronously.

function replacedById(record) {
  if (!record || typeof record !== 'object' || !Array.isArray(record.links)) return null;
  for (const l of record.links) {
    if (l && l.kind === 'replaced-by' && typeof l.taskId === 'string') return l.taskId;
  }
  return null;
}

function resolveChainEnd(startId, loadRecord, isFinished) {
  const visited = new Set();
  let id = startId;
  for (;;) {
    if (visited.has(id)) return { status: 'loop', openId: id };
    visited.add(id);
    const rec = loadRecord(id);
    if (!rec) return { status: 'missing', openId: id };
    if (isFinished(rec)) return { status: 'finished', openId: null };
    const next = replacedById(rec);
    if (next === null) return { status: 'open', openId: id };
    id = next;
  }
}

module.exports = { replacedById, resolveChainEnd };
