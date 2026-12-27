'use strict';

// Pure accounting for a decomposition: how many proposals came in, how many
// pieces (children) went out, which proposals were dropped and why, and which
// proposals have no child at all.
//
// Inputs are plain data; nothing is read, written, or mutated.
//   proposals: [{title}]                      every proposal the decompose pass produced
//   children:  [{title}]                      one entry per queued piece; `title` names the proposal it came from
//   refused:   [{title, reason}]              proposals refused before queueing (e.g. 'text-contradiction')
//   folds:     [{title, reason}]              proposals folded into a sibling (e.g. 'folded-into:<target title>')
//
// A proposal is DROPPED when it has no child and appears in refused or folds with a reason.
// `mismatch` lists the titles of every proposal with no child, per the literal spec. That
// includes dropped proposals, since they also have no child; callers that want only the
// un-dropped gap can subtract `dropped` titles.

function accountProposals({ proposals = [], children = [], refused = [], folds = [] } = {}) {
  const childTitles = new Set(children.map((c) => c.title));

  const reasonByTitle = new Map();
  for (const entry of [...refused, ...folds]) {
    if (entry && entry.title !== undefined && entry.reason) {
      if (!reasonByTitle.has(entry.title)) reasonByTitle.set(entry.title, entry.reason);
    }
  }

  const dropped = [];
  const mismatch = [];
  for (const proposal of proposals) {
    const title = proposal.title;
    if (childTitles.has(title)) continue;
    mismatch.push(title);
    if (reasonByTitle.has(title)) dropped.push({ title, reason: reasonByTitle.get(title) });
  }

  return {
    proposalCount: proposals.length,
    pieceCount: children.length,
    dropped,
    mismatch,
  };
}

module.exports = { accountProposals };
