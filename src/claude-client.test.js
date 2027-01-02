'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// Unit tests for claude-client.js. Mocks child_process.execFileSync (mutated on the
// real core module, restored after each test) rather than the local destructured
// binding, since claude-client.js resolves `execFileSync` at require time -- same
// "mutate the dependency before a fresh require" approach connectivity-check.test.js
// uses for its own module-level state.
//
// Ordering matters: the mock MUST be installed on child_process BEFORE claude-client.js
// is (re-)required, because `const { execFileSync } = require('child_process')` inside
// that module captures the reference once, at require time -- requiring fresh and only
// THEN installing the mock leaves the module holding the real execFileSync, which
// silently invokes the actual `claude` CLI. Every test below installs the mock first.
//
// call()'s retry-on-degenerate loop and majorityVote()'s tally logic are intentionally
// NOT re-tested here beyond what's needed to prove the wiring works -- they're verbatim
// copies of local-client.js's own (untested-in-isolation) implementations, and this
// file's job is proving claude-client.js's OWN new surface (subprocess invocation,
// auth guard, JSON parsing, env stripping) is correct.

const test = require('node:test');
const assert = require('node:assert/strict');
const child_process = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');

const REAL_EXEC_FILE_SYNC = child_process.execFileSync;

function requireFreshClaudeClient() {
  delete require.cache[require.resolve('./claude-client.js')];
  delete require.cache[require.resolve('./local-client.js')];
  // sandbox.js caches bwrap's resolved path at first call (see its own clearBwrapPathCache
  // comment) -- cleared here too so a test that installs a `which`-mocking execFileSync
  // always gets a fresh lookup, never a path cached from an earlier test's real (or
  // differently-mocked) environment.
  delete require.cache[require.resolve('./sandbox.js')];
  return require('./claude-client.js');
}

// Installs the mock, THEN requires claude-client.js fresh (so the module's own
// `const { execFileSync } = require('child_process')` captures the mock), runs `fn`
// with the fresh module, and always restores the real execFileSync afterward.
let lastStdinInput;
async function withMockedClient(mockFn, fn) {
  child_process.execFileSync = (bin, args, opts) => {
    lastStdinInput = opts && opts.input;
    return mockFn(bin, args, opts);
  };
  try {
    const claudeClient = requireFreshClaudeClient();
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
    // Must await here, not just `return fn()` -- a bare return lets `finally` run as
    // soon as fn() (an async function) hands back its pending promise, which can be
    // before its internal awaits (e.g. call()'s multi-iteration retry loop) actually
    // settle -- confirmed live: the retry test saw CLAUDE_CODE_OAUTH_TOKEN already
    // deleted by the 2nd loop iteration despite this function "setting" it above.
    return await fn();
  } finally {
    for (const key of Object.keys(overrides)) {
      if (prior[key] === undefined) delete process.env[key];
      else process.env[key] = prior[key];
    }
  }
}

test('assertSubscriptionAuthAvailable throws a clear, actionable error when CLAUDE_CODE_OAUTH_TOKEN is unset', () => {
  withEnv({ CLAUDE_CODE_OAUTH_TOKEN: undefined }, () => {
    const { assertSubscriptionAuthAvailable } = requireFreshClaudeClient();
    assert.throws(() => assertSubscriptionAuthAvailable(), /CLAUDE_CODE_OAUTH_TOKEN is not set/);
    assert.throws(() => assertSubscriptionAuthAvailable(), /claude setup-token/);
  });
});

test('assertSubscriptionAuthAvailable does not throw when CLAUDE_CODE_OAUTH_TOKEN is set', () => {
  withEnv({ CLAUDE_CODE_OAUTH_TOKEN: 'fake-token' }, () => {
    const { assertSubscriptionAuthAvailable } = requireFreshClaudeClient();
    assert.doesNotThrow(() => assertSubscriptionAuthAvailable());
  });
});

const NON_LOGIN_VARS = ['ANTHROPIC_PROFILE', 'ANTHROPIC_FEDERATION_RULE_ID', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY'];
const unsetNonLogin = Object.fromEntries(NON_LOGIN_VARS.map((k) => [k, undefined]));

test('callOnce with subscriptionLogin: true runs the status in the cwd of the call', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-login-cwd-'));
  await withEnv({ CLAUDE_CODE_OAUTH_TOKEN: undefined, ...unsetNonLogin }, async () => {
    let authCwd = null;
    await withMockedClient(
      (bin, args, opts) => {
        if (args[0] === 'auth') {
          authCwd = opts.cwd;
          return JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty', subscriptionType: 'pro' });
        }
        return JSON.stringify({ result: 'ok' });
      },
      async ({ callOnce }) => { await callOnce({ prompt: 'hi', subscriptionLogin: true, cwd: dir }); },
    );
    assert.equal(authCwd, dir);
  });
});

for (const name of NON_LOGIN_VARS) {
  test(`callOnce with subscriptionLogin: true refuses when ${name} is set, by name and not value, and starts nothing`, async () => {
    await withEnv({ CLAUDE_CODE_OAUTH_TOKEN: undefined, ...unsetNonLogin, [name]: 'SECRET-VALUE-XYZ' }, async () => {
      const calls = [];
      await withMockedClient(
        (bin, args) => { calls.push(args); return JSON.stringify({ result: 'ok' }); },
        async ({ callOnce }) => {
          await assert.rejects(() => callOnce({ prompt: 'hi', subscriptionLogin: true }), (e) => e.message.includes(`no subscription login: ${name} is set`) && !e.message.includes('SECRET-VALUE-XYZ'));
        },
      );
      assert.equal(calls.length, 0, 'nothing started');
    });
  });
}

for (const badType of ['free', 'none', ' ']) {
  test(`callOnce with subscriptionLogin: true refuses subscriptionType ${JSON.stringify(badType)}`, async () => {
    await withEnv({ CLAUDE_CODE_OAUTH_TOKEN: undefined, ...unsetNonLogin }, async () => {
      await withMockedClient(
        (bin, args) => {
          if (args[0] === 'auth') return JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty', subscriptionType: badType });
          return JSON.stringify({ result: 'ok' });
        },
        async ({ callOnce }) => {
          await assert.rejects(() => callOnce({ prompt: 'hi', subscriptionLogin: true }), /no subscription login: subscriptionType is not one of/);
        },
      );
    });
  });
}

test('callOnce with subscriptionLogin: true refuses status text null with status is not JSON', async () => {
  await withEnv({ CLAUDE_CODE_OAUTH_TOKEN: undefined, ...unsetNonLogin }, async () => {
    await withMockedClient(
      (bin, args) => (args[0] === 'auth' ? 'null' : JSON.stringify({ result: 'ok' })),
      async ({ callOnce }) => {
        await assert.rejects(() => callOnce({ prompt: 'hi', subscriptionLogin: true }), /no subscription login: status is not JSON/);
      },
    );
  });
});

// Subscription login guard: when CLAUDE_CODE_OAUTH_TOKEN is missing and subscriptionLogin
// is true, assertSubscriptionLogin() runs `claude auth status` and only proceeds on a
// firstParty subscription login. Every failure mode throws with the 'no subscription login'
// prefix and the call list holds only the 'auth' call (or is empty for the no-option case).
test('callOnce with subscriptionLogin: true runs auth status and proceeds on a good subscription login', async () => {
  await withEnv({ CLAUDE_CODE_OAUTH_TOKEN: undefined, ANTHROPIC_API_KEY: 'sk-parent', ANTHROPIC_AUTH_TOKEN: 'bearer-parent' }, async () => {
    const calls = [];
    await withMockedClient(
      (bin, args, opts) => {
        if (bin === 'nvidia-smi') throw new Error('nvidia-smi: not found');
        calls.push({ bin, args: [...args], envKeys: Object.keys(opts.env || {}) });
        if (args[0] === 'auth') {
          return JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty', subscriptionType: 'pro', email: 'dev@example.com', organisation: 'acme' });
        }
        return JSON.stringify({ result: 'ok', session_id: 's1' });
      },
      async ({ callOnce }) => {
        const result = await callOnce({ prompt: 'hi', subscriptionLogin: true });
        assert.equal(result.response, 'ok');
      },
    );
    assert.equal(calls.length, 2, 'one auth call, one other call');
    assert.equal(calls[0].args[0], 'auth', 'first call is auth status');
    assert.notEqual(calls[1].args[0], 'auth', 'second call is the real claude -p call');
    assert.ok(!calls[0].envKeys.includes('ANTHROPIC_API_KEY'), 'ANTHROPIC_API_KEY stripped from auth status env');
    assert.ok(!calls[0].envKeys.includes('ANTHROPIC_AUTH_TOKEN'), 'ANTHROPIC_AUTH_TOKEN stripped from auth status env');
    assert.ok(!calls[1].envKeys.includes('ANTHROPIC_API_KEY'), 'ANTHROPIC_API_KEY stripped from child env');
    assert.ok(!calls[1].envKeys.includes('ANTHROPIC_AUTH_TOKEN'), 'ANTHROPIC_AUTH_TOKEN stripped from child env');
    assert.ok(!JSON.stringify(calls).includes('dev@example.com'), 'email not in call records');
  });
});

