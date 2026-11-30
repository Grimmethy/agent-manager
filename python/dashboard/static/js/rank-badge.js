// Rank badge helper: maps {featureRank, rankReason} to {text, title} for display.
// Uses escapeHtml() from core-ui.js for HTML-safe output.
//
// text rules:
//   featureRank is a number → 'rank N'
//   rankReason starts with 'unranked' → 'unranked'
//   rankReason === 'rank not synced' → 'rank not synced'
//   rankReason === 'premium' → null (no badge icon, reason shown as title/secondary)
//   fallback → rankReason itself
//
// title: always the full rankReason, escaped.

function getRankBadge({ featureRank, rankReason }) {
  let text = null;
  if (typeof featureRank === 'number') {
    text = `rank ${featureRank}`;
  } else if (typeof rankReason === 'string' && rankReason.startsWith('unranked')) {
    text = 'unranked';
  } else if (rankReason === 'rank not synced') {
    text = 'rank not synced';
  } else if (rankReason === 'premium') {
    text = null;
  } else {
    text = rankReason || null;
  }
  return {
    text: text === null ? null : escapeHtml(text),
    title: escapeHtml(rankReason || ''),
  };
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { getRankBadge };
}
