// rank-badge-helper.js
// Shared, single source of truth for rank badge text and tooltip formatting.
// Consumers: workers-tab.js, task-detail-modal.js, cli.py (via --rank flag).
//
// Pure functions only -- no DOM, no side effects, no require().

function getRankBadgeText(rank, synced, reason) {
  if (rank == null) {
    return 'unranked';
  }
  if (synced) {
    return `rank ${rank}`;
  }
  return `rank not synced (${reason})`;
}

function formatRankTooltip(rankReason) {
  if (!rankReason) {
    return '';
  }
  return `Rank: ${rankReason}`;
}

// Node-friendly export for tests (vm.runInContext exposes ctx globals).
if (typeof module !== 'undefined' && module.exports) {
  module.exports = { getRankBadgeText, formatRankTooltip };
}
