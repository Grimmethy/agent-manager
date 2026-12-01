'use strict';

/**
 * Classifies an implementation response into one of three categories:
 *   - 'tool-call-request': the response contains structured tool invocation syntax
 *   - 'concrete-change': the response proposes specific code or file modifications
 *   - 'meta-commentary': the response is explanatory, inquisitive, or otherwise non-actionable
 *
 * @param {string|object} response - The raw response body (string or parsed object)
 * @returns {{type: 'tool-call-request' | 'meta-commentary' | 'concrete-change', details: string}}
 */
function classifyImplementationResponse(response) {
  const text = typeof response === 'string'
    ? response
    : response != null
      ? JSON.stringify(response)
      : '';

  // 1. Tool-call-request: structured tool invocation syntax
  //    Detects JSON-like tool invocations, XML-style <invoke> tags, or
  //    explicit tool_call / tool-use markers.
  if (
    /("name"\s*:\s*"[^"]*"(?:\s*,\s*"arguments"|<invoke\s+name=))/.test(text) ||
    /(<invoke\s+name="[^"]+">)/.test(text) ||
    /\btool_call\b/i.test(text) ||
    /\btool-use\b/i.test(text) ||
    /\btool_use\b/i.test(text) ||
    /"tool"\s*:\s*"[^"]+"/i.test(text)
  ) {
    return {
      type: 'tool-call-request',
      details: 'Response contains structured tool invocation syntax',
    };
  }

  // 2. Concrete-change: proposes specific code or file modifications
  //    Detects file path references, diff-like markers, or explicit
  //    modification verbs paired with code/file context.
  if (
    /(?:file|path|modify|change|update|add|remove|delete)\s*[:=]\s*[a-zA-Z][a-zA-Z0-9_\/.\-]*/i.test(text) ||
    /(?:src|lib|app|packages)\/[a-zA-Z0-9_\/.\-]+\.(?:js|ts|jsx|tsx|py|rs|go|java|c|cpp|h|json|yaml|yml|md)/i.test(text) ||
    /```(?:\w+)?\n[\s\S]*?(?:diff|---|\+\+\+|@@)/i.test(text) ||
    /\b(I['']ll|I will|I can)\s+(modify|change|update|add|remove|fix|replace)\s+(?:the\s+)?(?:file|code|function|class|module|variable)/i.test(text) ||
    /\b(Add|Update|Remove|Fix|Replace)\s+[A-Z][a-zA-Z0-9_\/.\-]*\.(?:js|ts|py|rs|go|java|c|cpp|h|json|yaml|yml|md)/i.test(text)
  ) {
    return {
      type: 'concrete-change',
      details: 'Response proposes specific code or file modifications',
    };
  }

  // 3. Meta-commentary: everything else (explanatory, inquisitive, non-actionable)
  return {
    type: 'meta-commentary',
    details: 'Response is explanatory, inquisitive, or otherwise non-actionable',
  };
}

module.exports = { classifyImplementationResponse };
