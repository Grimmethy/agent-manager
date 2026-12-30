'use strict';

// voter-requirements.js -- pure check of voters against required capabilities.
// checkVoters(voters, required) returns [{ id, status }] in input order, where status is
// 'pass', 'fail', or 'unverified'. Rules, applied per voter:
//   a. any required field that is null on the voter -> 'unverified' (checked first)
//   b. required.reasoning true but voter.reasoning not true, or a required input
//      modality missing from voter.inputModalities -> 'fail'
//   c. required.contextLength set and voter.contextLength missing or below it -> 'fail'
//   d. otherwise 'pass'
// No I/O, no filesystem, no git, and the inputs are never mutated.

const REQUIRED_FIELDS = ['reasoning', 'inputModalities', 'contextLength'];

function statusOf(voter, req) {
  const requiredKeys = REQUIRED_FIELDS.filter((k) => req[k] !== undefined && req[k] !== null);
  if (requiredKeys.some((k) => voter[k] === null)) return 'unverified';

  if (req.reasoning === true && voter.reasoning !== true) return 'fail';

  if (Array.isArray(req.inputModalities) && req.inputModalities.length > 0) {
    const have = Array.isArray(voter.inputModalities) ? voter.inputModalities : [];
    if (req.inputModalities.some((m) => !have.includes(m))) return 'fail';
  }

  if (typeof req.contextLength === 'number') {
    if (typeof voter.contextLength !== 'number' || voter.contextLength < req.contextLength) return 'fail';
  }

  return 'pass';
}

function checkVoters(voters, required) {
  const req = required || {};
  const list = Array.isArray(voters) ? voters : [];
  return list.map((voter) => {
    const v = voter || {};
    return { id: v.id, status: statusOf(v, req) };
  });
}

module.exports = { checkVoters };
