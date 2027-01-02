'use strict';

// Thin wrapper over the `claude` CLI's non-interactive mode (`claude -p`), matching
// local-client.js's exact interface (`{ call, callOnce, majorityVote, detectDegenerate }`)
// so it's a drop-in swap for `localCall`/`localMajorityVote` at local-draft.js's and
// review-task.js's existing injection points (`draftTask(task, { localCall = call, ... })`)
// -- see model-provider.js for the per-task-source selection that actually wires this in.
//
// The whole point of this module is running against a Claude Pro/Max/Team/Enterprise
// SUBSCRIPTION, never the metered pay-per-token Console API -- see ADR-none-yet /
// 2026-08-16 session notes. Two real footguns make that easy to get wrong silently:
//
//   1. `claude --bare` (the CLI's own documented recommendation for scripted/CI use,
//      for faster startup and determinism) does NOT read CLAUDE_CODE_OAUTH_TOKEN at
//      all -- only ANTHROPIC_API_KEY. Passing --bare here would silently either fail
//      auth or, worse, pick up a stray ANTHROPIC_API_KEY and bill the metered API
//      instead. This module deliberately never passes --bare.
//   2. Auth precedence: if ANTHROPIC_API_KEY (or ANTHROPIC_AUTH_TOKEN) is present in
//      the environment AT ALL, Claude Code uses it INSTEAD of the subscription OAuth
//      token, automatically, with no prompt, in non-interactive mode -- "the key is
//      always used when present" per the CLI's own auth-precedence docs. That is
//      exactly the "get hit with API usage bills" outcome this integration exists to
//      avoid. So: refuse to run at all if CLAUDE_CODE_OAUTH_TOKEN isn't set (fail
//      loud, not a silent fallback), AND strip ANTHROPIC_API_KEY/ANTHROPIC_AUTH_TOKEN
//      from the CHILD PROCESS's env unconditionally, regardless of why they might be
//      set in the pipeline's own environment for some unrelated reason.

const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { detectDegenerate } = require('./local-client.js');
const { usageHeaders: buildUsageHeaders } = require('./usage-headers.js');
const { wrapWithSandbox } = require('./sandbox.js');
const { currentDateLine } = require('./current-date-line.js');
const { injectSideFindingInstruction, extractSideFindings, writeSideFindingInbox } = require('./side-finding.js');
const { injectAmplificationInstruction, extractAmplificationRequests } = require('./incident-amplification-marker.js');
const { runAmplificationSweep } = require('./incident-amplification.js');
const { injectConceptBuildInstruction, extractConceptBuildReport, recordConceptBuildTally } = require('./concepts.js');

const CLAUDE_BIN = process.env.CLAUDE_CLI_BIN || 'claude';
const MODEL = process.env.CLAUDE_MODEL || 'sonnet';
// Claude Code turns can legitimately run minutes on hard tasks per its own docs, but
// every call here is --max-turns 1 with no tools -- a single completion, not an agentic
// loop -- so this is sized closer to local-client.js's own REQUEST_TIMEOUT_MS (240s)
// than to an open-ended agent run. Configurable for slower/loaded accounts.
const REQUEST_TIMEOUT_MS = Number(process.env.CLAUDE_TIMEOUT_MS) || 300_000;
const MAX_BUDGET_USD = process.env.CLAUDE_MAX_BUDGET_USD || '';
// Hard ceiling on --max-turns for the claude -p draft call.
// Brain-dump bd-1788707820332: a 61-turn / $2.68 runaway draft showed the draft
// path needs a bounded default. Override via env if a specific workflow
// genuinely needs more (the cap is a ceiling, not a target -- smaller caller
// values are always preserved).
const DRAFT_MAX_TURNS = Number(process.env.DRAFT_MAX_TURNS) || 20;
// Bounds what a read-only tool under --permission-mode dontAsk's "read-only command
// set" carve-out could see, regardless of --allowedTools -- an empty scratch dir has
// nothing sensitive in it even if some read-only capability slips through. Defense in
// depth, not the primary control (the primary control is not granting tools at all).
// A caller that explicitly wants real tool access against a real project (see
// callOnce's own `cwd` param) is deliberately opting out of this isolation -- that's
// the whole point of passing both allowedTools and cwd together.
const CLAUDE_CWD = process.env.CLAUDE_CWD || path.join(os.tmpdir(), 'agent-manager-claude-client-scratch');