test('callOnce with subscriptionLogin: true asks again on every call, nothing is remembered', async () => {
  await withEnv({ CLAUDE_CODE_OAUTH_TOKEN: undefined }, async () => {
    const calls = [];
    await withMockedClient(
      (bin, args) => {
        calls.push({ bin, args: [...args] });
        if (args[0] === 'auth') {
          return JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty', subscriptionType: 'pro' });
        }
        return JSON.stringify({ result: 'ok' });
      },
      async ({ callOnce }) => {
        await callOnce({ prompt: 'first', subscriptionLogin: true });
        await callOnce({ prompt: 'second', subscriptionLogin: true });
      },
    );
    const authCalls = calls.filter((c) => c.args[0] === 'auth');
    assert.equal(authCalls.length, 2, 'one auth call per callOnce invocation, none remembered');
  });
});

test('callOnce with subscriptionLogin: true passes --setting-sources user to claude -p when the token is unset', async () => {
  await withEnv({ CLAUDE_CODE_OAUTH_TOKEN: undefined, ...unsetNonLogin }, async () => {
    let runArgs = null;
    await withMockedClient(
      (bin, args) => {
        if (args[0] === 'auth') return JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty', subscriptionType: 'pro' });
        runArgs = [...args];
        return JSON.stringify({ result: 'ok' });
      },
      async ({ callOnce }) => { await callOnce({ prompt: 'hi', subscriptionLogin: true }); },
    );
    const i = runArgs.indexOf('--setting-sources');
    assert.notEqual(i, -1, 'the login-path -p call must carry --setting-sources');
    assert.equal(runArgs[i + 1], 'user');
  });
});

test('callOnce with subscriptionLogin: true and CLAUDE_CODE_OAUTH_TOKEN set passes no --setting-sources and runs no status call', async () => {
  await withEnv({ CLAUDE_CODE_OAUTH_TOKEN: 'fake-token' }, async () => {
    const calls = [];
    await withMockedClient(
      (bin, args) => { calls.push([...args]); return JSON.stringify({ result: 'ok' }); },
      async ({ callOnce }) => { await callOnce({ prompt: 'hi', subscriptionLogin: true }); },
    );
    assert.equal(calls.length, 1, 'only the claude -p call, no auth status');
    assert.notEqual(calls[0][0], 'auth');
    assert.ok(!calls[0].includes('--setting-sources'));
  });
});

test('callOnce without subscriptionLogin passes no --setting-sources and, with no token, throws the old token error before starting anything', async () => {
  await withEnv({ CLAUDE_CODE_OAUTH_TOKEN: undefined }, async () => {
    const calls = [];
    await withMockedClient(
      (bin, args) => { calls.push([...args]); return JSON.stringify({ result: 'ok' }); },
      async ({ callOnce }) => {
        await assert.rejects(() => callOnce({ prompt: 'hi' }), /CLAUDE_CODE_OAUTH_TOKEN is not set/);
      },
    );
    assert.equal(calls.length, 0, 'nothing started');
  });
});

test('callOnce with subscriptionLogin: true rejects when loggedIn is false', async () => {
  await withEnv({ CLAUDE_CODE_OAUTH_TOKEN: undefined }, async () => {
    const calls = [];
    await withMockedClient(
      (bin, args) => {
        if (bin === 'nvidia-smi') throw new Error('nvidia-smi: not found');
        calls.push({ bin, args: [...args] });
        if (args[0] === 'auth') {
          return JSON.stringify({ loggedIn: false, authMethod: 'claude.ai', apiProvider: 'firstParty', subscriptionType: 'pro' });
        }
        return JSON.stringify({ result: 'ok' });
      },
      async ({ callOnce }) => {
        await assert.rejects(() => callOnce({ prompt: 'hi', subscriptionLogin: true }), /no subscription login: loggedIn=false/);
      },
    );
    const authCalls = calls.filter((c) => c.args[0] === 'auth');
    assert.equal(authCalls.length, 1);
    const nonAuthCalls = calls.filter((c) => c.args[0] !== 'auth');
    assert.equal(nonAuthCalls.length, 0, 'no other claude call made on failure');
  });
});

test('callOnce with subscriptionLogin: true rejects when authMethod is api_key', async () => {
  await withEnv({ CLAUDE_CODE_OAUTH_TOKEN: undefined }, async () => {
    const calls = [];
    await withMockedClient(
      (bin, args) => {
        if (bin === 'nvidia-smi') throw new Error('nvidia-smi: not found');
        calls.push({ bin, args: [...args] });
        if (args[0] === 'auth') {
          return JSON.stringify({ loggedIn: true, authMethod: 'api_key', apiProvider: 'firstParty', subscriptionType: 'pro' });
        }
        return JSON.stringify({ result: 'ok' });
      },
      async ({ callOnce }) => {
        await assert.rejects(() => callOnce({ prompt: 'hi', subscriptionLogin: true }), /no subscription login: authMethod=api_key/);
      },
    );
    assert.equal(calls.filter((c) => c.args[0] === 'auth').length, 1);
    assert.equal(calls.filter((c) => c.args[0] !== 'auth').length, 0);
  });
});

test('callOnce with subscriptionLogin: true rejects when apiProvider is bedrock', async () => {
  await withEnv({ CLAUDE_CODE_OAUTH_TOKEN: undefined }, async () => {
    const calls = [];
    await withMockedClient(
      (bin, args) => {
        if (bin === 'nvidia-smi') throw new Error('nvidia-smi: not found');
        calls.push({ bin, args: [...args] });
        if (args[0] === 'auth') {
          return JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', apiProvider: 'bedrock', subscriptionType: 'pro' });
        }
        return JSON.stringify({ result: 'ok' });
      },
      async ({ callOnce }) => {
        await assert.rejects(() => callOnce({ prompt: 'hi', subscriptionLogin: true }), /no subscription login: apiProvider=bedrock/);
      },
    );
    assert.equal(calls.filter((c) => c.args[0] === 'auth').length, 1);
    assert.equal(calls.filter((c) => c.args[0] !== 'auth').length, 0);
  });
});

test('callOnce with subscriptionLogin: true rejects when subscriptionType is null', async () => {
  await withEnv({ CLAUDE_CODE_OAUTH_TOKEN: undefined }, async () => {
    const calls = [];
    await withMockedClient(
      (bin, args) => {
        if (bin === 'nvidia-smi') throw new Error('nvidia-smi: not found');
        calls.push({ bin, args: [...args] });
        if (args[0] === 'auth') {
          return JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty', subscriptionType: null });
        }
        return JSON.stringify({ result: 'ok' });
      },
      async ({ callOnce }) => {
        await assert.rejects(() => callOnce({ prompt: 'hi', subscriptionLogin: true }), /no subscription login: subscriptionType is not one of/);
      },
    );
    assert.equal(calls.filter((c) => c.args[0] === 'auth').length, 1);
    assert.equal(calls.filter((c) => c.args[0] !== 'auth').length, 0);
  });
});

