'use strict';

// Acceptance test: real local lane run for the web-research feature (FF-5).
//
// Verifies that runPlanWithTools() can answer a question requiring web research by
// issuing real SearXNG search and web_fetch tool calls, with evidence of those calls
// in the toolCallLog. This is an integration test that requires a running local Ollama
// instance and a running local SearXNG instance on 127.0.0.1:8080.
//
// Skip guard: if Ollama is not reachable, the test is skipped rather than failing --
// this environment may not have those services running (CI, dev machines without the
// full stack). The test is intended to be run against a live local lane.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const { runPlanWithTools } = require('../src/local-tool-client.js');

const OLLAMA_URL = process.env.OLLAMA_URL || 'http://127.0.0.1:11434';
const SEARXNG_URL = process.env.SEARXNG_URL || 'http://127.0.0.1:8080';

async function isServiceHealthy(url) {
  try {
    const res = await fetch(url, { method: 'GET', signal: AbortSignal.timeout(3000) });
    return res.ok;
  } catch {
    return false;
  }
}

describe('web-research lane (FF-5 acceptance)', function () {
  test('answers a question requiring web research with tool calls logged', async function () {
    // Skip if Ollama or SearXNG is not running -- this is an integration test.
    const ollamaOk = await isServiceHealthy(OLLAMA_URL);
    const searxngOk = await isServiceHealthy(SEARXNG_URL);

    if (!ollamaOk || !searxngOk) {
      this.skip();
      return;
    }

    // A question that requires web lookup to answer -- not something the model can
    // answer from training data alone with confidence. Using a stable, verifiable
    // fact to avoid flakiness.
    const question = 'What is the current version of Node.js as of 2025?';

    const result = await runPlanWithTools({
      prompt: question,
      maxTurns: 6,
      source: 'acceptance-test',
    });

    // The response should contain substantive information, not an error or "I don't know".
    assert.ok(
      result.response && result.response.length > 50,
      'Expected a substantive response, got: ' + (result.response || '(empty)')
    );
    assert.doesNotMatch(
      result.response || '',
      /i don'?t know|not enough information|unable to answer/i,
      'Response should not contain a refusal or inability statement'
    );

    // The toolCallLog should contain at least one searxng search call and one web_fetch call.
    const toolCallLog = result.toolCallLog || [];
    assert.ok(
      toolCallLog.length > 0,
      'Expected at least one tool call in the log'
    );

    const searxngCalls = toolCallLog.filter((entry) => entry.tool === 'searxng');
    const webFetchCalls = toolCallLog.filter((entry) => entry.tool === 'web_fetch');

    assert.ok(
      searxngCalls.length > 0,
      'Expected at least one searxng search call in the toolCallLog, got: ' + JSON.stringify(toolCallLog.map((e) => e.tool))
    );
    assert.ok(
      webFetchCalls.length > 0,
      'Expected at least one web_fetch call in the toolCallLog, got: ' + JSON.stringify(toolCallLog.map((e) => e.tool))
    );

    // Verify the sequence makes sense: search first, then fetch.
    const firstSearxngIdx = toolCallLog.findIndex((e) => e.tool === 'searxng');
    const firstWebFetchIdx = toolCallLog.findIndex((e) => e.tool === 'web_fetch');
    assert.ok(
      firstSearxngIdx < firstWebFetchIdx,
      'Expected searxng search to appear before web_fetch in the call sequence'
    );

    // Verify each tool call has the required structure.
    for (const entry of toolCallLog) {
      assert.ok(entry.tool, 'Each tool call should have a tool name');
      assert.ok(entry.args !== undefined, 'Each tool call should have args');
      assert.ok(entry.result !== undefined, 'Each tool call should have a result');
    }
  });
});
