'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildLoops, unknownStageIds, PIPELINE_STEPS } = require('../src/workflow-loop-types.js');

function makeStageNode(name) {
  return { id: 'stage:' + name, kind: 'stage', label: name };
}

function makePipelineGraph(extraNodes = []) {
  const stageNodes = PIPELINE_STEPS.map((s) => makeStageNode(s.name));
  const laneNode = { id: 'worker-1', kind: 'loop', label: 'worker-1', model: null };
  return {
    nodes: [...stageNodes, laneNode, ...extraNodes],
    edges: [],
  };
}

test('unknownStageIds returns sorted de-duplicated unknown stage ids', () => {
  const nodes = [
    { id: 'stage:orient', kind: 'stage' },
    { id: 'stage:plan', kind: 'stage' },
    { id: 'stage:unknown-1', kind: 'stage' },
    { id: 'stage:unknown-2', kind: 'stage' },
    { id: 'stage:unknown-1', kind: 'stage' },
    { id: 'worker-1', kind: 'loop' },
    { id: 42, kind: 'step' },
    null,
    'string',
    [],
  ];
  const result = unknownStageIds(nodes);
  assert.deepEqual(result, ['stage:unknown-1', 'stage:unknown-2']);
});

test('unknownStageIds returns [] for non-array input', () => {
  assert.deepEqual(unknownStageIds(undefined), []);
  assert.deepEqual(unknownStageIds(null), []);
  assert.deepEqual(unknownStageIds({}), []);
  assert.deepEqual(unknownStageIds('hello'), []);
  assert.deepEqual(unknownStageIds(42), []);
});

test('buildLoops with all five known stages yields no stage-related warning', () => {
  const graph = makePipelineGraph();
  const result = buildLoops(graph, { loops: [] });
  const stageWarnings = result.warnings.filter((w) => {
    const s = JSON.stringify(w);
    return s.includes('unknown-stage') || s.includes('missing-stage') || s.includes('stage node') || s.includes('stage node(s)');
  });
  assert.deepEqual(stageWarnings, [], 'expected no stage-related warnings when all five stages present');
  assert.ok(result.loops.some((l) => l.id === 'loop:pipeline'), 'task pipeline loop should exist');
});

test('buildLoops with an unknown stage id yields one unknown-stage warning and still has the pipeline loop', () => {
  const graph = makePipelineGraph([{ id: 'stage:test', kind: 'stage' }]);
  const result = buildLoops(graph, { loops: [] });
  const unknownWarnings = result.warnings.filter((w) => {
    const s = JSON.stringify(w);
    return s.includes('stage:test');
  });
  assert.equal(unknownWarnings.length, 1, 'expected exactly one warning mentioning stage:test');
  assert.ok(result.loops.some((l) => l.id === 'loop:pipeline'), 'task pipeline loop should still exist with unknown stage present');
});

test('buildLoops with unknown stage does not change loops/edges compared to without it', () => {
  const graphWithUnknown = makePipelineGraph([{ id: 'stage:test', kind: 'stage' }]);
  const graphWithout = makePipelineGraph([]);
  const resultWith = buildLoops(graphWithUnknown, { loops: [] });
  const resultWithout = buildLoops(graphWithout, { loops: [] });
  assert.deepEqual(resultWith.loops, resultWithout.loops, 'loops should be identical');
  assert.deepEqual(resultWith.edges, resultWithout.edges, 'edges should be identical');
});

test('buildLoops dropping stage:apply yields a missing-stage warning and no pipeline loop', () => {
  const stageNodes = PIPELINE_STEPS.filter((s) => s.name !== 'apply').map((s) => makeStageNode(s.name));
  const laneNode = { id: 'worker-1', kind: 'loop', label: 'worker-1', model: null };
  const graph = { nodes: [...stageNodes, laneNode], edges: [] };
  const result = buildLoops(graph, { loops: [] });
  const missingWarnings = result.warnings.filter((w) => {
    const s = JSON.stringify(w);
    return s.includes('stage:apply');
  });
  assert.equal(missingWarnings.length, 1, 'expected exactly one warning naming stage:apply');
  assert.equal(result.loops.filter((l) => l.id === 'loop:pipeline').length, 0, 'no pipeline loop when a stage is missing');
});

test('buildLoops(null, null) does not throw', () => {
  const result = buildLoops(null, null);
  assert.ok(Array.isArray(result.nodes));
  assert.ok(Array.isArray(result.edges));
  assert.ok(Array.isArray(result.loops));
  assert.ok(Array.isArray(result.warnings));
});

test('buildLoops with a graph containing non-object nodes does not throw', () => {
  const graph = { nodes: [42, 'string', null, { id: 'stage:orient', kind: 'stage' }], edges: [] };
  const result = buildLoops(graph, { loops: [] });
  assert.ok(Array.isArray(result.nodes));
  assert.ok(Array.isArray(result.edges));
  assert.ok(Array.isArray(result.loops));
  assert.ok(Array.isArray(result.warnings));
});
