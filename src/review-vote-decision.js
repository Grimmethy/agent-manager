'use strict';

// The vote and the decision of runReview (roadmap step 1, piece P6.5b): wait for a free local model, build the verdict prompt, take the 3-vote majority
// and turn it into an approved or blocked review result. Moved out of review-task.js unchanged; the four helpers that still live in review-task.js
// (waitForLocalAvailability, buildVerdictPrompt, classifyVote, decideInconclusiveOutcome) are handed in through the ctx so this module never requires it.

const fs = require('node:fs');
const path = require('node:path');
const { appendHistoryEvent } = require('./task-history.js');
const { resolveSourceName } = require('./task-source-registry.js');
const { REVIEW_VOTE_FORMAT, categoryOfVotes, tagReason } = require('./review-reject-category.js');
const { applyClaimVerification, testTextsFor } = require('./review-claim-verdict.js');
const { parseAbsenceClaim, lookupName, formatHistoryLine } = require('./review-claim-lookup.js');

// The reason one REJECT vote gave. Votes answer in JSON ({"verdict":"REJECT","reasoning":"..."}, VOTE_FORMAT in local-client.js); older and hand-written
// votes use the plain form "REJECT: reason". Returns '' when the vote gave no reason. Trimmed to a readable length per vote.
const MAX_VOTE_REASON_CHARS = 2000;
function rejectReason(response) {
  const text = typeof response === 'string' ? response : '';
  let reason = '';
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed.reasoning === 'string') reason = parsed.reasoning;
  } catch (_) {
    const m = text.match(/REJECT:\s*(.+)/);
    if (m) reason = m[1];
  }
  reason = reason.replace(/\s+/g, ' ').trim();
  return reason.length > MAX_VOTE_REASON_CHARS ? `${reason.slice(0, MAX_VOTE_REASON_CHARS - 3)}...` : reason;
}