test('callOnce with subscriptionLogin: true rejects when status text is not JSON', async () => {
  await withEnv({ CLAUDE_CODE_OAUTH_TOKEN: undefined }, async () => {
    const calls = [];
    await withMockedClient(
      (bin, args) => {
        if (bin === 'nvidia-smi') throw new Error('nvidia-smi: not found');
        calls.push({ bin, args: [...args] });
        if (args[0] === 'auth') {
          return 'not json at all';
        }
        return JSON.stringify({ result: 'ok' });
      },
      async ({ callOnce }) => {
        await assert.rejects(() => callOnce({ prompt: 'hi', subscriptionLogin: true }), /no subscription login: status is not JSON/);
      },
    );
    assert.equal(calls.filter((c) => c.args[0] === 'auth').length, 1);
    assert.equal(calls.filter((c) => c.args[0] !== 'auth').length, 0);
  });
});

test('callOnce with subscriptionLogin: true rejects when auth status command throws', async () => {
  await withEnv({ CLAUDE_CODE_OAUTH_TOKEN: undefined }, async () => {
    const calls = [];
    await withMockedClient(
      (bin, args) => {
        if (bin === 'nvidia-smi') throw new Error('nvidia-smi: not found');
        calls.push({ bin, args: [...args] });
        if (args[0] === 'auth') {
          const e = new Error('claude: command not found');
          throw e;
        }
        return JSON.stringify({ result: 'ok' });
      },
      async ({ callOnce }) => {
        await assert.rejects(() => callOnce({ prompt: 'hi', subscriptionLogin: true }), /no subscription login: status command failed/);
      },
    );
    assert.equal(calls.filter((c) => c.args[0] === 'auth').length, 1);
    assert.equal(calls.filter((c) => c.args[0] !== 'auth').length, 0);
  });
});

test('callOnce with subscriptionLogin: true does not leak email into error messages', async () => {
  await withEnv({ CLAUDE_CODE_OAUTH_TOKEN: undefined }, async () => {
    await withMockedClient(
      (bin, args) => {
        if (args[0] === 'auth') {
          return JSON.stringify({ loggedIn: false, authMethod: 'claude.ai', apiProvider: 'firstParty', subscriptionType: 'pro', email: 'secret-person@example.com' });
        }
        return JSON.stringify({ result: 'ok' });
      },
      async ({ callOnce }) => {
        let caught = null;
        try {
          await callOnce({ prompt: 'hi', subscriptionLogin: true });
        } catch (e) {
          caught = e;
        }
        assert.ok(caught);
        assert.ok(!caught.message.includes('secret-person@example.com'), `email should not appear in error, got: ${caught.message}`);
        assert.ok(!caught.message.includes('secret-person'), 'partial email should not appear');
      },
    );
  });
});

test('callOnce without subscriptionLogin option throws the old token error when CLAUDE_CODE_OAUTH_TOKEN is unset', async () => {
  await withEnv({ CLAUDE_CODE_OAUTH_TOKEN: undefined }, async () => {
    const calls = [];
    await withMockedClient(
      (bin, args) => {
        if (bin === 'nvidia-smi') throw new Error('nvidia-smi: not found');
        calls.push({ bin, args: [...args] });
        return JSON.stringify({ result: 'ok' });
      },
      async ({ callOnce }) => {
        await assert.rejects(() => callOnce({ prompt: 'hi' }), /CLAUDE_CODE_OAUTH_TOKEN is not set/);
      },
    );
    assert.equal(calls.length, 0, 'no execFileSync call made when option absent and token unset');
  });
});

test('callOnce with subscriptionLogin: true does not run auth status when CLAUDE_CODE_OAUTH_TOKEN is set', async () => {
  await withEnv({ CLAUDE_CODE_OAUTH_TOKEN: 'fake-token' }, async () => {
    const calls = [];
    await withMockedClient(
      (bin, args) => {
        if (bin === 'nvidia-smi') throw new Error('nvidia-smi: not found');
        calls.push({ bin, args: [...args] });
        if (args[0] === 'auth') {
          return JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty', subscriptionType: 'pro' });
        }
        return JSON.stringify({ result: 'ok' });
      },
      async ({ callOnce }) => {
        await callOnce({ prompt: 'hi', subscriptionLogin: true });
      },
    );
    assert.equal(calls.filter((c) => c.args[0] === 'auth').length, 0, 'no auth status call when token is set');
    assert.equal(calls.length, 1, 'only the real claude -p call');
  });
});

test('callOnce refuses to spawn the CLI at all when CLAUDE_CODE_OAUTH_TOKEN is unset -- fails before touching child_process', async () => {
  await withEnv({ CLAUDE_CODE_OAUTH_TOKEN: undefined }, async () => {
    let execCalled = false;
    await withMockedClient(
      () => { execCalled = true; return '{}'; },
      async ({ callOnce }) => {
        await assert.rejects(() => callOnce({ prompt: 'hi' }), /CLAUDE_CODE_OAUTH_TOKEN is not set/);
      },
    );
    assert.equal(execCalled, false, 'must not spawn claude -p without subscription auth configured');
  });
});

test('callOnce never passes --bare (bare mode ignores CLAUDE_CODE_OAUTH_TOKEN entirely, per the CLI docs)', async () => {
  await withEnv({ CLAUDE_CODE_OAUTH_TOKEN: 'fake-token' }, async () => {
    let capturedArgs = null;
    await withMockedClient(
      (bin, args) => { capturedArgs = args; return JSON.stringify({ result: 'ok' }); },
      async ({ callOnce }) => { await callOnce({ prompt: 'hello' }); },
    );
    assert.ok(capturedArgs, 'execFileSync should have been called');
    assert.ok(!capturedArgs.includes('--bare'), '--bare must never be passed');
  });
});

test('callOnce builds the expected non-interactive invocation shape', async () => {
  await withEnv({ CLAUDE_CODE_OAUTH_TOKEN: 'fake-token' }, async () => {
    let capturedArgs = null;
    await withMockedClient(
      (bin, args) => { capturedArgs = args; return JSON.stringify({ result: 'ok', session_id: 's1' }); },
      async ({ callOnce }) => {
        const result = await callOnce({ prompt: 'summarize this' });
        assert.equal(result.response, 'ok');
        assert.equal(result.sessionId, 's1');
      },
    );
    assert.equal(capturedArgs[0], '-p');
    // 2026-08-24 (pipeline hardening): the raw prompt string is no longer sent verbatim
    // -- callOnce prepends a real-date anchor line to every call (see
    // current-date-line.js) -- so this asserts the ORIGINAL prompt is still present
    // rather than the whole arg being exactly the caller's string. Not end-anchored:
    // 2026-09-05, callOnce also appends the SIDE-FINDING: instruction blurb after the
    // caller's own prompt (see side-finding.test.js for that behavior's own coverage).
    assert.match(lastStdinInput, /summarize this/);
    assert.ok(capturedArgs.includes('--output-format'));
    assert.ok(capturedArgs.includes('json'));
    assert.ok(capturedArgs.includes('--max-turns'));
    assert.ok(capturedArgs.includes('--permission-mode'));
    // No tools granted by default -- this is a text-completion backend, not an agentic session.
    assert.ok(!capturedArgs.includes('--allowedTools'));
  });
});

test('callOnce prepends a real-date anchor line to the prompt', async () => {
  await withEnv({ CLAUDE_CODE_OAUTH_TOKEN: 'fake-token' }, async () => {
    let capturedArgs = null;
    await withMockedClient(
      (bin, args) => { capturedArgs = args; return JSON.stringify({ result: 'ok', session_id: 's1' }); },
      async ({ callOnce }) => { await callOnce({ prompt: 'summarize this' }); },
    );
    const today = new Date().toISOString().slice(0, 10);
    assert.match(lastStdinInput, new RegExp(`Real current date: ${today}`));
  });
});

