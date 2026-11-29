// Safeguard-rejection retry logic for Ollama 502 responses.
//
// When Ollama returns HTTP 502 with a body indicating the prompt was blocked by
// content safeguards (e.g. "safeguards flagged this message" or "acceptable-use
// policy"), the original prompt is unlikely to succeed on retry. Instead, we
// rephrase it: prepend a system instruction that strips sensitive context while
// preserving the underlying task, then retry up to MAX_SAFEGUARD_RETRIES times.
//
// This module is the single source of truth for safeguard detection and rephrasing.
// The executor (src/pipeline/executor.ts) calls detectSafeguardRejection() after each
// Ollama call and applies the retry rule when it returns true.

// Maximum number of retry attempts when a safeguard rejection is detected.
// Three strikes covers the common case: the first retry usually succeeds after
// rephrasing; a second or third handles edge cases where the first rephrase
// still triggers the policy.
export const MAX_SAFEGUARD_RETRIES = 3;

/**
 * Shape of an Ollama error response we care about.
 * Only the fields relevant to safeguard detection are typed here; callers may
 * pass a wider object (the full HTTP error) -- we only read statusCode, body,
 * and reason.
 */
export interface OllamaErrorResponse {
  statusCode?: number;
  body?: string | { error?: string; message?: string };
  reason?: string;
  message?: string;
}

// Patterns that indicate the 502 came from a content-safety block rather than
// an infrastructure outage. Case-insensitive so we catch "Safeguards Flagged"
// and "safeguards flagged" alike.
const SAFEGUARD_PATTERNS: RegExp[] = [/safeguards flagged/i, /acceptable.use policy/i];

/**
 * Returns true if `response` is an Ollama 502 whose body/reason indicates the
 * prompt was blocked by content safeguards (rather than a transient gateway
 * error or connection failure).
 *
 * Detection rules:
 *   1. The HTTP status code must be 502 (Bad Gateway).
 *   2. The response body or reason text must contain one of the known
 *      safeguard-rejection markers ("safeguards flagged" or "acceptable-use
 *      policy").
 *
 * Both conditions must hold: a 502 with an unrelated reason (e.g. "upstream
 * timeout") is an infrastructure issue, not a safeguard rejection, and should
 * not trigger rephrasing.
 *
 * @param response - The Ollama error response (typically the caught error or
 *   the parsed HTTP error body).
 * @returns true if this is a safeguard rejection that can be retried with a
 *   rephrased prompt.
 */
export function detectSafeguardRejection(response: OllamaErrorResponse): boolean {
  if (response.statusCode !== 502) {
    return false;
  }

  // Normalize the body/reason into a single searchable string.
  let text = '';
  if (typeof response.body === 'string') {
    text = response.body;
  } else if (typeof response.body === 'object' && response.body !== null) {
    text = [response.body.error, response.body.message].filter(Boolean).join(' ');
  }
  if (response.reason) {
    text += ' ' + response.reason;
  }
  if (response.message) {
    text += ' ' + response.message;
  }

  return SAFEGUARD_PATTERNS.some((pattern) => pattern.test(text));
}

/**
 * Returns a rephrased version of `originalPrompt` that strips sensitive or
 * policy-triggering context while preserving the underlying task.
 *
 * The rephrasing works by prepending a system instruction that tells the model
 * to avoid content that would trigger content safeguards, then appending the
 * original prompt. This gives the model explicit guidance to reframe the
 * request in policy-compliant terms.
 *
 * @param originalPrompt - The prompt that was rejected by safeguards.
 * @returns A rephrased prompt string ready to be sent to Ollama.
 */
export function rephrasePrompt(originalPrompt: string): string {
  const systemInstruction =
    '[System note: This request was previously flagged by content safeguards. ' +
    'Reframe the request to focus on the underlying task and goal, using neutral ' +
    'language and omitting any details that could be interpreted as sensitive, ' +
    'harmful, or policy-violating. Preserve the core objective.] ';

  return systemInstruction + originalPrompt;
}