function assertSubscriptionAuthAvailable() {
  if (!process.env.CLAUDE_CODE_OAUTH_TOKEN) {
    throw new Error(
      'claude-client.js: CLAUDE_CODE_OAUTH_TOKEN is not set (it may have been cleared from the dashboard). Generate a subscription-billed, ' +
      'non-interactive token once with `claude setup-token` (requires being logged into a ' +
      'Pro/Max/Team/Enterprise account) and export it as CLAUDE_CODE_OAUTH_TOKEN before ' +
      'starting the pipeline. This module refuses to call `claude -p` without it rather than ' +
      'risk silently falling through to metered API billing -- see this file\'s header comment.'
    );
  }
}

// Returns a copy of process.env with ANTHROPIC_API_KEY/ANTHROPIC_AUTH_TOKEN removed --
// unconditionally, not just when CLAUDE_CODE_OAUTH_TOKEN is also present -- because
// Claude Code's own auth precedence puts either of those ABOVE the subscription OAuth
// token. Warns (does not throw) when it actually had to strip something: stripping
// already neutralizes the billing risk for this one subprocess call, and a leftover
// ANTHROPIC_API_KEY in the parent shell may exist for an entirely unrelated tool --
// throwing here would break the whole pipeline over something already handled.
function buildChildEnv() {
  const env = { ...process.env };
  const stripped = [];
  for (const key of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN']) {
    if (env[key]) {
      delete env[key];
      stripped.push(key);
    }
  }
  if (stripped.length > 0) {
    console.error(`[claude-client] stripped ${stripped.join(', ')} from the child process's env to force subscription billing via CLAUDE_CODE_OAUTH_TOKEN (see this file's header comment)`);
  }
  return env;
}

