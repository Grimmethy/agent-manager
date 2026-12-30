'use strict';

// Grill question kinds (FF-4). Each question is tagged with a kind when it is written, using
// deterministic keyword rules. Rules are checked in order and the never-auto kinds come first,
// so a question that mentions several things lands in the most conservative kind.
// A question that matches no rule falls back to 'design', which is never auto-decided.

const RULES = [
  ['money', /\b(price|pricing|cost|costs|budget|billing|invoice|payment|spend|usd|dollars?)\b|\$/i],
  ['deletion', /\b(delete|deletes|deletion|remove|removes|purge|erase|drop|wipe)\b/i],
  ['outward-facing', /\b(publish|publicly|public|announce|email|emails|tweet|external|customers?|release)\b/i],
  ['design', /\b(design|architecture|approach|trade-?offs?|should we)\b/i],
  ['test-command', /\b(test command|tests?|pytest|node --test|npm test|lint)\b/i],
  ['naming', /\b(name|names|naming|rename|called|titled)\b/i],
  ['scope', /\b(scope|include|exclude|defer)\b/i],
  ['facts-placement', /\b(where|location|path|placed|directory|folder|which file)\b/i],
];

const KINDS = ['facts-placement', 'scope', 'naming', 'test-command', 'design', 'money', 'deletion', 'outward-facing'];

const NEVER_AUTO = new Set(['design', 'money', 'deletion', 'outward-facing']);

function classifyQuestion(text) {
  if (typeof text !== 'string') return 'design';
  for (const [kind, re] of RULES) {
    if (re.test(text)) return kind;
  }
  return 'design';
}

module.exports = { KINDS, NEVER_AUTO, classifyQuestion };