test('callOnce passes --tools \'\' when no allowedTools given, so the model can never spend its one turn attempting a tool call instead of returning text', async () => {
  await withEnv({ CLAUDE_CODE_OAUTH_TOKEN: 'fake-token' }, async () => {
    let capturedArgs = null;
    await withMockedClient(
      (bin, args) => { capturedArgs = args; return JSON.stringify({ result: 'ok' }); },
      async ({ callOnce }) => { await callOnce({ prompt: 'hello' }); },
    );
    const idx = capturedArgs.indexOf('--tools');
    assert.ok(idx !== -1, '--tools should be passed when allowedTools is omitted');
    assert.equal(capturedArgs[idx + 1], '');
    assert.equal(capturedArgs[idx + 2], '--restricted', 'a path in the prompt must not be attached');
  });
});

// Chat panel (2026-08-24, Brain Dump #153): real session continuity via the CLI's own
// --resume, instead of every caller rebuilding a transcript from scratch each turn.
test('callOnce passes --resume when a caller supplies a prior sessionId', async () => {
  await withEnv({ CLAUDE_CODE_OAUTH_TOKEN: 'fake-token' }, async () => {
    let capturedArgs = null;
    await withMockedClient(
      (bin, args) => { capturedArgs = args; return JSON.stringify({ result: 'ok' }); },
      async ({ callOnce }) => { await callOnce({ prompt: 'follow-up message', resume: 'sess-abc123' }); },
    );
    const idx = capturedArgs.indexOf('--resume');
    assert.ok(idx !== -1, '--resume should be passed when resume is supplied');
    assert.equal(capturedArgs[idx + 1], 'sess-abc123');
  });
});

test('callOnce omits --resume entirely on a first message with no prior session', async () => {
  await withEnv({ CLAUDE_CODE_OAUTH_TOKEN: 'fake-token' }, async () => {
    let capturedArgs = null;
    await withMockedClient(
      (bin, args) => { capturedArgs = args; return JSON.stringify({ result: 'ok' }); },
      async ({ callOnce }) => { await callOnce({ prompt: 'first message' }); },
    );
    assert.ok(!capturedArgs.includes('--resume'));
  });
});

test('callOnce hands a chosen session id to a new session, and never together with --resume', async () => {
  await withEnv({ CLAUDE_CODE_OAUTH_TOKEN: 'fake-token' }, async () => {
    const seen = [];
    await withMockedClient(
      (bin, args) => { if (args.includes('-p')) seen.push(args); return JSON.stringify({ result: 'ok' }); },
      async ({ callOnce }) => {
        await callOnce({ prompt: 'first message', newSessionId: 'id-new' });
        await callOnce({ prompt: 'follow-up', resume: 'id-old', newSessionId: 'id-new' });
        await callOnce({ prompt: 'no id' });
      },
    );
    assert.equal(seen[0][seen[0].indexOf('--session-id') + 1], 'id-new');
    assert.ok(!seen[1].includes('--session-id'));
    assert.equal(seen[1][seen[1].indexOf('--resume') + 1], 'id-old');
    assert.ok(!seen[2].includes('--session-id'));
  });
});

test('call resumes the chosen session on a retry, because the CLI refuses the same new id twice', async () => {
  await withEnv({ CLAUDE_CODE_OAUTH_TOKEN: 'fake-token' }, async () => {
    const seen = [];
    await withMockedClient(
      (bin, args) => { if (args.includes('-p')) seen.push(args); return JSON.stringify({ result: seen.length === 1 ? '' : 'a real answer to the question' }); },
      async ({ call }) => {
        const result = await call({ prompt: 'first message', newSessionId: 'id-new', allowSideFindings: false });
        assert.equal(result.attempts, 2);
      },
    );
    assert.equal(seen[0][seen[0].indexOf('--session-id') + 1], 'id-new');
    assert.ok(!seen[0].includes('--resume'));
    assert.ok(!seen[1].includes('--session-id'));
    assert.equal(seen[1][seen[1].indexOf('--resume') + 1], 'id-new');
    // A caller that resumes keeps resuming its own session on a retry.
    seen.length = 0;
    await withMockedClient(
      (bin, args) => { if (args.includes('-p')) seen.push(args); return JSON.stringify({ result: seen.length === 1 ? '' : 'a real answer to the question' }); },
      async ({ call }) => { await call({ prompt: 'follow-up', resume: 'id-old', newSessionId: 'id-new', allowSideFindings: false }); },
    );
    assert.equal(seen[1][seen[1].indexOf('--resume') + 1], 'id-old');
  });
});

test('callOnce passes --allowedTools instead of --tools when a caller explicitly opts into tool access', async () => {
  await withEnv({ CLAUDE_CODE_OAUTH_TOKEN: 'fake-token' }, async () => {
    let capturedArgs = null;
    await withMockedClient(
      (bin, args) => { capturedArgs = args; return JSON.stringify({ result: 'ok' }); },
      async ({ callOnce }) => { await callOnce({ prompt: 'hello', allowedTools: 'Read' }); },
    );
    assert.ok(capturedArgs.includes('--allowedTools'));
    assert.ok(!capturedArgs.includes('--tools'));
    assert.ok(!capturedArgs.includes('--restricted'), 'a call with tools keeps its own access');
  });
});

// HUB0059 2/3: buildCliArgs -- the exact string[] for each flag combination, asserted
// end-to-end through callOnce with a mocked execFileSync (this file's own convention;
// buildCliArgs is module-private, so callOnce is the seam). allowSideFindings: false
// keeps args[1] the deterministic `${currentDateLine()}\n\n<prompt>`, and the withEnv
// overrides pin MODEL/CLAUDE_EFFORT/CLAUDE_MAX_BUDGET_USD/DRAFT_MAX_TURNS exactly as
// expectedArgs() below encodes them (defaults: model "sonnet", DRAFT_MAX_TURNS 20).
const { currentDateLine: currentDateLineForArgsTests } = require('./current-date-line.js');

function expectedArgs({ prompt, model, maxTurns = 1, permissionMode = 'dontAsk', effort, allowedTools, resume, addDirs }) {
  const args = [
    '-p',
    '--output-format', 'json',
    '--model', model || process.env.CLAUDE_MODEL || 'sonnet',
    '--max-turns', String(Math.min(maxTurns, 20)),
    '--permission-mode', permissionMode,
  ];
  const effortLevel = effort || process.env.CLAUDE_EFFORT;
  if (effortLevel) args.push('--effort', effortLevel);
  if (allowedTools) {
    args.push('--allowedTools', allowedTools);
  } else {
    args.push('--tools', '', '--restricted');
  }
  if (process.env.CLAUDE_MAX_BUDGET_USD) args.push('--max-budget-usd', process.env.CLAUDE_MAX_BUDGET_USD);
  if (resume) args.push('--resume', resume);
  for (const d of Array.isArray(addDirs) ? addDirs : []) {
    if (d) args.push('--add-dir', d);
  }
  return args;
}

const buildCliArgsCases = [
  {
    name: 'minimal call -- base flags only, --tools "" and no opt-in flags at all',
    env: {},
    input: { prompt: 'hello', model: 'sonnet', maxTurns: 1 },
  },
  {
    name: 'all opt-in flags present in the exact order, including --max-budget-usd',
    env: { CLAUDE_MAX_BUDGET_USD: '9.99' },
    input: {
      prompt: 'hello', model: 'opus', effort: 'high', maxTurns: 5,
      allowedTools: 'Read,Bash', permissionMode: 'acceptEdits',
      resume: 'sess-abc', addDirs: ['/tmp/a', '/tmp/b'],
    },
  },
  {
    name: 'effort falls back to CLAUDE_EFFORT when the call site does not set one',
    env: { CLAUDE_EFFORT: 'xhigh' },
    input: { prompt: 'hello', model: 'sonnet', maxTurns: 1 },
  },
  {
    name: 'resume --resume <sessionId> passed exactly, nothing else opt-in',
    env: {},
    input: { prompt: 'follow-up message', model: 'sonnet', maxTurns: 1, resume: 'sess-abc123' },
  },
  {
    name: 'addDirs -- one --add-dir per entry, in order, empty entries filtered',
    env: {},
    input: { prompt: 'hello', model: 'sonnet', maxTurns: 1, addDirs: ['', '/tmp/a', '/tmp/b'] },
  },
  {
    name: 'maxTurns above DRAFT_MAX_TURNS is clamped to 20 in --max-turns',
    env: {},
    input: { prompt: 'hello', model: 'sonnet', maxTurns: 50 },
  },
];

