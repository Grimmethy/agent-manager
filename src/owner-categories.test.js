'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// The owner's matters: one list of names (owner-categories.json), one pattern each, and what the chat-answer label says with it. Scratch folders only.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const names = require('./owner-categories.json');
const triage = require('./needs-clarification-triage.js');
const { answerNeedsClarification, answerReachLine } = require('./chat-task-requeue.js');
const { adhocDiffSubstanceProblem } = require('./adhoc-diff-sanity.js');

const deleteDiff = 'diff --git a/src/core.js b/src/core.js\ndeleted file mode 100644\nindex 1..0\n--- a/src/core.js\n+++ /dev/null\n@@ -1 +0,0 @@\n-x\n';

async function answered(rawText, answer) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owner-cat-'));
  for (const s of ['needs-clarification', 'adhoc']) fs.mkdirSync(path.join(dir, 'queue', s), { recursive: true });
  fs.writeFileSync(path.join(dir, 'queue', 'needs-clarification', 't1.json'), JSON.stringify({ id: 't1', source: 'manual', domain: 'adhoc', promptContext: { rawText }, history: [] }));
  await answerNeedsClarification(dir, 't1', answer);
  return JSON.parse(fs.readFileSync(path.join(dir, 'queue', 'adhoc', 't1.json'), 'utf8'));
}

test('owner categories: every name has its pattern and no pattern is without a name', () => {
  assert.deepEqual(Object.keys(triage.OWNER_CATEGORY_PATTERNS), names);
  const exported = ['MONEY_RE', 'PUBLIC_POST_RE', 'DELETE_RE', 'PERMISSION_RE', 'PRIVATE_DATA_RE', 'PRODUCT_CHOICE_RE', 'LOOSEN_CHECK_RE'].map((k) => triage[k]);
  assert.deepEqual(Object.values(triage.OWNER_CATEGORY_PATTERNS), exported);
});

test('chat answer label: says it is not the owner\'s approval and what it is good for, with the names from the list', async () => {
  const text = (await answered('ask', 'go with option B')).promptContext.rawText;
  assert.match(text, /is not the owner's approval\):\nWhat this answer is good for: a technical answer \(scope inside the same repo, file list, design, wording, test form\) is part of the request, and where it differs from the older text the answer counts\. /);
  assert.ok(text.includes(`It is not enough for these owner matters: ${names.join(', ')}. For those, park the task for the owner.\ngo with option B\n`));
});

test('chat answer label: an unreadable list gives no line', (t) => {
  t.mock.method(console, 'error', () => {});
  assert.equal(answerReachLine(path.join(os.tmpdir(), 'no-such-owner-categories.json')), '');
});

test('chat answer label: its own words do not make a file deletion requested', async () => {
  const task = await answered('Add a health-check endpoint to python/dashboard/app.py.', 'go with option B');
  assert.equal(adhocDiffSubstanceProblem(task, deleteDiff).code, 'unrequested-delete');
});
