'use strict';

// A push the remote REFUSED because the branch there has other history (non-fast-forward, "fetch first"). Pushing the same branch again can never succeed, so apply must not keep it as
// "push pending" (that state is pushed again on every pass, for a remote that is only briefly unreachable). It is a person's decision: the remote branch of that name is deleted or renamed,
// then the record is confirmed. The commit stays on the local branch. A network or server failure keeps the old behaviour (kept branch, retried).

const NON_FAST_FORWARD = /non-fast-forward|fetch first|the tip of your current branch is behind|updates were rejected because/i;

function messageOf(err) {
  return String((err && err.message) || err || '');
}

function isNonFastForward(err) {
  return NON_FAST_FORWARD.test(messageOf(err));
}

// -> the apply result for a push that failed. `lead` is the start of the reason, as before ("push failed after commit succeeded (kept local, not rolled back)").
function pushFailureResult(branch, err, lead) {
  const msg = messageOf(err);
  if (!isNonFastForward(err)) return { succeeded: false, pushPending: true, branch, reason: `${lead}: ${msg}` };
  return {
    succeeded: false,
    needsConfirmation: true,
    pushRejected: true,
    branch,
    reason: `push rejected as non-fast-forward: the remote branch ${branch} has other history, so pushing it again cannot succeed. The commit is kept on the local branch ${branch}. Delete or rename the remote branch, then confirm this record to apply again. (${msg})`,
  };
}

module.exports = { isNonFastForward, pushFailureResult };