for (const { name, env, input } of buildCliArgsCases) {
  test(`buildCliArgs (via callOnce): ${name}`, async () => {
    await withEnv(
      {
        CLAUDE_CODE_OAUTH_TOKEN: 'fake-token',
        CLAUDE_MODEL: 'sonnet',
        CLAUDE_EFFORT: undefined,
        CLAUDE_MAX_BUDGET_USD: undefined,
        DRAFT_MAX_TURNS: undefined,
        ...env,
      },
      async () => {
        let capturedArgs = null;
        await withMockedClient(
          (bin, args) => { capturedArgs = args; return JSON.stringify({ result: 'ok' }); },
          async ({ callOnce }) => { await callOnce({ allowSideFindings: false, ...input }); },
        );
        assert.deepEqual(capturedArgs, expectedArgs(input));
      },
    );
  });
}

// 2026-08-24 (sandbox.js): the mock here has to handle TWO distinct execFileSync shapes --
// sandbox.js's own `which bwrap` lookup, and the real `bwrap ... -- claude ...` invocation
// this call site produces once available -- so a fake `which` command is passed via PATH
// (a real script, not a further mock layer) rather than trying to special-case execFileSync
// itself for the `which` shape. This host may or may not have real bwrap installed, so the
// PATH override always wins regardless.
function withFakeBwrapOnPath(bwrapCapture, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-client-fake-bwrap-'));
  const fakeBwrap = path.join(dir, 'bwrap');
  // Records its own invocation to bwrapCapture.args and exits 0 with nothing on stdout --
  // callOnce()'s own JSON.parse would fail on empty output, so this script hands back a
  // minimal valid result JSON, same shape execFileSync's mock returns elsewhere in this file.
  // It drains stdin first, as the real bwrap-wrapped claude reads its prompt, so the parent's
  // stdin write never meets a closed pipe (EPIPE) when this fake exits early.
  fs.writeFileSync(fakeBwrap, `#!/bin/sh\ncat >/dev/null\necho "$@" > "${path.join(dir, 'captured-args.txt')}"\necho '{"result":"ok"}'\n`);
  fs.chmodSync(fakeBwrap, 0o755);
  // sandbox.js finds bwrap by scanning PATH folders, so the fake bwrap above on PATH is enough.
  const priorPath = process.env.PATH;
  process.env.PATH = `${dir}:${priorPath}`;
  try {
    return fn(() => fs.readFileSync(path.join(dir, 'captured-args.txt'), 'utf8').trim());
  } finally {
    process.env.PATH = priorPath;
  }
}

test('callOnce({ sandbox }) invokes bwrap instead of CLAUDE_BIN directly', async () => {
  await withEnv({ CLAUDE_CODE_OAUTH_TOKEN: 'fake-token' }, async () => {
    await withFakeBwrapOnPath(null, async (readCaptured) => {
      const claudeClient = requireFreshClaudeClient();
      const result = await claudeClient.callOnce({
        prompt: 'investigate this',
        cwd: os.tmpdir(),
        allowedTools: 'Read,Bash',
        sandbox: { readOnlyBinds: ['/usr'], writableBinds: [os.tmpdir()] },
      });
      assert.equal(result.sandboxUnavailable, false);
      const captured = readCaptured();
      assert.match(captured, /--ro-bind \/usr \/usr/);
      assert.match(captured, /-- claude -p/, 'the wrapped command must still be the real claude CLI invocation, after the bwrap sandbox args');
    });
  });
});

test('callOnce without a sandbox param never touches bwrap -- every existing caller keeps invoking CLAUDE_BIN directly', async () => {
  await withEnv({ CLAUDE_CODE_OAUTH_TOKEN: 'fake-token' }, async () => {
    let capturedBin = null;
    await withMockedClient(
      (bin) => { capturedBin = bin; return JSON.stringify({ result: 'ok' }); },
      async ({ callOnce }) => { await callOnce({ prompt: 'hello' }); },
    );
    assert.equal(capturedBin, 'claude');
  });
});

test('callOnce({ sandbox }) falls open (still runs, unsandboxed) and flags sandboxUnavailable when bwrap is not on PATH', async () => {
  const noBwrapDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-client-no-bwrap-'));
  await withEnv({ CLAUDE_CODE_OAUTH_TOKEN: 'fake-token', PATH: noBwrapDir }, async () => {
    let capturedBin = null;
    // execFileSync is fully replaced here (same as every other withMockedClient test), so
    // a real PATH change alone can't simulate "bwrap missing" -- the mock never actually
    // does a filesystem/PATH lookup. Instead, the mock itself throws for the `which`
    // shape specifically (sandbox.js's own bwrapPath() lookup), reproducing exactly what
    // a real `which bwrap` failure looks like to that try/catch, and answers normally for
    // every other call (the real claude invocation this should still fall through to).
    const result = await withMockedClient(
      (bin, args) => {
        if (bin === 'which') throw new Error('which: bwrap: command not found');
        capturedBin = bin;
        return JSON.stringify({ result: 'ok' });
      },
      async ({ callOnce }) => callOnce({ prompt: 'hello', sandbox: { readOnlyBinds: [], writableBinds: [] } }),
    );
    assert.equal(capturedBin, 'claude', 'must fall back to invoking claude directly, not fail the whole call');
    assert.equal(result.sandboxUnavailable, true);
  });
});

test('callOnce runs the child process in the isolated scratch dir by default, but a caller-supplied cwd overrides it (e.g. Discuss sessions granting real file access)', async () => {
  await withEnv({ CLAUDE_CODE_OAUTH_TOKEN: 'fake-token' }, async () => {
    const realProjectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-client-cwd-test-'));
    let capturedCwd = null;
    try {
      await withMockedClient(
        (bin, args, opts) => { capturedCwd = opts.cwd; return JSON.stringify({ result: 'ok' }); },
        async ({ callOnce }) => { await callOnce({ prompt: 'hi', cwd: realProjectDir }); },
      );
      assert.equal(capturedCwd, realProjectDir);
    } finally {
      fs.rmSync(realProjectDir, { recursive: true, force: true });
    }
  });
});

test('callOnce strips ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN from the child env even when present in the parent process -- the auth-precedence footgun this module exists to close', async () => {
  await withEnv({ CLAUDE_CODE_OAUTH_TOKEN: 'fake-token', ANTHROPIC_API_KEY: 'sk-should-never-reach-child', ANTHROPIC_AUTH_TOKEN: 'bearer-should-never-reach-child' }, async () => {
    let capturedEnv = null;
    await withMockedClient(
      (bin, args, opts) => { capturedEnv = opts.env; return JSON.stringify({ result: 'ok' }); },
      async ({ callOnce }) => { await callOnce({ prompt: 'hi' }); },
    );
    assert.equal(capturedEnv.ANTHROPIC_API_KEY, undefined);
    assert.equal(capturedEnv.ANTHROPIC_AUTH_TOKEN, undefined);
    assert.equal(capturedEnv.CLAUDE_CODE_OAUTH_TOKEN, 'fake-token', 'the subscription token itself must still reach the child');
  });
});

test('callOnce surfaces a clear error when the CLI exits non-zero', async () => {
  await withEnv({ CLAUDE_CODE_OAUTH_TOKEN: 'fake-token' }, async () => {
    await withMockedClient(
      () => { const e = new Error('boom'); e.stderr = 'auth error: token expired'; throw e; },
      async ({ callOnce }) => {
        await assert.rejects(() => callOnce({ prompt: 'hi' }), /claude -p failed.*token expired/s);
      },
    );
  });
});

test('callOnce surfaces a clear error when stdout is not valid JSON', async () => {
  await withEnv({ CLAUDE_CODE_OAUTH_TOKEN: 'fake-token' }, async () => {
    await withMockedClient(
      () => 'not json at all',
      async ({ callOnce }) => {
        await assert.rejects(() => callOnce({ prompt: 'hi' }), /non-JSON output/);
      },
    );
  });
});

