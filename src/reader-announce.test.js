'use strict';
require('./test-tmp-cleanup');

// A build that asks for a second reader is announced by the apply step, before any verdict exists.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), 'reader-announce-'));
process.env.HOME = scratch();
process.env.AGENT_MANAGER_REPO_ROOT = scratch();
const news = path.join(process.env.HOME, '.local/state/agent-manager/chat-handoff/news');
fs.mkdirSync(path.dirname(news), { recursive: true });
const { announceReader } = require('./reader-announce.js');
const { applyTask } = require('./apply-task.js');

const SHA = 'a'.repeat(40);
const task = (rawText, serial) => ({ id: `adhoc-x-${serial}`, promptContext: { rawText } });
const notes = () => (fs.existsSync(news) ? fs.readdirSync(news).sort() : []);

test('a task that asks for a reader leaves a note, another task leaves none', () => {
  announceReader(task('Title\nDo the thing.', '1111111111111'), 'agent/adhoc-x-1111111111111', SHA);
  assert.deepStrictEqual(notes(), []);
  announceReader(task('Title\nHOLD AND SECOND READER: it changes a check.', '2222222222222'), 'agent/adhoc-x-2222222222222', SHA);
  assert.deepStrictEqual(notes(), ['reader-wanted-2222222222222-aaaaaaaa.md']);
  // A note that cannot be written is said in the apply log: the news folder is a plain file here.
  const kept = `${news}.kept`;
  fs.renameSync(news, kept);
  fs.writeFileSync(news, '');
  const said = [];
  const error = console.error;
  console.error = (...a) => said.push(a.join(' '));
  try { announceReader(task('Title\nHOLD AND SECOND READER: x.', '4444444444444'), 'agent/adhoc-x-4444444444444', SHA); } finally { console.error = error; }
  fs.rmSync(news);
  fs.renameSync(kept, news);
  assert.match(said.join('\n'), /reader note not (announced|written)/);
});

test('the apply step announces the branch it pushed', () => {
  const pushed = { ...task('Title\nHOLD AND SECOND READER: it changes a check.', '3333333333333'), pushPending: { branch: 'agent/adhoc-x-3333333333333' } };
  const gitRunner = { branchExists: () => true, push: () => {}, headSha: () => SHA };
  const r = applyTask(pushed, { repoRoot: process.env.AGENT_MANAGER_REPO_ROOT, pipelineDir: scratch(), gitRunner });
  assert.strictEqual(r.pushed, true);
  assert.ok(notes().includes('reader-wanted-3333333333333-aaaaaaaa.md'), notes().join());
  // The other push, after a fresh commit, needs a whole apply run to reach: its call is checked in the source.
  assert.match(fs.readFileSync(path.join(__dirname, 'apply-task.js'), 'utf8'), /announceReader\(task, branchName, /);
});
