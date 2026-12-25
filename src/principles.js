/**
 * Extract a single field value from a principles block.
 *
 * Uses a regex that makes the trailing newline optional ((?:\\n|$)) so that
 * the last field in a trimmed block is still captured correctly.
 *
 * @param {string} block - The full principles block text.
 * @param {string} label - The field label to extract (e.g. "Rule", "Source").
 * @returns {string} The extracted field value, or empty string if not found.
 */
function extractField(block, label) {
  const escapedLabel = label.replace(':', '');
  const regex = new RegExp(`${escapedLabel}:\\s*(.+?)(?:\\n|$)`, 'm');
  const match = block.match(regex);
  return match ? match[1].trim() : '';
}

/**
 * Parse a principles block into a key-value object.
 *
 * Calls block.trim() before parsing, which removes trailing newlines.
 * The extractField function handles this by using an optional trailing newline
 * in its regex pattern.
 *
 * @param {string} block - The raw principles block text.
 * @returns {Object} An object with field labels as keys and their values.
 */
function loadPrinciples(block) {
  const trimmed = block.trim();
  const fields = ['Rule', 'Why', 'Plan question', 'Review check', 'Source'];
  const result = {};

  for (const field of fields) {
    result[field] = extractField(trimmed, field);
  }

  return result;
}

module.exports = { extractField, loadPrinciples };
