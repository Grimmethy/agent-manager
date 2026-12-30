'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { applyContractNames } = require('./decompose-structure-check.js');

const CONTRACT = 'SHARED CONTRACT\nsubtask 0 defines cropFilter, saveCrop and loadCrop.';

function draftWith(steps) {
  return 'RESOLUTION: decompose\n```json\n' + JSON.stringify(steps) + '\n```';
}

function stepsOf(response) {
  const m = /```json\s*([\s\S]*?)```/.exec(response);
  return JSON.parse(m[1]);
}

test('a step missing the names its contract subtask defines gets them in its text', () => {
  const task = { promptContext: { rawText: CONTRACT } };
  const resp = draftWith([{ title: 'preset', rawText: 'Build loadPreset, savePreset and applyControls.' }]);
  const out = applyContractNames(task, resp);
  const step0 = stepsOf(out.implementResponse)[0].rawText;
  assert.ok(step0.includes('cropFilter'));
  assert.ok(step0.includes('saveCrop'));
  assert.ok(step0.includes('loadCrop'));
  assert.deepEqual(out.findings, []);
});

test('a step that already names every defined name is returned unchanged', () => {
  const task = { promptContext: { rawText: CONTRACT } };
  const resp = draftWith([{ title: 'crop', rawText: 'Build cropFilter, saveCrop and loadCrop in one module.' }]);
  const out = applyContractNames(task, resp);
  assert.equal(out.implementResponse, resp);
  assert.deepEqual(out.findings, []);
});

test('a defined name with no step is a finding and is added to no step', () => {
  const task = { promptContext: { rawText: 'SHARED CONTRACT\nsubtask 3 defines dropName.' } };
  const resp = draftWith([{ title: 'only', rawText: 'Build the first thing.' }]);
  const out = applyContractNames(task, resp);
  assert.equal(out.findings.length, 1);
  assert.equal(out.findings[0].name, 'dropName');
  assert.ok(!out.implementResponse.includes('dropName'));
});
