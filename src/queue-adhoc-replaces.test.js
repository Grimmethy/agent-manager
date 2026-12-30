'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)
// replaces (FF-2 piece 2): a CLI filing whose replaces id exists only under done/ is accepted and written under `replaces`.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { queueAdhocTask } = require('./queue-adhoc-task.js');

test('queueAdhocTask: a replaces id that exists only in done/ is accepted and written under replaces', () => {
  const pipelineDir = fs.mkdtempSync(path.join(os.tmpdir(), 'replaces-done-'));
  const domainsPath = path.join(pipelineDir, 'task-domains.json');
  fs.writeFileSync(domainsPath, JSON.stringify({ adhoc: {} }) + '\n');
  fs.mkdirSync(path.join(pipelineDir, 'done'), { recursive: true });
  fs.writeFileSync(path.join(pipelineDir, 'done', 'DONE-ONLY-1.json'), JSON.stringify({ id: 'DONE-ONLY-1' }));

  const { record, filePath } = queueAdhocTask(
    { title: 'Replacement', promptContext: { text: 'x', source: 'test' }, domain: 'adhoc', replaces: ['DONE-ONLY-1'] },
    { pipelineDir, domainsPath },
  );

  assert.deepEqual(record.replaces, ['DONE-ONLY-1']);
  const onDisk = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  assert.deepEqual(onDisk.replaces, ['DONE-ONLY-1']);
});
