'use strict';

// Failure-kind classification in claude-client.js: verifies that spawn failures
// and envelope responses are classified by kind ('max_tokens', 'timeout',
// 'credentials', 'turn_limit', or undefined for unknown) so callers can branch on
// failure type without re-parsing free text.
//
// This is a focused regression suite for the truncation-detection task. It does
// NOT cover the happy path, retry logic, or sandbox wrapping -- see
// src/claude-client.test.js for the broader coverage.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync: REAL_EXEC_FILE_SYNC } = require('child_process');
const child_process = require('child_process');

async function requireFreshClaudeClient() {
  delete require.cache[require.resolve('../src/claude-client.js')];
  return require('../src/claude-client.js');
}

async function withMockedClient(mockFn, fn) {
  child_process.execFileSync = mockFn;
  try {
    const claudeClient = await requireFreshClaudeClient();
    return await fn(claudeClient);
  } finally {
    child_process.execFileSync = REAL_EXEC_FILE_SYNC;
  }
}

async function withEnv(overrides, fn) {
  const prior = {};
  for (const key of Object.keys(overrides)) prior[key] = process.env[key];
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await fn();
  } finally {
    for (const key of Object.keys(overrides)) {
      if (prior[key] === undefined) delete process.env[key];
      else process.env[key] = prior[key];
    }
  }
}

// Envelope path: stop_reason === 'max_tokens' in the CLI's JSON output.
test('envelope path: stop_reason === "max_tokens" throws with kind === "max_tokens"', async () => {
  await withEnv({ CLAUDE_CODE_OAUTH_TOKEN: 'fake-token' }, async () => {
    await withMockedClient(
      () => JSON.stringify({
        result: 'I reached my output token limit for this response.',
        stop_reason: 'max_tokens',
        num_turns: 1,
        session_id: 's1',
      }),
      async ({ call }) => {
        await assert.rejects(
          () => call({ prompt: 'hi' }, 2),
          (err) => {
            assert.equal(err.kind, 'max_tokens');
            assert.equal(err.stopReason, 'max_tokens');
            assert.ok(err.message.includes('token limit'));
            return true;
          },
        );
      },
    );
  });
});

// Stderr path: token-budget wording in non-zero exit.
test('stderr path: token-budget wording throws with kind === "max_tokens"', async () => {
  await withEnv({ CLAUDE_CODE_OAUTH_TOKEN: 'fake-token' }, async () => {
    await withMockedClient(
      () => {
        const err = new Error('Command failed: claude -p ...');
        err.status = 1;
        err.stderr = 'Error: maximum output tokens (16000) exceeded';
        throw err;
      },
      async ({ call }) => {
        await assert.rejects(
          () => call({ prompt: 'hi' }, 2),
          (err) => {
            assert.equal(err.kind, 'max_tokens');
            assert.ok(err.message.includes('token limit'));
            return true;
          },
        );
      },
    );
  });
});

// Stderr path: timeout wording in non-zero exit.
test('stderr path: timeout wording throws with kind === "timeout"', async () => {
  await withEnv({ CLAUDE_CODE_OAUTH_TOKEN: 'fake-token' }, async () => {
    await withMockedClient(
      () => {
        const err = new Error('Command failed: claude -p ...');
        err.status = 1;
        err.stderr = 'Error: request timed out after 300 seconds';
        throw err;
      },
      async ({ call }) => {
        await assert.rejects(
          () => call({ prompt: 'hi' }, 2),
          (err) => {
            assert.equal(err.kind, 'timeout');
            assert.ok(err.message.includes('timed out'));
            return true;
          },
        );
      },
    );
  });
});

// Stderr path: credential wording in non-zero exit.
test('stderr path: credential wording throws with kind === "credentials"', async () => {
  await withEnv({ CLAUDE_CODE_OAUTH_TOKEN: 'fake-token' }, async () => {
    await withMockedClient(
      () => {
        const err = new Error('Command failed: claude -p ...');
        err.status = 1;
        err.stderr = 'Error: unauthorized - invalid API key';
        throw err;
      },
      async ({ call }) => {
        await assert.rejects(
          () => call({ prompt: 'hi' }, 2),
          (err) => {
            assert.equal(err.kind, 'credentials');
            assert.ok(err.message.includes('authentication'));
            return true;
          },
        );
      },
    );
  });
});

// Stderr path: unknown wording falls through to generic error (no kind set).
test('stderr path: unknown wording falls through to generic error, no kind', async () => {
  await withEnv({ CLAUDE_CODE_OAUTH_TOKEN: 'fake-token' }, async () => {
    await withMockedClient(
      () => {
        const err = new Error('Command failed: claude -p ...');
        err.status = 1;
        err.stderr = 'Error: something else went wrong';
        throw err;
      },
      async ({ call }) => {
        await assert.rejects(
          () => call({ prompt: 'hi' }, 2),
          (err) => {
            assert.equal(err.code, undefined);
            assert.equal(err.kind, undefined);
            assert.ok(err.message.includes('claude -p failed'));
            return true;
          },
        );
      },
    );
  });
});

// Turn-limit path: existing behavior preserved, kind === 'turn_limit'.
test('turn-limit envelope: existing behavior preserved with kind === "turn_limit"', async () => {
  await withEnv({ CLAUDE_CODE_OAUTH_TOKEN: 'fake-token' }, async () => {
    await withMockedClient(
      () => JSON.stringify({
        result: 'Reached maximum number of turns (5) for this conversation.',
        stop_reason: 'tool_use',
        num_turns: 5,
        session_id: 's1',
      }),
      async ({ call }) => {
        await assert.rejects(
          () => call({ prompt: 'hi' }, 2),
          (err) => {
            assert.equal(err.code, 'DRAFT_TURN_LIMIT_EXCEEDED');
            assert.equal(err.kind, 'turn_limit');
            assert.ok(err.message.includes('turn limit'));
            return true;
          },
        );
      },
    );
  });
});

// Turn-limit path: existing behavior preserved for stderr too.
test('turn-limit stderr: existing behavior preserved with kind === "turn_limit"', async () => {
  await withEnv({ CLAUDE_CODE_OAUTH_TOKEN: 'fake-token' }, async () => {
    await withMockedClient(
      () => {
        const err = new Error('Command failed: claude -p ...');
        err.status = 1;
        err.stderr = 'Error: maximum turns (5) exceeded';
        throw err;
      },
      async ({ call }) => {
        await assert.rejects(
          () => call({ prompt: 'hi' }, 2),
          (err) => {
            assert.equal(err.code, 'DRAFT_TURN_LIMIT_EXCEEDED');
            assert.equal(err.kind, 'turn_limit');
            assert.ok(err.message.includes('turn limit'));
            return true;
          },
        );
      },
    );
  });
});

// Happy path: normal response is untouched by the new classification.
test('happy path: normal response is untouched, no kind set', async () => {
  await withEnv({ CLAUDE_CODE_OAUTH_TOKEN: 'fake-token' }, async () => {
    const result = await withMockedClient(
      () => JSON.stringify({
        result: 'a normal response',
        stop_reason: 'end_turn',
        num_turns: 1,
        session_id: 's1',
      }),
      ({ call }) => call({ prompt: 'hi' }, 2),
    );
    assert.equal(result.response, 'a normal response');
    assert.equal(result.stopReason, 'end_turn');
    assert.equal(result.kind, undefined);
  });
});
