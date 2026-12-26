// Work units written by the plan stage (plan-split-patterns FF-2). A planner that judges a task too large for one focused pass writes a
// UNITS block; the preliminary size check then files those units as the split, with no second model call.
//
// A unit may carry a `Covers:` line (numbers of the parent's acceptance lines it must meet, or `none`): parsed to unit.covers; absent in older plans.
//
// Returns null unless the block is complete and consistent, so the caller keeps the model-run size check: no END UNITS line (a truncated
// plan), fewer than two units, a unit with no Files line or no text, or a dependency on itself, a later unit or an unknown one.

function parsePlanUnits(plan, { title = '' } = {}) {
  const block = /^UNITS:[ \t]*\n([\s\S]*?)^END UNITS[ \t]*$/m.exec(String(plan || ''));
  if (!block) return null;
  const parts = block[1].split(/^UNIT (\d+):[ \t]*(.*)$/m);
  const units = [];
  for (let i = 1; i < parts.length; i += 3) {
    const number = Number(parts[i]);
    const unitTitle = parts[i + 1].trim();
    let body = parts[i + 2];
    const filesLine = /^Files:[ \t]*(.+)$/m.exec(body);
    const afterLine = /^After:[ \t]*(.+)$/m.exec(body);
    const coversLine = /^Covers:[ \t]*(.+)$/m.exec(body);
    const files = filesLine ? filesLine[1].split(',').map((f) => f.replace(/`/g, '').trim()).filter(Boolean) : [];
    body = body.replace(/^(Files|After|Covers):.*$/gm, '').trim();
    if (number !== units.length + 1 || !unitTitle || !files.length || !body) return null;
    const unit = { title: unitTitle, rawText: title ? `Part of: ${title}\n\n${body}` : body, files };
    const after = afterLine ? afterLine[1].trim().toLowerCase() : 'none';
    if (after !== 'none') {
      const dep = /^(?:unit )?(\d+)\.?$/.exec(after);
      if (!dep || Number(dep[1]) < 1 || Number(dep[1]) >= number) return null;
      unit.after = Number(dep[1]) - 1;
    }
    if (coversLine) {
      // `Covers: 1, 3` = the numbers of the parent task's acceptance lines this unit must meet where a person sees it; `Covers: none` = it owns no line.
      // A line that is neither makes the block incomplete, like a bad After line. No Covers line at all (an older plan) leaves `covers` unset.
      const said = coversLine[1].trim().toLowerCase().replace(/\.$/, '');
      const nums = said === 'none' ? [] : said.split(/\s*,\s*/).map((n) => (/^\d+$/.test(n) && Number(n) >= 1 ? Number(n) : null));
      if (nums.some((n) => n === null)) return null;
      unit.covers = [...new Set(nums)].sort((a, b) => a - b);
    }
    units.push(unit);
  }
  return units.length >= 2 ? units : null;
}

const PLAN_UNITS_LINES = [
  'UNITS (only when this work is too large for one focused pass to land): after your numbered steps, split it into units. If one pass can land it, write no UNITS block at all.',
  'Use exactly this shape, numbering from 1, and close the block with END UNITS:',
  'UNITS:',
  'UNIT 1: <title>',
  'Files: `<path>`, `<path>`',
  'After: none   (or the number of an EARLIER unit that must be merged first)',
  'Covers: 1, 3   (the numbers of the CRITERIA lines this unit must meet where a person sees it; "none" when it owns no line; every criterion must be covered by some unit)',
  '<self-contained text for a worker that sees only this unit: repo, what to change, the test to add, "Done when: ...">',
  'UNIT 2: <title>',
  '...',
  'END UNITS',
  'Order units: a new module with its test, then wiring, then routes, then UI. Keep each test in the same unit as its code; no unit that only runs or verifies. One repo per unit; write any fact needed from another repo into the unit. Together the units must cover every deliverable.',
  '',
];

module.exports = { parsePlanUnits, PLAN_UNITS_LINES };
