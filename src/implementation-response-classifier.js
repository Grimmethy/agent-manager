'use strict';

// Classifies an implementation response into one of four categories:
//   - 'tool-call-request': response contains code blocks, file references, or tool invocations
//   - 'meta-commentary': explanatory text without actual implementation (hedging, "I can't", etc.)
//   - 'concrete-change': language about file modifications ("I added", "I modified", etc.)
//   - 'non-implementation': empty or clearly non-implementing responses
//
// Accepts both string and object inputs (object with .content property).
// Returns {type, details} where details explains the classification.

// Patterns indicating a tool-call request: code blocks, file paths with modification intent, tool references
const TOOL_CALL_PATTERNS = [
  /```[\s\S]*```/,  // Code blocks
  /\b(read_file|write_file|edit_file|grep_codebase|run_bash|list_directory)\b/i,  // Tool references
  /\b(?:add|create|write|edit|modify)\s+(?:the\s+)?(?:file|function|class|method|module)\s+["'`]?/i,  // File modification tool language
  /(?:file|path|src\/)\S+\.(?:js|ts|py|md|json|yaml|yml|html|css|sh|ps1|rs|go|java|c|cpp|h|rb|php|sql)\b/,  // File references with extensions
];

// Patterns indicating meta-commentary (explanatory but not implementing)
const META_COMMENTARY_PATTERNS = [
  /^(let me|I need to|I will|I'll|I am going to|i'm going to)\s+(read|check|look at|search|verify|examine|understand|explain|describe)\b/i,  // "let me read" etc.
  /\b(I can't|I cannot|I don't have|I'm not sure|I don't know|I'm unable)\b/i,  // Inability statements
  /\b(hedge|maybe|perhaps|possibly|might|could be|not sure|uncertain)\b/i,  // Hedging language
  /\b(explain|describe|discuss|analyze|review|summarize|outline)\s+(?:the|this|what|how|why)\b/i,  // Discussion without doing
  /\b(I should|I would|I could)\s+(?:try|test|check|verify|look)\b/i,  // Intent without action
];

// Patterns indicating concrete changes (file modifications)
const CONCRETE_CHANGE_PATTERNS = [
  /\b(I\s+(added|modified|changed|updated|fixed|created|rewrote|refactored|removed|deleted|inserted))\b/i,  // Direct action verbs
  /\b(?:added|modified|changed|updated|fixed|created|rewrote|refactored|removed|deleted)\s+(?:the\s+)?(?:file|function|class|method|module|variable|constant)\s+["'`]?/i,  // Passive action
  /\b(?:was|were|has|have|had)\s+(?:updated|modified|changed|fixed|created|rewrote|refactored|removed|deleted)\b/i,  // Passive voice
  /\b(wrote|implemented|built|developed|designed)\s+(?:the\s+)?(?:new|required|requested|specified)\b/i,  // Implementation verbs
  /(?:diff|patch|change)\s+(?:to|in|for)\s+/i,  // Diff/patch language
  /\+\s*[^+\s]/,  // Diff-style addition
];

function normalizeResponse(response) {
  if (typeof response === 'string') {
    return response;
  }
  if (response && typeof response.content === 'string') {
    return response.content;
  }
  if (response && typeof response === 'object') {
    return JSON.stringify(response);
  }
  return '';
}

function classifyImplementationResponse(response) {
  const text = normalizeResponse(response).trim();

  // Empty or effectively empty response
  if (!text || text.length === 0) {
    return {
      type: 'non-implementation',
      details: 'Empty or effectively empty response',
    };
  }

  // Check for concrete-change first (actual implementation language takes priority)
  for (const pattern of CONCRETE_CHANGE_PATTERNS) {
    if (pattern.test(text)) {
      return {
        type: 'concrete-change',
        details: `Response indicates concrete file modification: ${pattern.source.substring(0, 50)}...`,
      };
    }
  }

  // Check for tool-call-request (code blocks, tool references, file references)
  for (const pattern of TOOL_CALL_PATTERNS) {
    if (pattern.test(text)) {
      return {
        type: 'tool-call-request',
        details: `Response contains ${pattern.source.substring(0, 50)}...`,
      };
    }
  }

  // Check for meta-commentary (explanatory without action)
  for (const pattern of META_COMMENTARY_PATTERNS) {
    if (pattern.test(text)) {
      return {
        type: 'meta-commentary',
        details: `Response is meta-commentary: ${pattern.source.substring(0, 50)}...`,
      };
    }
  }

  // Default: non-implementation
  return {
    type: 'non-implementation',
    details: 'Response does not match known implementation patterns',
  };
}

module.exports = { classifyImplementationResponse };