// The five variables that choose another account than the subscription login. Any one set and non-empty refuses.
const NON_LOGIN_ACCOUNT_VARS = ['ANTHROPIC_PROFILE', 'ANTHROPIC_FEDERATION_RULE_ID', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY'];
// The subscription plans that count as a subscription login (compared in lower case).
const SUBSCRIPTION_TYPES = ['pro', 'max', 'team', 'enterprise'];

// Verifies the machine's `claude` CLI is logged into a subscription (Pro/Max/Team/Enterprise),
// not the metered Console API. Runs `claude auth status` and inspects the parsed JSON for
// the four fields that distinguish a subscription login from an API-key login or a logged-out
// state. Never includes `email` or `organisation` (or any other raw status field) in error
// messages or logs -- those are PII and not relevant to the billing question.
function assertSubscriptionLogin(workDir) {
  for (const name of NON_LOGIN_ACCOUNT_VARS) {
    if (process.env[name]) throw new Error(`claude-client.js: no subscription login: ${name} is set`);
  }
  let raw;
  try {
    raw = execFileSync(CLAUDE_BIN, ['auth', 'status'], { encoding: 'utf8', timeout: REQUEST_TIMEOUT_MS, env: buildChildEnv(), cwd: workDir });
  } catch (e) {
    throw new Error('claude-client.js: no subscription login: status command failed');
  }
  let status;
  try {
    status = JSON.parse(raw);
  } catch (e) {
    throw new Error('claude-client.js: no subscription login: status is not JSON');
  }
  if (!status || typeof status !== 'object' || Array.isArray(status)) {
    throw new Error('claude-client.js: no subscription login: status is not JSON');
  }
  if (status.loggedIn !== true) {
    throw new Error(`claude-client.js: no subscription login: loggedIn=${status.loggedIn}`);
  }
  if (status.authMethod !== 'claude.ai') {
    throw new Error(`claude-client.js: no subscription login: authMethod=${status.authMethod}`);
  }
  if (status.apiProvider !== 'firstParty') {
    throw new Error(`claude-client.js: no subscription login: apiProvider=${status.apiProvider}`);
  }
  const type = typeof status.subscriptionType === 'string' ? status.subscriptionType.toLowerCase() : '';
  if (!SUBSCRIPTION_TYPES.includes(type)) {
    throw new Error(`claude-client.js: no subscription login: subscriptionType is not one of ${SUBSCRIPTION_TYPES.join(', ')}`);
  }
  return status;
}

// cwd lets a caller run this against a real project directory instead of the
// isolated scratch dir -- e.g. the dashboard's Discuss sessions (2026-08-17, brain-
// dump entry: "Claude in the agent-manager has no access to... the system it's
// housed inside") pass the active project's repoRoot here alongside a read-only
// allowedTools list, so Read/Grep/Glob actually resolve real files instead of an
// empty directory. Falls back to CLAUDE_CWD (the isolated scratch dir) for every
// caller that doesn't explicitly ask for this -- the existing, safer default.
function resolveWorkDir(cwd, subscriptionLogin) {
  const workDir = cwd || CLAUDE_CWD;
  if (subscriptionLogin === true && !process.env.CLAUDE_CODE_OAUTH_TOKEN) {
    // The status runs in the folder the call runs in, because a project's own settings can change the login.
    fs.mkdirSync(workDir, { recursive: true });
    assertSubscriptionLogin(workDir);
    return workDir;
  }
  assertSubscriptionAuthAvailable();
  fs.mkdirSync(workDir, { recursive: true });
  return workDir;
}

// Builds the fully-processed prompt callOnce hands to `claude -p`: the three
// opt-in instructions injected in their original order, then the date-line
// prefix with its blank-line separator. Pure -- no I/O -- so it's testable in
// isolation.
function buildEffectivePrompt({ prompt, allowSideFindings, allowAmplification, conceptId }) {
  // Pipeline-wide side-finding capture (2026-09-05, see side-finding.js's own header) --
  // same treatment as local-client.js's callOnce(), the sibling chokepoint.
  let effectivePrompt = allowSideFindings ? injectSideFindingInstruction(prompt) : prompt;
  // Incident Amplification (2026-09-08) -- opt-in, default false, same reasoning as
  // local-client.js's callOnce().
  if (allowAmplification) effectivePrompt = injectAmplificationInstruction(effectivePrompt);
  if (conceptId) effectivePrompt = injectConceptBuildInstruction(effectivePrompt);
  return `${currentDateLine()}\n\n${effectivePrompt}`;
}

// Builds the exact argv callOnce hands to the `claude` CLI -- the -p base flags
// plus every conditional flag, in the exact order they were inlined in callOnce
// before (HUB0059 2/3 extracted them here so each flag combination's string[] is
// assertable in tests with no live CLI process). Pure except for the single
// process.env.CLAUDE_EFFORT read the inline code already had; MODEL and
// MAX_BUDGET_USD are the same module-level constants the inline code read.
function buildCliArgs({ prompt, model, effort, maxTurns, allowedTools, permissionMode, resume, newSessionId, addDirs }) {
  // Hard ceiling (see DRAFT_MAX_TURNS above, brain-dump bd-1788707820332) -- a
  // caller asking for 61 turns gets 20, a caller asking for 1 keeps 1.
  const effectiveMaxTurns = Math.min(maxTurns, DRAFT_MAX_TURNS);
  const args = [
    '-p',
    '--output-format', 'json',
    '--model', model || MODEL,
    '--max-turns', String(effectiveMaxTurns),
    '--permission-mode', permissionMode,
  ];
  // low/medium/high/xhigh/max -- see CLI --effort. Falls back to the CLI's own default
  // (currently "high") when neither the call site nor CLAUDE_EFFORT sets one, same
  // "don't invent a value the caller didn't ask for" reasoning as `model` above.
  const effortLevel = effort || process.env.CLAUDE_EFFORT;
  if (effortLevel) args.push('--effort', effortLevel);
  // No --allowedTools by default -- this module is used as a plain text-completion
  // backend (drafting/critiquing/reviewing prompt text), the same shape as Ollama's
  // /api/generate, not an agentic session. Callers that genuinely need tool access can
  // pass allowedTools explicitly.
  //
  // But leaving tools implicitly available (the CLI's own default) combined with
  // --max-turns 1 is a live footgun, confirmed 2026-08-16: a prompt that reads as a
  // request to go investigate something (a Discuss reply like "please look it up and
  // see if we can find usable information") pushes the model to attempt a built-in
  // tool call (e.g. WebFetch) as its one turn instead of returning text, and the CLI
  // then exits with "Reached maximum number of turns (1)" -- the raw JSON of that
  // error is what a caller (e.g. discuss_sessions.py) sees, with no completion at all.
  // When the caller hasn't opted into tools via allowedTools, explicitly pass
  // `--tools ''` (the CLI's own documented way to disable the built-in set entirely,
  // distinct from --allowedTools which only narrows an already-available set) so a
  // plain-text-completion call can never spend its single turn attempting a tool call
  // it was never meant to have.
  if (allowedTools) {
    args.push('--allowedTools', allowedTools);
  } else {
    // --restricted: without it the CLI attaches a file of this machine wherever the prompt says @/path, also with no tools, and a
    // prompt can hold a stranger's words (tried with a marker file 2026-12-29).
    args.push('--tools', '', '--restricted');
  }
  if (MAX_BUDGET_USD) args.push('--max-budget-usd', MAX_BUDGET_USD);
  // 2026-08-24 (Chat panel, Brain Dump #153: "very similar to the claude terminal I have
  // been using externally") -- resume threads --resume <sessionId> so the CLI's OWN
  // session storage carries real conversation context forward between calls, instead of
  // every caller having to rebuild a full prompt+transcript from scratch each turn the
  // way discuss_sessions.py's Discuss/Grill callers already do. `result.sessionId` from a
  // prior callOnce() (parsed.session_id, already returned below) is what a caller passes
  // back in here for its next message.
  if (resume) args.push('--resume', resume);
  // newSessionId: the caller chooses the id of the session this call starts (a UUID), so it can watch and read that session's file
  // while the first answer is still being written.
  else if (newSessionId) args.push('--session-id', newSessionId);
  // addDirs (2026-08-31, system-wide Chat panel): extra directories the `claude` CLI is
  // allowed to Read/Grep/Glob/Edit/Write in, on top of `cwd`. The dashboard's Chat panel
  // roots `cwd` at the agent-manager repo and passes one entry per registered
  // plugin/project repo, so a single conversation can span every codebase the system
  // knows about. Omitted by every other caller -- unchanged single-`cwd` behaviour.
  for (const d of Array.isArray(addDirs) ? addDirs : []) {
    if (d) args.push('--add-dir', d);
  }
  return args;
}

// Builds the failure detail for a failed `claude -p` execFileSync call (2026-11-02, a Chat
// turn died with an empty-output failure and the saved error was ~2000 characters of
// prompt). Node's execFileSync error message is 'Command failed: <bin> <argv>' and argv
// carries the whole prompt, so slicing e.message hid the real cause. This reports the exit
// status, the signal, the error code, then the TAIL of stderr (stdout when stderr is empty),
// and drops any message that carries the command line. Pure, so it is testable without a
// process.
const FAILURE_TAIL_CHARS = 1500;
function describeSpawnFailure(e) {
  const err = e || {};
  const text = (v) => (v == null ? '' : v.toString()).trim();
  const parts = [`exit=${err.status == null ? null : err.status}`, `signal=${err.signal == null ? null : err.signal}`];
  if (err.code) parts.push(`code=${err.code}`);
  const stderr = text(err.stderr);
  const stdout = text(err.stdout);
  // Both tails are kept when both exist: the CLI writes its turn-limit failure to stdout, and the
  // caller's turn-limit check reads this text.
  if (stderr) parts.push(`stderr: ${stderr.slice(-FAILURE_TAIL_CHARS)}`);
  if (stdout) parts.push(`stdout: ${stdout.slice(-FAILURE_TAIL_CHARS)}`);
  if (!stderr && !stdout) parts.push('(no stderr, no stdout)');
  const message = text(err.message);
  if (message && message.length < 300 && !message.includes('\n') && !message.startsWith('Command failed:')) {
    parts.push(`message: ${message}`);
  }
  // E2BIG: the prompt was passed too large for the kernel. Lead with that cause, not with
  // whatever unrelated stderr the CLI printed.
  if (err.code === 'E2BIG') parts.unshift('prompt too large for the command line');
  return parts.join(' ');
}

// Spawns the `claude -p` process and collects its stdout -- the I/O boundary of
// callOnce extracted so it's mockable in tests (stub execFileSync) without a real
// CLI: wraps the command via wrapWithSandbox when `sandbox` is truthy (failing OPEN
// with a flagged sandboxUnavailable return field, matching the prior inline
// behavior), and calls execFileSync with the caller's timeoutMs or the
// REQUEST_TIMEOUT_MS default and the buildChildEnv() env (stripping
// ANTHROPIC_API_KEY/ANTHROPIC_AUTH_TOKEN to force subscription billing). Throws
// exactly as the prior inline code did, including the DRAFT_TURN_LIMIT_EXCEEDED
// remapping for a non-zero exit whose output mentions the turn limit.
function spawnAndCollect(workDir, args, { timeoutMs, sandbox, effectiveMaxTurns, input, usageHeaders = null }) {
  // FF-1/1b: `usageHeaders` is the X-AM-* attribution built by callOnce at the moment of the call.
  // The CLI is spawned (no HTTP of our own), and no supported per-call header channel into it is
  // confirmed yet, so nothing is forwarded to the child; follow-up task: carry these to the gateway.
  void usageHeaders;
  // sandbox (2026-08-24, sandbox.js): only adhoc-agentic-draft.js's agentic call passes
  // this -- the one real Bash-capable, unattended tool-use path in this codebase (see
  // sandbox.js's own header). Every other caller omits it and this branch never runs,
  // completely unchanged behavior. Fails OPEN with a flagged return field, not closed --
  // a hardening layer on top of existing behavior must never become a new single point of
  // failure that halts real work; the caller (adhoc-agentic-draft.js) is responsible for
  // surfacing sandboxUnavailable somewhere visible (task.sandboxUnavailable) rather than
  // silently degrading.
  let execBin = CLAUDE_BIN;
  let execArgs = args;
  let sandboxUnavailable = false;
  if (sandbox) {
    const wrapped = wrapWithSandbox(CLAUDE_BIN, args, { workDir, ...sandbox });
    if (wrapped.available) {
      execBin = wrapped.command;
      execArgs = wrapped.args;
    } else {
      sandboxUnavailable = true;
      console.error('[claude-client] sandbox requested but bwrap is not available on this host -- running unsandboxed (see sandbox.js AGENT_MANAGER_ADHOC_SANDBOX)');
    }
  }

  let stdout;
  try {
    stdout = execFileSync(execBin, execArgs, {
      encoding: 'utf8',
      // timeoutMs lets a caller running a genuinely long agentic session (real
      // Read/Grep/Glob/Edit/Write/Bash investigation + implementation + test runs, not
      // this module's usual single-completion call) override the 300s default sized for
      // that ordinary case -- see adhoc-agentic-draft.js, the first caller that needs it.
      timeout: timeoutMs || REQUEST_TIMEOUT_MS,
      maxBuffer: 32 * 1024 * 1024,
      cwd: workDir,
      env: buildChildEnv(),
      // The prompt is delivered on stdin, not as a -p argument: a large prompt (a Feature Forge
      // Grill over a long checklist) exceeds the kernel's per-argument limit and fails with E2BIG.
      input: input == null ? undefined : input,
    });
  } catch (e) {
    const detail = describeSpawnFailure(e);
    // Non-zero exit whose output mentions the turn limit (the CLI's own
    // "Reached maximum number of turns (N)" failure, confirmed live 2026-08-16)
    // -- surface it as the same structured error as the JSON-parsed path below
    // so a caller can detect exhaustion uniformly instead of pattern-matching
    // free text.
    // The JSON envelope says it as terminal_reason "max_turns" and "Reached maximum number of turns (N)"; it also names maxOutputTokens for every
    // call, so the turn limit is read first and the token test below never sees it.
    if (/(?:max(?:imum)?(?:[ _-]| number of )?turns?|turn budget)/i.test(detail)) {
      const turnLimitErr = new Error(`Draft turn limit exceeded (claude -p non-zero exit): ${detail}`);
      turnLimitErr.code = 'DRAFT_TURN_LIMIT_EXCEEDED';
      turnLimitErr.maxTurns = effectiveMaxTurns;
      turnLimitErr.kind = 'turn_limit';
      throw turnLimitErr;
    }
    // Token-budget exhaustion: the CLI's own "maximum output tokens" failure
    // (confirmed by CLI docs and live 2026-09-15 adhoc runs). Surface it as a
    // distinct, catchable error so a caller can retry with a larger budget
    // instead of treating it as a generic failure.
    if (/(?:max(?:imum)?[ -]?output[ -]?tokens?|max_tokens|output token limit)/i.test(detail)) {
      const tokenLimitErr = new Error(`Claude output token limit exceeded (claude -p non-zero exit): ${detail}`);
      tokenLimitErr.kind = 'max_tokens';
      throw tokenLimitErr;
    }
    // Timeout: the CLI or network timed out. Surface it so a caller can apply
    // a different retry/backoff policy than for credential or truncation errors.
    if (/(?:timed? ?out|ETIMEDOUT|SIGTERM|signal: SIGTERM)/i.test(detail)) {
      const timeoutErr = new Error(`Claude call timed out (claude -p non-zero exit): ${detail}`);
      timeoutErr.kind = 'timeout';
      throw timeoutErr;
    }
    // Credential/auth failure: the CLI reported an auth error (unauthorized,
    // invalid token, login required). Surface it so a caller can fail fast
    // instead of retrying (which won't fix a bad token).
    if (/(?:unauthori[sz]ed|api key|credential|login required|auth fail)/i.test(detail)) {
      const credErr = new Error(`Claude authentication failed (claude -p non-zero exit): ${detail}`);
      credErr.kind = 'credentials';
      throw credErr;
    }
    throw new Error(`claude -p failed: ${detail}`);
  }
  return { stdout, sandboxUnavailable };
}

// Parses the `--output-format json` envelope and builds callOnce's final result
// object -- extracted from callOnce so it's a pure function testable with canned
// JSON fixtures (happy-path, empty-text, tool-use, malformed-JSON). The
// side-finding / amplification / concept-build extraction chain stays in call()
// (this pass does NOT move it); parseAndExtract only parses the envelope, applies
// the JSON-path turn-limit check, and returns the EXACT result object callOnce used
// to return inline, with sandboxUnavailable threaded in from spawnAndCollect.
function parseAndExtract(stdout, { effectiveMaxTurns, sandboxUnavailable }) {
  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch (e) {
    throw new Error(`claude -p returned non-JSON output with --output-format json: ${stdout.slice(0, 500)}`);
  }

  // Turn-limit exhaustion detected in the CLI's own JSON (confirmed live shape:
  // stop_reason "tool_use" with num_turns at the requested ceiling, e.g. 31/31 in
  // the 2026-08-23 adhoc-draft failure) -- throw the structured error here,
  // before the caller can mistake an exhausted run for a completed one. This is
  // the code the retry-exclusion consumer (call()'s loop / adhoc-agentic-draft.js)
  // keys on rather than pattern-matching stop_reason/num_turns itself.
  if (
    parsed.stop_reason === 'tool_use' &&
    parsed.num_turns != null &&
    parsed.num_turns >= effectiveMaxTurns
  ) {
    const turnLimitErr = new Error(
      `Draft turn limit exceeded: ${parsed.num_turns} turns reached the ceiling of ${effectiveMaxTurns}.`
    );
    turnLimitErr.code = 'DRAFT_TURN_LIMIT_EXCEEDED';
    turnLimitErr.maxTurns = effectiveMaxTurns;
    turnLimitErr.numTurns = parsed.num_turns;
    turnLimitErr.kind = 'turn_limit';
    throw turnLimitErr;
  }

  // Token-budget exhaustion: the CLI's own stop_reason "max_tokens" indicates
  // the model hit its output token ceiling. Surface it as a distinct, catchable
  // error so a caller can retry with a larger budget instead of treating it as
  // a generic failure. This is the envelope-path counterpart to the stderr
  // regex check in spawnAndCollect.
  if (parsed.stop_reason === 'max_tokens') {
    const tokenLimitErr = new Error(
      `Claude output token limit exceeded: stop_reason=max_tokens, num_turns=${parsed.num_turns ?? 'unknown'}`
    );
    tokenLimitErr.kind = 'max_tokens';
    tokenLimitErr.stopReason = 'max_tokens';
    tokenLimitErr.numTurns = parsed.num_turns != null ? parsed.num_turns : null;
    throw tokenLimitErr;
  }

  // The CLI says the run failed: its result is then an error text (a usage limit, a server error), never an answer.
  if (parsed.is_error === true) {
    throw new Error(`claude -p reported an error: ${String(parsed.result || parsed.subtype || 'no text').slice(0, 500)}`);
  }

  return {
    response: parsed.result || '',
    thinking: '',
    // total_cost_usd is a client-side estimate per Claude Code's own docs, and is
    // largely moot here anyway since a subscription-authenticated call isn't billed
    // per-token -- kept only as an observability breadcrumb, never treated as billing.
    costUsd: parsed.total_cost_usd,
    sessionId: parsed.session_id,
    // usage: the CLI's own token counts, present only when the CLI gave them. Never a 0 stand-in.
    ...(parsed.usage && typeof parsed.usage === 'object' ? { usage: parsed.usage } : {}),
    // stopReason/numTurns (2026-08-23, Grimmethy: "Fix: Claude agentic adhoc drafts that
    // exhaust their turn budget get blindly retried at the same budget, wasting real
    // spend") -- previously discarded entirely, even though the raw CLI JSON always
    // carries them (confirmed live in a real failure: stop_reason:"tool_use",
    // "num_turns":31). Without these, a caller has no way to tell "ran out of turns
    // mid-investigation" apart from any other incomplete response -- see
    // adhoc-agentic-draft.js's own turn-exhaustion retry, the first real consumer.
    stopReason: parsed.stop_reason || null,
    numTurns: parsed.num_turns != null ? parsed.num_turns : null,
    sandboxUnavailable,
  };
}

async function callOnce({ prompt, model, effort, maxTurns = 1, allowedTools, permissionMode = 'dontAsk', cwd, timeoutMs, sandbox, resume, newSessionId, addDirs, allowSideFindings = true, allowAmplification = false, conceptId = null, consumer, taskId, taskClass, subscriptionLogin = false }) {
  const workDir = resolveWorkDir(cwd, subscriptionLogin);
  const usageHeaders = buildUsageHeaders({ consumer: consumer || 'other:claude-client', taskId, taskClass });
  const datedPrompt = buildEffectivePrompt({ prompt, allowSideFindings, allowAmplification, conceptId });
  // Hard ceiling (see DRAFT_MAX_TURNS above, brain-dump bd-1788707820332) -- a
  // caller asking for 61 turns gets 20, a caller asking for 1 keeps 1. Recomputed
  // here for the turn-limit error paths below; buildCliArgs applies the same ceiling
  // to the --max-turns flag itself.
  const effectiveMaxTurns = Math.min(maxTurns, DRAFT_MAX_TURNS);
  const args = buildCliArgs({
    prompt: datedPrompt,
    model,
    effort,
    maxTurns,
    allowedTools,
    permissionMode,
    resume,
    newSessionId,
    addDirs,
  });

  // The I/O boundary (sandbox wrap, env-strip, execFileSync + the DRAFT_TURN_LIMIT_
  // EXCEEDED remapping) lives in spawnAndCollect; the JSON parse, the JSON-path
  // turn-limit check, and the exact result object (sandboxUnavailable threaded
  // through) live in parseAndExtract. The side-finding / amplification / concept-build
  // extraction chain stays in call() below -- see HUB0059 3/3.
  // User-only settings: a key in a project settings file would otherwise bill claude -p.
  if (subscriptionLogin === true && !process.env.CLAUDE_CODE_OAUTH_TOKEN) args.push('--setting-sources', 'user');
  const { stdout, sandboxUnavailable } = spawnAndCollect(workDir, args, { timeoutMs, sandbox, effectiveMaxTurns, input: datedPrompt, usageHeaders });
  return parseAndExtract(stdout, { effectiveMaxTurns, sandboxUnavailable });
}

// Same retry-on-degenerate shape as local-client.js's call() -- reuses that module's
// detectDegenerate() rather than duplicating the heuristics, since garbage output
// (empty, repeated-character, repetition-loop, non-ascii-gibberish) is a property of
// what counts as a usable response, not of which backend produced it.
async function call(opts, maxRetries = 2) {
  let lastDegenerate = null;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    // A retry goes on in the session the first try made: the CLI refuses a chosen id a second time ("already in use").
    const attemptOpts = attempt > 0 && opts.newSessionId && !opts.resume ? { ...opts, resume: opts.newSessionId } : opts;
    let result = await callOnce(attemptOpts);
    // Same extraction as local-client.js's call() -- see side-finding.js's own header.
    if (opts.allowSideFindings !== false && result.response && result.response.includes('SIDE-FINDING:')) {
      const { cleanText, findings } = extractSideFindings(result.response);
      result = { ...result, response: cleanText };
      if (findings.length) {
        const pipelineDir = process.env.AGENT_MANAGER_PIPELINE_DIR || process.env.AGENT_MANAGER_REPO_ROOT || null;
        for (const finding of findings) {
          writeSideFindingInbox(finding, { source: opts.source || 'claude', taskId: opts.taskId, stage: opts.stage, pipelineDir });
        }
      }
    }
    if (opts.allowAmplification && result.response && result.response.includes('AMPLIFY:')) {
      const { cleanText, requests } = extractAmplificationRequests(result.response);
      result = { ...result, response: cleanText };
      if (requests.length) {
        const pipelineDir = process.env.AGENT_MANAGER_PIPELINE_DIR || process.env.AGENT_MANAGER_REPO_ROOT || null;
        for (const req of requests) {
          runAmplificationSweep({
            rootCauseSummary: req.rootCauseSummary, query: req.query, dir: req.dir,
            excludeFiles: req.exclude, pipelineDir, source: opts.source || 'claude', taskId: opts.taskId,
          });
        }
      }
    }
    if (opts.conceptId && result.response && result.response.includes('CONCEPT-BUILD:')) {
      const { cleanText, report } = extractConceptBuildReport(result.response);
      result = { ...result, response: cleanText };
      if (report) {
        const pipelineDir = process.env.AGENT_MANAGER_PIPELINE_DIR || process.env.AGENT_MANAGER_REPO_ROOT || null;
        recordConceptBuildTally(pipelineDir, opts.conceptId, report.kind);
      }
    }
    const degenerate = detectDegenerate(result.response, { allowEmpty: opts.allowEmpty });
    if (!degenerate) return { ...result, degenerate: null, attempts: attempt + 1 };
    lastDegenerate = degenerate;
  }
  return { response: '', thinking: '', degenerate: lastDegenerate, attempts: maxRetries + 1 };
}

