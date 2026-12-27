// A failed model call on a question is held here, not passed up the chain as if it were a question.
// One open fault record exists per cause. A second failure with the same cause adds its question id to that record.
// The record is written only through deps.writeFriction(record). The writer keeps one record per cause (upsert by cause).
// Nothing here decides a question; it makes no decision call of its own, and no file is written directly.

// cause -> the question ids waiting on that cause, in the order they were held.
const openByCause = new Map();

function holdOnFault(q, cause, deps) {
  const id = q && typeof q.id === 'string' ? q.id : '';
  const why = typeof cause === 'string' ? cause.trim() : '';
  if (!id || !why) {
    console.error(`question-fault: cannot hold a question with no id or no cause (${id || 'no id'})`);
    return { held: false, reason: 'no id or no cause' };
  }
  const writer = deps && deps.writeFriction;
  if (typeof writer !== 'function') {
    console.error(`question-fault: no friction writer; ${id} stays held on cause: ${why}`);
    return { held: false, reason: 'no friction writer' };
  }
  const ids = openByCause.get(why) || [];
  if (!ids.includes(id)) ids.push(id);
  openByCause.set(why, ids);
  try {
    writer({ cause: why, reason: `model call failed; questions held until the cause clears`, ids: [...ids] });
  } catch (e) {
    console.error(`question-fault: friction writer threw; ${id} stays held on cause: ${why}: ${(e && e.message) || e}`);
    return { held: true, written: false, reason: 'writer threw' };
  }
  return { held: true, written: true, ids: [...ids] };
}

module.exports = { holdOnFault };
