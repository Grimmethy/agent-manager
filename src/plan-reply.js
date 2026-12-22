'use strict';

// What the plan pass tells the planner about the shape of its reply.
//
// 2026-12-21 (first-pass group 'missing Principles section', 30 builds): the plan call has no tools, but the orient pass before it does, and a local
// model often answered the plan call with "Let me read the files first..." or tool-call markup and stopped there. The thin re-roll and the principles
// send-back then repeated the same prompt and never said what was wrong, so the same stub came back. Recorded local-lane plan passes left
// unfinished: 121 of 529; cloud: 5 of 867.

// In the plan prompt itself, so the first reply is a plan.
const ONE_REPLY_RULE = 'This is ONE reply and you have no tools in it: you cannot read files, search or run commands, and nothing you say you will do next happens. '
  + 'Do not announce that you will read or explore, and do not write tool calls. Write the whole plan now from the content in this prompt; where you need '
  + "a fact it does not show, write 'assuming X - verify' in the step (the implement pass has tools).";

// Appended when a reply was asked for again because it was not a plan.
const NOT_A_PLAN_NOTE = `Your previous reply to this was not a finished plan. ${ONE_REPLY_RULE} Answer with the plan itself: numbered steps, then the CRITERIA: block.`;

module.exports = { ONE_REPLY_RULE, NOT_A_PLAN_NOTE };
