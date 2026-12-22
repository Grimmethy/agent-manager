'use strict';

// Build a human-readable gate summary from an executed verification result.
// Routes the result based on whether the failure is genuine (test/command failure) or
// a formatting defect (would have produced [object Object]).

const { renderFailureText, failedEntries, summarizeRunnerFailures } = require('./verification-failure-text.js');

// Classify the type of failure in an executed verification result.
// Returns one of: 'test-failure', 'command-contradiction', 'test-pinning', 'formatting-defect', 'other'
function classifyExecutedVerificationFailure(ev) {
  if (!ev || typeof ev !== 'object') return 'other';
  
  // Check for test failures
  if (ev.tests && ev.tests.passed === false) {
    const failures = ev.tests.failures || [];
    if (failures.length > 0) {
      // Check if any failure would render as [object Object]
      const hasFormattingDefect = failures.some((f) => {
        const rendered = renderFailureText(f);
        return rendered === '[object Object]' || rendered.includes('[object Object]');
      });
      if (hasFormattingDefect) return 'formatting-defect';
      return 'test-failure';
    }
  }
  
  // Check for command contradictions
  if (ev.commands && Array.isArray(ev.commands)) {
    const contradictions = ev.commands.filter((c) => c.outcome === 'contradicted');
    if (contradictions.length > 0) return 'command-contradiction';
  }
  
  // Check for test pinning failures
  if (ev.blockedTests && Array.isArray(ev.blockedTests) && ev.blockedTests.length > 0) {
    return 'test-pinning';
  }
  
  return 'other';
}

// Build a human-readable gate summary from an executed verification result.
// Returns a string describing what failed and why.
function buildGateSummary(ev) {
  if (!ev || typeof ev !== 'object') {
    return 'Executed verification failed: no result object.';
  }
  
  const classification = classifyExecutedVerificationFailure(ev);
  const bits = [];
  
  // Test failures
  if (ev.tests && ev.tests.passed === false) {
    const failures = ev.tests.failures || [];
    const summary = summarizeRunnerFailures(failures);
    if (summary) {
      bits.push(`the tests covering it FAIL: ${summary}`);
    } else {
      bits.push('the tests covering it FAIL');
    }
  }
  
  // Command contradictions
  if (ev.commands && Array.isArray(ev.commands)) {
    const contradictions = ev.commands.filter((c) => c.outcome === 'contradicted');
    for (const c of contradictions) {
      bits.push(`the draft claimed PASS for \`${c.command}\` but it exits ${c.exitCode}`);
    }
  }
  
  // Test pinning failures
  if (ev.blockedTests && Array.isArray(ev.blockedTests) && ev.blockedTests.length > 0) {
    bits.push(`test pinning failed: the covering tests pass on the base without the diff (${ev.blockedTests.length} test(s) unverified)`);
  }
  
  // Add output tail if available
  const tail = (ev.tests && ev.tests.passed === false && ev.tests.raw)
    || ((ev.commands || []).find((c) => c.outcome === 'contradicted') || {}).detail
    || (ev.blockedTests && ev.blockedTests[0] ? String(ev.blockedTests[0]).slice(-700) : '');
  
  const baseMessage = `Deterministic gate: executed verification failed -- the diff was applied in a scratch worktree and ${bits.join('; ') || (ev.reasons || []).join('; ')}`;
  const fullMessage = tail ? `${baseMessage}. Output tail: ${tail}` : baseMessage;
  
  return `${fullMessage} No local-model review call spent on a draft whose own tests or claimed checks demonstrably fail.`;
}

module.exports = { buildGateSummary, classifyExecutedVerificationFailure };