test('call() retries on a degenerate (empty) response and gives up after maxRetries', async () => {
  await withEnv({ CLAUDE_CODE_OAUTH_TOKEN: 'fake-token' }, async () => {
    let calls = 0;
    const result = await withMockedClient(
      () => { calls++; return JSON.stringify({ result: '' }); },
      ({ call }) => call({ prompt: 'hi' }, 2),
    );
    assert.equal(calls, 3, 'initial attempt + 2 retries');
    assert.equal(result.degenerate, 'empty');
  });
});

test('call() succeeds immediately on a real response, no retries spent', async () => {
  await withEnv({ CLAUDE_CODE_OAUTH_TOKEN: 'fake-token' }, async () => {
    let calls = 0;
    const result = await withMockedClient(
      () => { calls++; return JSON.stringify({ result: 'a real, non-degenerate response here' }); },
      ({ call }) => call({ prompt: 'hi' }, 2),
    );
    assert.equal(calls, 1);
    assert.equal(result.degenerate, null);
    assert.equal(result.response, 'a real, non-degenerate response here');
  });
});

// Regression, 2026-08-24: model/effort/timeoutMs were silently dropped by majorityVote()
// -- a model-profile-registry.js profile naming a specific model had no way to actually
// reach a vote, since majorityVote is review-task.js's only entry point into this module.
test('majorityVote() forwards a model override into the real CLI invocation for every vote', async () => {
  await withEnv({ CLAUDE_CODE_OAUTH_TOKEN: 'fake-token' }, async () => {
    const capturedArgsPerCall = [];
    await withMockedClient(
      (bin, args) => { capturedArgsPerCall.push(args); return JSON.stringify({ result: 'APPROVE: looks correct' }); },
      async ({ majorityVote }) => {
        const classify = (text) => (text.includes('APPROVE') ? 'approve' : null);
        await majorityVote({ prompt: 'x', classify, n: 3, minAgreeing: 2, model: 'claude:opus' });
      },
    );
    assert.ok(capturedArgsPerCall.length >= 2, 'early-exit still needs at least 2 votes to reach minAgreeing');
    for (const args of capturedArgsPerCall) {
      const modelIdx = args.indexOf('--model');
      assert.ok(modelIdx !== -1, 'every vote must pass --model');
      assert.equal(args[modelIdx + 1], 'claude:opus');
    }
  });
});

test('module exports the same shape as local-client.js so it is a drop-in swap at the injection points', () => {
  const claudeClient = requireFreshClaudeClient();
  for (const key of ['call', 'callOnce', 'majorityVote', 'detectDegenerate']) {
    assert.equal(typeof claudeClient[key], 'function', `missing or non-function export: ${key}`);
  }
});

// 2026-08-29 (performance_fix AC-4): majorityVote() had drifted out of parity with
// local-client.js's -- no per-vote try/catch, no voteErrors, no early-exit. These pin the
// restored behavior (and why the loop stays sequential rather than Promise.all).
test('majorityVote() early-exits as soon as a verdict reaches minAgreeing -- does not pay for every vote', async () => {
  await withEnv({ CLAUDE_CODE_OAUTH_TOKEN: 'fake-token' }, async () => {
    let callCount = 0;
    await withMockedClient(
      () => { callCount += 1; return JSON.stringify({ result: 'APPROVE: fine' }); },
      async ({ majorityVote }) => {
        const classify = (t) => (t.includes('APPROVE') ? 'approve' : null);
        const r = await majorityVote({ prompt: 'x', classify, n: 5, minAgreeing: 2 });
        assert.equal(r.verdict, 'approve');
        assert.equal(r.confident, true);
      },
    );
    assert.equal(callCount, 2, 'stopped after 2 agreeing votes even though n=5');
  });
});

test('majorityVote() records a hard-failed vote in voteErrors and keeps going with the rest', async () => {
  await withEnv({ CLAUDE_CODE_OAUTH_TOKEN: 'fake-token' }, async () => {
    let callCount = 0;
    await withMockedClient(
      () => {
        callCount += 1;
        if (callCount === 1) throw new Error('claude CLI exited 1: network unreachable');
        return JSON.stringify({ result: 'APPROVE: fine' });
      },
      async ({ majorityVote }) => {
        const classify = (t) => (t.includes('APPROVE') ? 'approve' : null);
        const r = await majorityVote({ prompt: 'x', classify, n: 3, minAgreeing: 2 });
        assert.equal(r.verdict, 'approve', 'the two surviving votes still form a majority');
        assert.equal(r.confident, true);
        assert.equal(r.realVoteCount, 2);
        assert.equal(r.voteErrors.length, 1);
        assert.match(r.voteErrors[0], /network unreachable/);
      },
    );
    assert.equal(callCount, 3, '1 failed + 2 that reached minAgreeing');
  });
});

test('majorityVote() rethrows only when EVERY vote hard-fails (a real infra failure, not "inconclusive")', async () => {
  await withEnv({ CLAUDE_CODE_OAUTH_TOKEN: 'fake-token' }, async () => {
    await withMockedClient(
      () => { throw new Error('claude CLI exited 1: service unavailable'); },
      async ({ majorityVote }) => {
        const classify = () => 'approve';
        await assert.rejects(
          majorityVote({ prompt: 'x', classify, n: 3, minAgreeing: 2 }),
          /service unavailable/,
        );
      },
    );
  });
});

// --- side-finding capture (2026-09-05) -----------------------------------------------

function sideFindingInboxFiles(dir) {
  const inbox = path.join(dir, 'queue', 'side-findings-inbox');
  if (!fs.existsSync(inbox)) return [];
  return fs.readdirSync(inbox).map((f) => JSON.parse(fs.readFileSync(path.join(inbox, f), 'utf8')));
}

test('callOnce injects the SIDE-FINDING instruction into the prompt by default', async () => {
  await withEnv({ CLAUDE_CODE_OAUTH_TOKEN: 'fake-token' }, async () => {
    let capturedArgs = null;
    await withMockedClient(
      (bin, args) => { capturedArgs = args; return JSON.stringify({ result: 'ok' }); },
      async ({ callOnce }) => { await callOnce({ prompt: 'do the task' }); },
    );
    assert.match(lastStdinInput, /SIDE-FINDING:/);
  });
});

test('callOnce does not inject when allowSideFindings is false', async () => {
  await withEnv({ CLAUDE_CODE_OAUTH_TOKEN: 'fake-token' }, async () => {
    let capturedArgs = null;
    await withMockedClient(
      (bin, args) => { capturedArgs = args; return JSON.stringify({ result: 'ok' }); },
      async ({ callOnce }) => { await callOnce({ prompt: 'classify this', allowSideFindings: false }); },
    );
    assert.doesNotMatch(lastStdinInput, /SIDE-FINDING/);
  });
});

test('call() extracts a SIDE-FINDING block from the response, returns cleaned text, and files it to the inbox', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-client-sf-test-'));
  await withEnv({ CLAUDE_CODE_OAUTH_TOKEN: 'fake-token', AGENT_MANAGER_PIPELINE_DIR: dir, AGENT_MANAGER_REPO_ROOT: dir }, async () => {
    await withMockedClient(
      () => JSON.stringify({ result: 'Real answer.\n\nSIDE-FINDING: Something worth a look\nBody of the finding.' }),
      async ({ call }) => {
        const result = await call({ prompt: 'go', source: 'chat' });
        assert.equal(result.response.includes('SIDE-FINDING'), false);
        assert.match(result.response, /Real answer\./);
      },
    );
    const files = sideFindingInboxFiles(dir);
    assert.equal(files.length, 1);
    assert.equal(files[0].title, 'Something worth a look');
    assert.equal(files[0].source, 'chat');
  });
});

// --- incident amplification (2026-09-08) -----------------------------------------------

