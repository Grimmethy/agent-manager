'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { withContractNames } = require('./decompose-contract-names.js');

const CONTRACT = 'SHARED CONTRACT\nsubtask 0 defines cropFilter, saveCrop and loadCrop.\nsubtask 1 defines loadPreset, savePreset.';

test('step 0 whose text names none of cropFilter, saveCrop, loadCrop gets all three appended', () => {
  const steps = [{ title: 'crop', rawText: 'Build the crop module in src/crop.js.' }, { title: 'presets', rawText: 'loadPreset and savePreset in src/presets.js.' }];
  const { subtasks } = withContractNames(CONTRACT, steps);
  for (const n of ['cropFilter', 'saveCrop', 'loadCrop']) {
    assert.ok(subtasks[0].rawText.includes(n), `step 0 text should contain ${n}`);
  }
});

test('step whose text already names every defined name is unchanged', () => {
  const raw = 'Build cropFilter, saveCrop and loadCrop in src/crop.js.';
  const steps = [{ title: 'crop', rawText: raw }, { title: 'presets', rawText: 'loadPreset and savePreset.' }];
  const { subtasks, findings } = withContractNames(CONTRACT, steps);
  assert.equal(subtasks[0].rawText, raw);
  assert.deepEqual(findings, []);
});

test('contract name whose subtask index has no step is a finding and is added to no step', () => {
  const steps = [{ title: 'crop', rawText: 'Build cropFilter, saveCrop and loadCrop.' }];
  const { subtasks, findings } = withContractNames(CONTRACT, steps);
  assert.deepEqual(findings.map((f) => f.name), ['loadPreset', 'savePreset']);
  assert.equal(subtasks.length, 1);
  assert.ok(!subtasks[0].rawText.includes('loadPreset'));
});

test('input steps are not mutated', () => {
  const steps = [{ title: 'crop', rawText: 'Build the crop module.' }];
  withContractNames(CONTRACT, steps);
  assert.equal(steps[0].rawText, 'Build the crop module.');
});