// Mirrors local-client.js's majorityVote() exactly (same signature, same tally logic,
// same per-vote resilience + early-exit + voteErrors) so review-task.js's
// localMajorityVote injection point works unchanged with this module swapped in --
// duplicated rather than imported since local-client.js's version calls its own local
// `call` directly with no injection seam of its own. model/effort/timeoutMs replace
// local-client.js's source/numCtx/numPredict (a Claude Code CLI call, not a raw Ollama
// /api/generate), the only intentional divergence.
//
// 2026-08-29 (performance_fix AC-4 -- "parallelize the sequential vote loop"): kept
// SEQUENTIAL on purpose. Parallel dispatch (Promise.all/allSettled over n calls) would
// (a) discard the early-exit below -- which saves a whole real Claude call, i.e. real
// subscription tokens, in the common minAgreeing-reached-early case -- and (b) with
// Promise.all, reintroduce the exact "one failed vote aborts them all" bug the
// try/catch below exists to prevent. The candidate's own "n x latency" framing assumes
// all n calls always run, which the early-exit makes false; and review here is a
// background pipeline stage, not human-blocking, so wall-clock is the cheap axis. The
// real gap AC-4 sat next to -- this copy having drifted out of parity (no try/catch, no
// voteErrors despite review-task.js reading it, no early-exit) -- is closed instead.
async function majorityVote({ prompt, classify, n = 3, minAgreeing = 2, temperature = 0.2, model, effort, timeoutMs, taskId, stage, consumer = 'review', taskClass, callFn = call }) {
  const votes = [];
  const voteErrors = [];
  for (let i = 0; i < n; i++) {
    let result;
    try {
      // allowSideFindings:false -- a vote is a binary classifier, not an exploratory pass;
      // the SIDE-FINDING channel is pure noise here. Parity with local-client.js's
      // majorityVote (see its note for the needs_clarification_triage incident). taskId/
      // stage still threaded for call()'s hard-failure-audit log.
      result = await callFn({ prompt, think: false, temperature, model, effort, timeoutMs, taskId, stage, consumer, taskClass, allowSideFindings: false }, 1);
    } catch (e) {
      // This ONE vote hard-failed (e.g. a network timeout that survived call()'s own
      // retry above) -- must not abort the other n-1 votes, which may well succeed under
      // exactly the same slow-but-not-dead conditions. See local-client.js's own
      // 2026-08-23 note: 59 of the last 62 real review attempts failed this way, each
      // discarding whatever votes DID land because the first failure killed the whole
      // majorityVote() call outright.
      voteErrors.push(e.message);
      continue;
    }
    if (result.degenerate) continue;
    const verdict = classify(result.response);
    if (verdict) votes.push({ verdict, response: result.response });

    // Early-exit once any verdict has mathematically already secured minAgreeing votes
    // -- no remaining vote can change the outcome (a verdict's count only ever goes UP as
    // more votes come in, so "already >= minAgreeing" is a permanent fact once observed).
    // 2026-08-23, Grimmethy: "Are there opportunities to make the actual review more
    // efficient?" -- the common 2-of-3-agree case was still always paying for a full 3rd
    // real generation call whose result could never change the verdict.
    const earlyCounts = {};
    for (const v of votes) earlyCounts[v.verdict] = (earlyCounts[v.verdict] || 0) + 1;
    if (Object.values(earlyCounts).some((c) => c >= minAgreeing)) break;
  }

  // Only when EVERY vote hard-failed (zero real responses of any kind, not even a
  // degenerate one) is this a genuine infra failure rather than a legitimate "no
  // consensus reached" outcome -- rethrow so the caller's existing infra-requeue
  // detection still catches it, instead of silently reporting a false "inconclusive"
  // verdict for what was actually zero real votes cast.
  if (voteErrors.length === n) {
    throw new Error(voteErrors[voteErrors.length - 1]);
  }

  const tally = {};
  for (const v of votes) tally[v.verdict] = (tally[v.verdict] || 0) + 1;

  let winner = null;
  let winnerCount = 0;
  for (const [verdict, count] of Object.entries(tally)) {
    if (count > winnerCount) {
      winner = verdict;
      winnerCount = count;
    }
  }

  return {
    verdict: winnerCount >= minAgreeing ? winner : null,
    confident: winnerCount >= minAgreeing,
    votes,
    realVoteCount: votes.length,
    requestedVotes: n,
    voteErrors,
  };
}

