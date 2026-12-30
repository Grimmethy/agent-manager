// rank-badge.js
// Returns a badge descriptor for a feature's rank.
// Consumed by worker-task-picker.js (HUB1168 SUBTASK 3/4) and workers-tab.js (HUB1168 SUBTASK 4/4).

function rankBadge({ featureRank, rankReason }) {
  if (typeof featureRank === "number" && !Number.isNaN(featureRank)) {
    return { text: `rank ${featureRank}`, title: "" };
  }

  if (featureRank === null && rankReason) {
    return { text: "unranked", title: rankReason };
  }

  return { text: "rank not synced", title: "" };
}
