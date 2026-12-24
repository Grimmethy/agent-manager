'use strict';

// Shared renderer for the prior-attempt block shown to the plan prompt and the implement prompt.
// Rejections-only output is byte-identical to the two templates it replaces (plan: prompt-blocks.js,
// implement: agentic-draft-common.js). When task.priorCorrections holds a usable entry, the newest one
// (by `at`, then array position) is printed first under CURRENT INSTRUCTION FROM A PERSON.

const MODES = ['plan', 'implement'];

function newestCorrection(task) {
  const list = Array.isArray(task.priorCorrections) ? task.priorCorrections : [];
  let best = null;
  let bestTime = -Infinity;
  let bestIndex = -1;
  list.forEach((c, i) => {
    if (!c || typeof c.text !== 'string' || !c.text.trim()) return;
    const parsed = Date.parse(c.at);
    const time = Number.isNaN(parsed) ? -Infinity : parsed;
    if (best === null || time > bestTime || (time === bestTime && i > bestIndex)) {
      best = c.text.trim();
      bestTime = time;
      bestIndex = i;
    }
  });
  return best;
}

function planBlock(feedback, correction) {
  if (correction === null) {
    const lines = [
      '',
      `HARD CONSTRAINT: This task has been attempted ${feedback.length} time(s) before and rejected each time. You MUST NOT repeat any of the specific mistakes listed below. If a rejection reason states that a particular line, field, or piece of content already exists, you MUST NOT re-derive or restate that line -- do not produce it again. Read each entry below and ensure your new attempt genuinely avoids the stated mistake:`,
      '',
    ];
    feedback.forEach((reason, i) => lines.push(`${i + 1}. ${reason}`));
    lines.push('');
    return lines.join('\n');
  }
  const lines = ['', 'CURRENT INSTRUCTION FROM A PERSON:', correction];
  if (feedback.length > 0) {
    lines.push('', 'EARLIER REJECTIONS AND AUTOMATIC NOTES:');
    feedback.forEach((reason, i) => lines.push(`${i + 1}. ${reason}`));
  }
  lines.push('');
  return lines.join('\n');
}

function implementBlock(feedback, correction) {
  if (correction === null) {
    return [
      `HARD CONSTRAINT -- this task has been attempted ${feedback.length} time(s) and rejected each time. You MUST NOT repeat the same approach. Address each rejection below:`,
      ...feedback.map((r, i) => `  ${i + 1}. ${r}`),
      '',
    ].join('\n');
  }
  const lines = ['CURRENT INSTRUCTION FROM A PERSON:', correction];
  if (feedback.length > 0) {
    lines.push('', 'EARLIER REJECTIONS AND AUTOMATIC NOTES:');
    feedback.forEach((r, i) => lines.push(`  ${i + 1}. ${r}`));
  }
  lines.push('');
  return lines.join('\n');
}

function priorFeedbackBlock(task, mode) {
  if (!MODES.includes(mode)) throw new Error(`priorFeedbackBlock: unknown mode "${mode}"`);
  const t = task && typeof task === 'object' ? task : {};
  const feedback = Array.isArray(t.priorRejectionFeedback) ? t.priorRejectionFeedback : [];
  const correction = newestCorrection(t);
  if (feedback.length === 0 && correction === null) return '';
  return mode === 'plan' ? planBlock(feedback, correction) : implementBlock(feedback, correction);
}

module.exports = { priorFeedbackBlock, newestCorrection };