test('callOnce does not inject AMPLIFY by default (allowAmplification defaults false)', async () => {
  await withEnv({ CLAUDE_CODE_OAUTH_TOKEN: 'fake-token' }, async () => {
    let capturedArgs = null;
    await withMockedClient(
      (bin, args) => { capturedArgs = args; return JSON.stringify({ result: 'ok' }); },
      async ({ callOnce }) => { await callOnce({ prompt: 'do the task' }); },
    );
    assert.doesNotMatch(lastStdinInput, /AMPLIFY:/);
  });
});

test('callOnce injects AMPLIFY when allowAmplification is true', async () => {
  await withEnv({ CLAUDE_CODE_OAUTH_TOKEN: 'fake-token' }, async () => {
    let capturedArgs = null;
    await withMockedClient(
      (bin, args) => { capturedArgs = args; return JSON.stringify({ result: 'ok' }); },
      async ({ callOnce }) => { await callOnce({ prompt: 'do the task', allowAmplification: true }); },
    );
    assert.match(lastStdinInput, /AMPLIFY:/);
  });
});

test('call() extracts an AMPLIFY block, runs a real sweep, and files one side-finding per matched site', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-client-ia-test-'));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-client-ia-root-'));
  fs.writeFileSync(path.join(root, 'site-a.js'), "status: 'requeued'\n");
  await withEnv({
    CLAUDE_CODE_OAUTH_TOKEN: 'fake-token', AGENT_MANAGER_PIPELINE_DIR: dir, AGENT_MANAGER_REPO_ROOT: root,
    AGENT_MANAGER_GREP_DIRS: '.',
  }, async () => {
    await withMockedClient(
      () => JSON.stringify({ result: `Real answer.\n\nAMPLIFY: root cause\nQUERY: status: '\nDIR: .` }),
      async ({ call }) => {
        const result = await call({ prompt: 'go', source: 'chat', allowAmplification: true });
        assert.equal(result.response.includes('AMPLIFY'), false);
        assert.match(result.response, /Real answer\./);
      },
    );
    const files = sideFindingInboxFiles(dir);
    assert.equal(files.length, 1);
    assert.match(files[0].title, /site-a\.js/);
    assert.equal(files[0].source, 'chat');
  });
});

test('call() never extracts AMPLIFY when allowAmplification is not set, even if the response happens to contain the marker text', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-client-ia-test-'));
  await withEnv({ CLAUDE_CODE_OAUTH_TOKEN: 'fake-token', AGENT_MANAGER_PIPELINE_DIR: dir, AGENT_MANAGER_REPO_ROOT: dir }, async () => {
    await withMockedClient(
      () => JSON.stringify({ result: 'AMPLIFY: should not be extracted\nQUERY: x' }),
      async ({ call }) => {
        const result = await call({ prompt: 'go', source: 'chat' });
        assert.match(result.response, /AMPLIFY: should not be extracted/);
      },
    );
    assert.equal(sideFindingInboxFiles(dir).length, 0);
  });
});

// --- concept-build self-report (2026-09-06) -------------------------------------------

test('callOnce does NOT inject CONCEPT-BUILD when no conceptId is given', async () => {
  await withEnv({ CLAUDE_CODE_OAUTH_TOKEN: 'fake-token' }, async () => {
    let capturedArgs = null;
    await withMockedClient(
      (bin, args) => { capturedArgs = args; return JSON.stringify({ result: 'ok' }); },
      async ({ callOnce }) => { await callOnce({ prompt: 'do the task' }); },
    );
    assert.doesNotMatch(lastStdinInput, /CONCEPT-BUILD/);
  });
});

test('callOnce injects the CONCEPT-BUILD instruction when conceptId is set', async () => {
  await withEnv({ CLAUDE_CODE_OAUTH_TOKEN: 'fake-token' }, async () => {
    let capturedArgs = null;
    await withMockedClient(
      (bin, args) => { capturedArgs = args; return JSON.stringify({ result: 'ok' }); },
      async ({ callOnce }) => { await callOnce({ prompt: 'do the task', conceptId: 'concept-foo-abc' }); },
    );
    assert.match(lastStdinInput, /CONCEPT-BUILD:/);
  });
});

test('call() extracts a CONCEPT-BUILD report and records the tally on concepts.json', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-client-cb-test-'));
  const { createConcept } = require('./concepts.js');
  const concept = createConcept({ name: 'Claude concept' }, dir);
  await withEnv({ CLAUDE_CODE_OAUTH_TOKEN: 'fake-token', AGENT_MANAGER_PIPELINE_DIR: dir, AGENT_MANAGER_REPO_ROOT: dir }, async () => {
    await withMockedClient(
      () => JSON.stringify({ result: 'Done.\n\nCONCEPT-BUILD: scratch | Wrote this fresh, no reference.' }),
      async ({ call }) => {
        const result = await call({ prompt: 'go', conceptId: concept.id });
        assert.equal(result.response.includes('CONCEPT-BUILD'), false);
      },
    );
    const updated = JSON.parse(fs.readFileSync(path.join(dir, 'concepts.json'), 'utf8')).concepts.find((c) => c.id === concept.id);
    assert.equal(updated.builtFromScratchCount, 1);
  });
});

// Turn-limit path: when the CLI exhausts its turn budget it comes back with a
// stop_reason that is NOT the caller's fault and retrying cannot help -- call()
// must surface a distinct, catchable error (code 'DRAFT_TURN_LIMIT_EXCEEDED') and
// must NOT burn its retry budget on it.
//
// 2026-09-14: un-skipped now that the sibling task ("Add DRAFT_MAX_TURNS ceiling +
// turn-limit error to claude-client.js") has landed. Per this test's own original
// TODO, the stub needed adjusting to match the real trigger condition
// (callOnce's `parsed.stop_reason === 'tool_use' && parsed.num_turns >=
// effectiveMaxTurns`, not the placeholder `stop_reason: 'end_turn'` / `numTurns`
// (camelCase) this was originally written with, which would never have matched).
// call({prompt:'hi'}, 2) passes no maxTurns, so effectiveMaxTurns defaults to
// min(1, DRAFT_MAX_TURNS) = 1 -- num_turns: 5 clears that easily.
//
// "must NOT burn its retry budget on it" (the second half of this test's name) holds
// structurally, not via an explicit catch-and-rethrow: call()'s retry loop has no
// try/catch around callOnce() at all, so ANY thrown error -- this one included --
// already propagates straight out on the first attempt, consuming none of maxRetries.
// Confirmed the same holds for every real caller of call()/claude-client.js
// (research-agentic-draft.js, decompose-pass.js in the agent-manager-hub-tasks plugin):
// none wraps it in a retry loop of
// their own either. The sibling sub-task asking to "catch the DRAFT_TURN_LIMIT_EXCEEDED
// error... and rethrow immediately without consuming retry attempts" needed no source
// change as a result -- only this test, proving the already-correct behavior.
test('call() throws DRAFT_TURN_LIMIT_EXCEEDED (code) and does not retry a turn-limit stop_reason', async () => {
  let calls = 0;
  await withEnv({ CLAUDE_CODE_OAUTH_TOKEN: 'fake-token' }, async () => {
    await withMockedClient(
      () => {
        calls++;
        return JSON.stringify({
          result: 'Reached maximum number of turns (5) for this conversation.',
          stop_reason: 'tool_use',
          num_turns: 5,
          session_id: 's1',
        });
      },
      async ({ call }) => {
        await assert.rejects(
          () => call({ prompt: 'hi' }, 2),
          (err) => {
            assert.equal(err.code, 'DRAFT_TURN_LIMIT_EXCEEDED');
            return true;
          },
        );
      },
    );
    assert.equal(calls, 1, 'a turn-limit response must not be retried -- exactly one execFileSync call');
  });
});

// The normal path must be untouched by the turn-limit handling: a healthy
// end_turn response resolves through call()'s success path exactly as before,
// with no retries spent.
test('call() returns a normal stop_reason end_turn response through the success path, no retries', async () => {
  let calls = 0;
  await withEnv({ CLAUDE_CODE_OAUTH_TOKEN: 'fake-token' }, async () => {
    const result = await withMockedClient(
      () => {
        calls++;
        return JSON.stringify({
          result: 'a normal, complete response here',
          stop_reason: 'end_turn',
          numTurns: 1,
          session_id: 's1',
        });
      },
      ({ call }) => call({ prompt: 'hi' }, 2),
    );
    assert.equal(calls, 1, 'a clean end_turn response must not be retried');
    assert.equal(result.degenerate, null);
    assert.equal(result.response, 'a normal, complete response here');
    assert.equal(result.sessionId, 's1');
  });
});

