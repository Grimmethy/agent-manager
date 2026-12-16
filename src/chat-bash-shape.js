/**
 * Pure classifier for run_bash command shapes.
 * 
 * This classifier is ADVISORY - it feeds the chat_status/audit numbers
 * and the run_bash 'NOT RUN' wording task. It never blocks a command.
 * The filesystem sandbox stays the enforcement.
 * 
 * Classification rules (applied in order, first match wins):
 * - 'background': trailing &, nohup, setsid
 * - 'network': curl, wget, gh api
 * - 'write-attempt': redirection (>, >>, | tee), sed -i, git commit/push/checkout, rm, mv, tee
 * - 'read': git log, git diff, git show, git status, grep, ls, cat, sed -n, head, tail, node --test
 * - Default: 'read'
 */

/**
 * Classify a run_bash command into one of four shapes.
 * 
 * @param {string} cmd - The shell command to classify
 * @returns {'read' | 'write-attempt' | 'network' | 'background'} The classified shape
 */
function classifyBashShape(cmd) {
  if (!cmd || typeof cmd !== 'string') {
    return 'read';
  }

  const trimmed = cmd.trim();

  // Check background first (trailing &, nohup, setsid)
  if (
    trimmed.endsWith('&') ||
    trimmed.startsWith('nohup ') ||
    trimmed.startsWith('setsid ')
  ) {
    return 'background';
  }

  // Check network (curl, wget, gh)
  if (
    /\bcurl\b/.test(trimmed) ||
    /\bwget\b/.test(trimmed) ||
    /\bgh\b/.test(trimmed)
  ) {
    return 'network';
  }

  // Check write-attempt (redirection, sed -i, git commit/push/checkout/merge/rebase, rm, mv, tee)
  if (
    />\s/.test(trimmed) ||
    />>\s/.test(trimmed) ||
    /\|\s*tee\b/.test(trimmed) ||
    /\bsed\s+-i\b/.test(trimmed) ||
    /\bgit\s+commit\b/.test(trimmed) ||
    /\bgit\s+push\b/.test(trimmed) ||
    /\bgit\s+checkout\b/.test(trimmed) ||
    /\bgit\s+merge\b/.test(trimmed) ||
    /\bgit\s+rebase\b/.test(trimmed) ||
    /\brm\b/.test(trimmed) ||
    /\bmv\b/.test(trimmed) ||
    /\btee\b/.test(trimmed) ||
    /\btouch\b/.test(trimmed) ||
    /\bmkdir\b/.test(trimmed) ||
    /\bcp\b/.test(trimmed) ||
    /\bchmod\b/.test(trimmed) ||
    /\bchown\b/.test(trimmed)
  ) {
    return 'write-attempt';
  }

  // Check read (git log, git diff, git show, git status, grep, ls, cat, sed -n, head, tail, node --test)
  if (
    /\bgit\s+log\b/.test(trimmed) ||
    /\bgit\s+diff\b/.test(trimmed) ||
    /\bgit\s+show\b/.test(trimmed) ||
    /\bgit\s+status\b/.test(trimmed) ||
    /\bgrep\b/.test(trimmed) ||
    /\bls\b/.test(trimmed) ||
    /\bcat\b/.test(trimmed) ||
    /\bsed\s+-n\b/.test(trimmed) ||
    /\bhead\b/.test(trimmed) ||
    /\btail\b/.test(trimmed) ||
    /\bnode\s+--test\b/.test(trimmed) ||
    /\bnode\s+--version\b/.test(trimmed) ||
    /\bgit\s+rev-parse\b/.test(trimmed) ||
    /\bwc\b/.test(trimmed)
  ) {
    return 'read';
  }

  // Default: read
  return 'read';
}

module.exports = { classifyBashShape };