module.exports = { call, callOnce, majorityVote, detectDegenerate, assertSubscriptionAuthAvailable, describeSpawnFailure };

// CLI: node claude-client.js <request.json>
// request.json: { prompt, model, maxTurns, allowedTools, permissionMode, maxRetries,
//                 cwd, resume, newSessionId, addDirs: [string, ...],
//                 mode: "single" | "majority-vote", classifyMarkers: [string, ...] }
// Writes the JSON result to stdout. Mirrors local-client.js's own CLI shape.
if (require.main === module) {
  const requestPath = process.argv[2];
  if (!requestPath) {
    console.error('usage: node claude-client.js <request.json>');
    process.exit(1);
  }
  const req = JSON.parse(fs.readFileSync(requestPath, 'utf8'));

  (async () => {
    try {
      if (req.mode === 'majority-vote') {
        const markers = req.classifyMarkers || [];
        const minReasoningChars = req.minReasoningChars || 0;
        const classify = require('./lib/vote-marker.js').voteClassifier(markers, minReasoningChars);
        const result = await majorityVote({ ...req, classify });
        process.stdout.write(JSON.stringify(result));
      } else {
        const result = await call(req, req.maxRetries ?? 2);
        process.stdout.write(JSON.stringify(result));
      }
    } catch (err) {
      console.error(err.message);
      process.exit(1);
    }
  })();
}