// 2026-12-07: the prompt travels on stdin, not argv. A 500 KB prompt must arrive intact and no
// argv element may approach the kernel's per-argument limit (the E2BIG failure in the Grill).
test('callOnce delivers a 500 KB prompt on stdin intact, with no argv element over 4 KB', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-client-stdin-test-'));
  const script = path.join(dir, 'fake-claude.js');
  fs.writeFileSync(script, `#!${process.execPath}
let d = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { d += c; });
process.stdin.on('end', () => {
  const argvMax = Math.max(...process.argv.map((a) => Buffer.byteLength(a)));
  process.stdout.write(JSON.stringify({ result: JSON.stringify({ bytes: Buffer.byteLength(d), argvMax }), stop_reason: 'end_turn', num_turns: 1, session_id: 's' }));
});
`, { mode: 0o755 });
  try {
    const prompt = 'x'.repeat(500 * 1024);
    await withEnv({ CLAUDE_CODE_OAUTH_TOKEN: 'fake-token', CLAUDE_CLI_BIN: script }, async () => {
      const { callOnce } = requireFreshClaudeClient();
      const result = await callOnce({ prompt, allowSideFindings: false });
      const seen = JSON.parse(result.response);
      assert.equal(seen.bytes, Buffer.byteLength(`${currentDateLineForArgsTests()}\n\n${prompt}`));
      assert.ok(seen.argvMax <= 4096, `largest argv element was ${seen.argvMax} bytes`);
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('describeSpawnFailure leads with the prompt-too-large cause for E2BIG', () => {
  const { describeSpawnFailure } = requireFreshClaudeClient();
  const e = new Error('spawnSync claude E2BIG');
  e.code = 'E2BIG';
  e.status = null;
  e.signal = null;
  e.stderr = 'lanes.js warning: unrelated';
  const text = describeSpawnFailure(e);
  assert.match(text, /^prompt too large for the command line/);
});

// 2026-11-02: describeSpawnFailure -- a killed `claude -p` used to surface as ~2000 characters of
// the prompt (execFileSync's 'Command failed: <bin> <argv>' message) with no exit status or signal.
test('describeSpawnFailure reports the signal for a killed CLI and never the prompt', () => {
  const { describeSpawnFailure } = requireFreshClaudeClient();
  const e = new Error('Command failed: claude -p ' + 'PROMPT-MARKER '.repeat(2200));
  e.status = null;
  e.signal = 'SIGKILL';
  e.stdout = '';
  e.stderr = '';
  const text = describeSpawnFailure(e);
  assert.match(text, /exit=null signal=SIGKILL/);
  assert.match(text, /\(no stderr, no stdout\)/);
  assert.ok(text.length < 600, `expected a short detail, got ${text.length} characters`);
  assert.doesNotMatch(text, /PROMPT-MARKER/);
});

test('describeSpawnFailure keeps stderr visible when stdout is long, and the exit status', () => {
  const { describeSpawnFailure } = requireFreshClaudeClient();
  const e = new Error('Command failed: claude -p x');
  e.status = 1;
  e.stdout = 'o'.repeat(5000);
  e.stderr = 'auth error: token expired';
  const text = describeSpawnFailure(e);
  assert.match(text, /exit=1 signal=null/);
  assert.match(text, /stderr: auth error: token expired/);
  assert.ok(text.length < 3300);
});

test('describeSpawnFailure keeps a short spawn message such as ETIMEDOUT and the error code', () => {
  const { describeSpawnFailure } = requireFreshClaudeClient();
  const e = new Error('spawnSync claude ETIMEDOUT');
  e.code = 'ETIMEDOUT';
  const text = describeSpawnFailure(e);
  assert.match(text, /code=ETIMEDOUT/);
  assert.match(text, /message: spawnSync claude ETIMEDOUT/);
});

test('callOnce rejects a killed CLI with exit status and signal, without the prompt text', async () => {
  await withEnv({ CLAUDE_CODE_OAUTH_TOKEN: 'fake-token' }, async () => {
    await withMockedClient(
      (bin, args) => {
        const e = new Error('Command failed: ' + bin + ' ' + args.join(' '));
        e.status = null;
        e.signal = 'SIGKILL';
        throw e;
      },
      async ({ callOnce }) => {
        await assert.rejects(
          () => callOnce({ prompt: 'SECRET-PROMPT-TEXT '.repeat(500) }),
          (err) => {
            assert.match(err.message, /^claude -p failed: exit=null signal=SIGKILL/);
            assert.doesNotMatch(err.message, /SECRET-PROMPT-TEXT/);
            return true;
          },
        );
      },
    );
  });
});

test('callOnce still maps a stdout turn-limit message to DRAFT_TURN_LIMIT_EXCEEDED when stderr is also present', async () => {
  await withEnv({ CLAUDE_CODE_OAUTH_TOKEN: 'fake-token' }, async () => {
    await withMockedClient(
      () => {
        const e = new Error('Command failed: claude -p x');
        e.status = 1;
        e.stdout = "Error: max turns reached (1)";
        e.stderr = 'some warning';
        throw e;
      },
      async ({ callOnce }) => {
        await assert.rejects(() => callOnce({ prompt: 'hi' }), (err) => err.code === 'DRAFT_TURN_LIMIT_EXCEEDED');
      },
    );
  });
});

// A failure that names only the output token limit (no turn wording) still reaches the token branch.
test('callOnce still reports a failure that names only the output token limit as the output token limit', async () => {
  await withEnv({ CLAUDE_CODE_OAUTH_TOKEN: 'fake-token' }, async () => {
    await withMockedClient(
      () => {
        const e = new Error('Command failed: claude -p x');
        e.status = 1;
        e.stdout = '{"modelUsage":{"m":{"maxOutputTokens":128000}},"is_error":true,"stop_reason":"max_tokens"}';
        throw e;
      },
      async ({ callOnce }) => {
        await assert.rejects(() => callOnce({ prompt: 'hi' }), (err) => err.kind === 'max_tokens' && err.code === undefined);
      },
    );
  });
});

// Seen live 2026-12-28 in a chat: the envelope of a call that ran out of turns also names maxOutputTokens, and was reported as an output token limit.
test('callOnce reads the JSON envelope of a call that ran out of turns as the turn limit, not the output token limit', async () => {
  await withEnv({ CLAUDE_CODE_OAUTH_TOKEN: 'fake-token' }, async () => {
    for (const said of ['"terminal_reason":"max_turns"', '"errors":["Reached maximum number of turns (20)"]']) {
      await withMockedClient(
        () => {
          const e = new Error('Command failed: claude -p x');
          e.status = 1;
          e.stdout = `{"modelUsage":{"m":{"maxOutputTokens":128000}},"is_error":true,${said}}`;
          throw e;
        },
        async ({ callOnce }) => {
          await assert.rejects(() => callOnce({ prompt: 'hi' }), (err) => err.code === 'DRAFT_TURN_LIMIT_EXCEEDED' && err.kind === 'turn_limit');
        },
      );
    }
  });
});

// A run can end with exit code 0 and still say it failed; its error text was returned as the answer.
test('callOnce throws the error text of a run that says is_error, also with exit code 0', async () => {
  await withEnv({ CLAUDE_CODE_OAUTH_TOKEN: 'fake-token' }, async () => {
    await withMockedClient(
      () => '{"is_error":true,"result":"You have hit your limit, resets 3pm"}',
      async ({ callOnce }) => {
        await assert.rejects(() => callOnce({ prompt: 'hi' }), /reported an error: You have hit your limit/);
      },
    );
    await withMockedClient(
      () => '{"is_error":false,"result":"fine"}',
      async ({ callOnce }) => assert.equal((await callOnce({ prompt: 'hi' })).response, 'fine'),
    );
  });
});