// ctx: { task, factCheck, groundingText, factCheckVerdict, instancesDir, resolvedMajorityVote, recordModelOutcome,
//        waitForLocalAvailability, buildVerdictPrompt, classifyVote, decideInconclusiveOutcome }
async function runVoteAndDecide(ctx) {
  const { task, factCheck, groundingText, factCheckVerdict, instancesDir, resolvedMajorityVote, recordModelOutcome,
    waitForLocalAvailability, buildVerdictPrompt, classifyVote, decideInconclusiveOutcome } = ctx;
  await waitForLocalAvailability(instancesDir);

  const verdictPrompt = buildVerdictPrompt(task, factCheck, groundingText);
  // REJECT votes that withdraw their objection or falsely call a declared name undefined are not counted (src/review-vote-discount.js).
  // absence-claim lookups of this review run (src/review-claim-lookup.js): one history line each; a repeat of a found claim is read from these
  const absenceHistory = [];
  const voteOpts = { diffText: typeof task.rawDiff === 'string' && task.rawDiff ? task.rawDiff : String(task.implementResponse || ''), discounted: [], repoRoot: ctx.repoRootForCheck, history: absenceHistory,
    // a "file does not exist" claim is checked against the repo under review (absolute paths as they are, relative ones under the repo root)
    fileExists: (p) => {
      if (!p) return false;
      if (path.isAbsolute(p)) return fs.existsSync(p);
      return Boolean(ctx.repoRootForCheck) && fs.existsSync(path.join(ctx.repoRootForCheck, p));
    },
    // a split draft has no code by design: a REJECT whose only objection is that is not counted (split-no-code in src/review-vote-discount.js)
    isSplit: task.adhocResolution === 'decompose' };
  // minAgreeing: 2 of 3 -- a genuine majority, matching majorityVote()'s own documented
  // default and intent (an ABSOLUTE count of agreeing real votes, guarding against e.g. 1
  // real + 2 degenerate votes looking like a confident 1-0 consensus -- see that function's
  // comment). This was 3 (i.e. requiring full unanimity from 3 independent, temperature-0.2
  // but still stochastic votes) -- confirmed live 2026-08-16: 23 of 181 blocked tasks,
  // the second-largest group in queue/blocked/, were real 2-1 splits (both real REJECT-
  // majority AND, invisibly, any real APPROVE-majority) discarded as "no confident
  // majority" purely because one of three votes dissented, not because the verdict was
  // actually unclear.
  const voteResult = await resolvedMajorityVote({
    prompt: verdictPrompt,
    classify: classifyVote(['APPROVE', 'REJECT'], 20, voteOpts),
    n: 3,
    minAgreeing: 2,
    format: REVIEW_VOTE_FORMAT,
    temperature: 0.2,
    source: task.source,
    taskId: task.id,
    stage: 'review-vote', // HUB0280-02: local-client.js call() records these votes in model_calls
  });

  // 2026-08-24, Grimmethy: "are there any efficiency buffs you can think of" -- voteErrors
  // (added alongside majorityVote()'s own per-vote resilience fix, commit 0ac54b9) was
  // computed but never actually read anywhere -- real diagnostic signal (which votes
  // hard-failed, and why) silently discarded on every single review, exactly the kind of
  // "why did this take 3x longer than expected" trail that took hours of manual log
  // archaeology to reconstruct by hand earlier tonight. Surfaced into both voteSummary
  // (so it's visible in the task's own history without opening the raw field) and a new
  // task.voteErrors (so it's queryable structured data, same convention task.localVotes
  // already uses for the real vote responses).
  const voteErrorSuffix = voteResult.voteErrors && voteResult.voteErrors.length > 0
    ? `, ${voteResult.voteErrors.length} vote(s) hard-failed`
    : '';
  const excludedCount = Array.isArray(voteResult.excludedVotes) ? voteResult.excludedVotes.length : 0;
  const excludedSuffix = excludedCount > 0 ? `, ${excludedCount} vote(s) excluded by the capability check` : '';
  const discountedSuffix = voteOpts.discounted.length ? `, ${voteOpts.discounted.length} REJECT vote(s) not counted (${voteOpts.discounted.join('; ')})` : '';
  const voteSummary = `votes: ${voteResult.realVoteCount}/${voteResult.requestedVotes} real${voteErrorSuffix}${excludedSuffix}${discountedSuffix}`;

  // claim-contradicts-output (src/review-claim-verdict.js): a REJECT that names a test which passes on the finished diff does not count. One new vote is
  // taken when no REJECT is left. Only the finished-diff run decides here; a failed, inconclusive or absent run changes nothing.
  if (voteResult.verdict === 'REJECT' && task.executedVerification) {
    const testTexts = testTextsFor(task.executedVerification, ctx.repoRootForCheck, task.rawDiff);
    const claimCheck = applyClaimVerification({ votes: voteResult.votes, executedVerification: task.executedVerification, testTexts });
    if (claimCheck.dropped.length) {
      for (const d of claimCheck.dropped) {
        appendHistoryEvent(task, 'advisory', `claim-contradicts-output dropped: ${d.by} passes on the finished diff -- ${d.reason}`.slice(0, 600));
      }
      voteResult.votes = claimCheck.votes;
      if (claimCheck.needNewVote) {
        // The new vote is asked the same question, so it is told which covering tests the dropped REJECTs named and that they PASSED on the finished diff.
        const droppedBy = [...new Set(claimCheck.dropped.map((d) => d.by))];
        const newVotePrompt = `Note before the question: the test(s) ${droppedBy.map((t) => `"${t}"`).join(', ')} named by the REJECT votes already set aside were run on the finished diff and PASSED. Output in the grounding that shows them failing comes from the code before this change, not from the finished diff.\n\n${verdictPrompt}`;
        const extra = await resolvedMajorityVote({ prompt: newVotePrompt, classify: classifyVote(['APPROVE', 'REJECT'], 20, voteOpts), n: 1, minAgreeing: 1,
          format: REVIEW_VOTE_FORMAT, temperature: 0.2, source: task.source, taskId: task.id, stage: 'review-vote' });
        if (extra.realVoteCount > 0) {
          // The new vote goes through the same claim check as the first ones. A claim drop again is not a verdict: review-inconclusive keeps the task in review.
          const second = applyClaimVerification({ votes: extra.votes, executedVerification: task.executedVerification, testTexts });
          for (const d of second.dropped) {
            appendHistoryEvent(task, 'advisory', `claim-contradicts-output dropped: ${d.by} passes on the finished diff -- ${d.reason}`.slice(0, 600));
          }
          if (second.dropped.length) {
            throw new Error(`review-inconclusive: the new vote after the drop repeated a claim the finished diff contradicts (${second.dropped.map((d) => d.by).join(', ')}) (${voteSummary}) -- reviewer fault, retry`);
          }
          voteResult.votes = [...voteResult.votes, ...second.votes];
          const anyReject = voteResult.votes.some((v) => !!v && v.verdict === 'REJECT');
          voteResult.verdict = !anyReject && extra.verdict === 'APPROVE' ? 'APPROVE' : 'REJECT';
          voteResult.confident = true;
          appendHistoryEvent(task, 'advisory', `claim-contradicts-output: one new vote taken after the drop -- ${extra.verdict || 'no verdict'}`);
        } else {
          appendHistoryEvent(task, 'advisory', 'claim-contradicts-output: new vote could not run -- verdict stays reject');
        }
      }
    }
  }

  // absence-claim (src/review-claim-lookup.js, read by src/review-vote-discount.js): a REJECT that says a named function, class, method or constant has no such
  // thing in a file is looked up in that file (on disk, plus the lines the diff adds). A declaration found there drops the REJECT and takes exactly one new vote,
  // whose prompt names the file, line and declaration before the question. A repeat of an already found claim ends the review as review-inconclusive (the task
  // stays in review). A claim that stands is counted as it is, with no new vote. Every lookup writes one history line.
  const absenceRecord = (votes, discounted, from) => {
    const found = [];
    const repeats = [];
    for (const why of discounted.slice(from)) {
      const d = /^declaration-found: (\S+) (\S+):(\d+) \((\w+)\)/.exec(why);
      const r = /^repeat-claim: (\S+) in (\S+) was already found \((\w+) at line (\d+)\)/.exec(why);
      if (!d && !r) continue;
      const hit = d ? { name: d[1], file: d[2], line: Number(d[3]), kind: d[4] } : { name: r[1], file: r[2], line: Number(r[4]), kind: r[3] };
      (d ? found : repeats).push(hit);
      const line = formatHistoryLine({ name: hit.name, file: hit.file, status: 'found', line: hit.line, kind: hit.kind });
      absenceHistory.push(line);
      appendHistoryEvent(task, 'advisory', line.slice(0, 600));
    }
    for (const v of votes) {
      if (!v || v.verdict !== 'REJECT' || typeof v.response !== 'string') continue;
      const claim = parseAbsenceClaim(v.response);
      if (!claim || !claim.name || !claim.file) continue;
      const looked = lookupName({ name: claim.name, file: claim.file, repoRoot: ctx.repoRootForCheck, diff: voteOpts.diffText });
      const line = formatHistoryLine({ name: claim.name, file: claim.file, status: looked.status, line: looked.line, kind: looked.kind });
      absenceHistory.push(line);
      appendHistoryEvent(task, 'advisory', line.slice(0, 600));
    }
    return { found, repeats };
  };
  const firstLookups = absenceRecord(voteResult.votes, voteOpts.discounted, 0);
  if (firstLookups.repeats.length) {
    throw new Error(`review-inconclusive: a REJECT repeated a claim already found (${firstLookups.repeats.map((h) => `${h.name} in ${h.file}`).join('; ')}) (${voteSummary}) -- reviewer fault, retry`);
  }
  if (firstLookups.found.length) {
    const declared = firstLookups.found[0];
    const before = voteOpts.discounted.length;
    const absenceNote = `Note before the question: the REJECT that says ${declared.name} has no such thing in ${declared.file} was set aside: ${declared.file} line ${declared.line} declares ${declared.name} (${declared.kind}).\n\n`;
    const extra = await resolvedMajorityVote({ prompt: absenceNote + verdictPrompt, classify: classifyVote(['APPROVE', 'REJECT'], 20, voteOpts), n: 1, minAgreeing: 1,
      format: REVIEW_VOTE_FORMAT, temperature: 0.2, source: task.source, taskId: task.id, stage: 'review-vote' });
    const secondLookups = absenceRecord(extra.votes || [], voteOpts.discounted, before);
    if (secondLookups.repeats.length || secondLookups.found.length) {
      throw new Error(`review-inconclusive: the new vote after an absence claim again named an absence claim (${voteSummary}) -- reviewer fault, retry`);
    }
    voteResult.votes = [...voteResult.votes, ...(extra.votes || [])];
    const approveN = voteResult.votes.filter((v) => !!v && v.verdict === 'APPROVE').length;
    const rejectN = voteResult.votes.filter((v) => !!v && v.verdict === 'REJECT').length;
    voteResult.realVoteCount = approveN + rejectN;
    voteResult.verdict = approveN >= 2 && approveN > rejectN ? 'APPROVE' : rejectN >= 2 && rejectN > approveN ? 'REJECT' : null;
    voteResult.confident = voteResult.verdict !== null;
    appendHistoryEvent(task, 'advisory', `absence-claim: one new vote taken after the declaration was found (${extra.realVoteCount || 0} counted)`);
  }

  // 2026-12-07: zero counted votes means no reviewer read the change. That is a reviewer fault, never an approval and never a
  // content block: throw a 'review-inconclusive' error so review-runner.sh treats it like an infra failure (the task stays in
  // review/ for another round, bounded by its infra-requeue limit) instead of the adhoc pass-through approving it unread.
  // 2026-12-21 (OOM-kill restart loop): a vote that failed because the local model could not be loaded (the arbiter held the load, or the
  // server was killed under it -- src/model-resident.js ModelUnavailableError) is not a reviewer's opinion. Without a confident majority
  // among the counted votes, the change was not reviewed: throw review-inconclusive with that reason so review-runner.sh keeps the task
  // in review/ instead of blocking it (or passing an adhoc task through) as if the work were wrong.
  const unavailable = (voteResult.voteErrors || []).map(String).filter((m) => /model unavailable|process has terminated: signal: killed/i.test(m));
  if (unavailable.length && (!voteResult.realVoteCount || !voteResult.confident || !voteResult.verdict)) {
    throw new Error(`review-inconclusive: model unavailable, not reviewed: ${unavailable[0].replace(/^model unavailable:\s*/i, '')} (${voteSummary})`);
  }

  if (!voteResult.realVoteCount) {
    throw new Error(`review-inconclusive: no vote was counted (${voteSummary}) -- reviewer fault, the change was not read; retry`);
  }

  if (!voteResult.confident || !voteResult.verdict) {
    // brain-dump bd-1788725054994: Tasks 13/18/20/24 were requeued solely on 3/3
    // inconclusive votes, costing tokens without changing task complexity. An adhoc
    // task passes through with a caveat instead of blocking.
    const _sourceName = resolveSourceName(task);
    const _inconclusiveDecision = decideInconclusiveOutcome(_sourceName, voteResult);
    if (_inconclusiveDecision.passThrough) {
      task.reviewCaveat = 'inconclusive-votes';
      task.reviewedAt = new Date().toISOString();
      task.reviewProvider = 'local';
      task.localVotes = voteResult.votes;
      task.voteErrors = voteResult.voteErrors;
      recordModelOutcome({ callId: task.abCallId, outcome: 'approved', outcomeStage: 'review', outcomeReason: `pass-with-caveat: inconclusive votes on adhoc source (${_sourceName})` });
      appendHistoryEvent(task, 'approved', `pass-with-caveat: inconclusive votes (${voteSummary}), adhoc pass-through`);
      return { succeeded: true, verdict: 'approved', factCheckVerdict };
    }
    const reason = `Local-model review inconclusive, no confident majority (${voteSummary})`;
    task.reviewProvider = 'local';
    task.localVotes = voteResult.votes;
    task.voteErrors = voteResult.voteErrors;
    recordModelOutcome({ callId: task.abCallId, outcome: 'rejected', outcomeStage: 'review', outcomeReason: reason });
    appendHistoryEvent(task, 'blocked', reason);
    return { succeeded: true, verdict: 'blocked', blockedReason: reason, blockedStage: 'review', factCheckVerdict };
  }

  if (voteResult.verdict === 'APPROVE') {
    const sampleVote = voteResult.votes.find((v) => v.verdict === 'APPROVE');
    task.reviewedAt = new Date().toISOString();
    task.reviewProvider = 'local';
    task.localVerdict = `Confident majority APPROVE (${voteSummary})\n\n${sampleVote ? sampleVote.response : ''}`;
    task.localVotes = voteResult.votes;
    task.voteErrors = voteResult.voteErrors;
    recordModelOutcome({ callId: task.abCallId, outcome: 'approved', outcomeStage: 'review', outcomeReason: null });
    appendHistoryEvent(task, 'approved', voteSummary);
    return { succeeded: true, verdict: 'approved', factCheckVerdict };
  }

  // Every rejecting vote's own reason goes into the blocked reason, because it becomes priorRejectionFeedback and tells the redraft what to fix.
  const reasons = voteResult.votes.filter((v) => v.verdict === 'REJECT').map((v) => rejectReason(v.response)).filter(Boolean);
  // The category the REJECT votes gave goes in front (feature: Review rejects carry a category); a reply with no category field leaves the text as it was.
  const reason = tagReason(reasons.length ? [...new Set(reasons)].join('; ') : `REJECT (${voteSummary})`, categoryOfVotes(voteResult.votes));
  task.reviewProvider = 'local';
  task.localVotes = voteResult.votes;
  task.voteErrors = voteResult.voteErrors;
  recordModelOutcome({ callId: task.abCallId, outcome: 'rejected', outcomeStage: 'review', outcomeReason: reason });
  appendHistoryEvent(task, 'blocked', reason);
  return { succeeded: true, verdict: 'blocked', blockedReason: reason, blockedStage: 'review', blockedReasons: [...new Set(reasons)], factCheckVerdict };
}

module.exports = { runVoteAndDecide, rejectReason };
