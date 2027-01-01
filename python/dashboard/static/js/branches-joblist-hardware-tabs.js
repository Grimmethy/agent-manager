// Last-fetched branch list, keyed implicitly by array order -- shared between the full
// render and the background poll below so click handlers always resolve against
// whatever's actually on screen, not a stale closure from whichever fetch built it.
let currentBranches = [];
let currentHeldHubs = [];

async function fetchHeldHubs() {
  try { return await fetchJson('/api/git/held-hub-branches?projects=all', { timeoutMs: 30000 }); } catch (e) { return []; }
}

function branchCardHtml(b) {
  // willConflict is a git merge-tree preview (app.py's _check_merge_conflict) -- a
  // real 3-way merge computed entirely against the object database, no working tree
  // touched -- run fresh every time this tab loads, not just at merge time. Added
  // after a real near-miss (2026-08-18): two branches that independently created the
  // same new file only revealed that conflict as an opaque error AFTER a merge was
  // already attempted. null means the check itself failed (not "no conflict") --
  // shown as unknown, never silently treated as safe.
  const conflictBadge = b.willConflict === true
    ? `<span class="badge bad" title="Conflicts on: ${escapeAttr((b.conflictFiles || []).join(', '))}">⚠ will conflict</span>`
    : b.willConflict === null
      ? `<span class="badge warn" title="Could not preview this merge -- outcome unknown until attempted.">? conflict unknown</span>`
      : '';
  const behindBadge = typeof b.behind === 'number' && b.behind > 0
    ? `<span class="badge" style="background:var(--panel);color:var(--muted)" title="master has moved ${b.behind} commit${b.behind === 1 ? '' : 's'} since this branch was forked -- git's 3-way merge still only applies this branch's OWN changes, so being behind alone is not itself dangerous.">${b.behind} behind</span>`
    : '';
  // A branch owned by an unfinished coordinator hub (a stacked file-decompose branch
  // still missing its wiring commit + gate pass) -- merging it now ships an incomplete
  // decomposition. The merge endpoint 409s it without {force:true}.
  const hubMidFlight = b.hub && !b.hub.readyToMerge;
  // Clickable straight from the list row (2026-09-12, screaminggoatclubmt: "I need
  // links in the unmerged branches task log to the hub task associated with unmerged
  // branches that are waiting on hubs to finish") -- before this, the ONLY way to see
  // which hub a mid-flight branch was waiting on was the tooltip's plain text (hub id,
  // no way to jump to it) or opening this row's own detail modal first. data-open-hub
  // reuses task-detail-modal.js's existing openTaskAnywhere(), the same generic
  // "look this task id up wherever it currently lives" opener every other tab already
  // uses -- no new endpoint needed.
  const hubBadge = b.hub
    ? (hubMidFlight
      ? `<span class="badge bad" data-open-hub="${escapeAttr(b.hub.id)}" style="cursor:pointer" title="Hub ${escapeAttr(b.hub.id)}: ${b.hub.progress.done}/${b.hub.progress.total} done${b.hub.integrationGate.status ? ', gate ' + b.hub.integrationGate.status : ''} -- click to open the hub">⚠ hub mid-flight</span>`
      : `<span class="badge ok" data-open-hub="${escapeAttr(b.hub.id)}" style="cursor:pointer" title="Coordinator hub complete -- click to open the hub">✓ hub complete</span>`)
    : '';
  const foreign = !branchIsActiveProject(b);
  return `
    <div class="worker-card" data-branch-row="${escapeAttr(branchRowKey(b))}" data-open-branch="${escapeAttr(branchRowKey(b))}" data-verdict-key="${branchVerdictKey(b)}" style="cursor:pointer;${branchVerdictBorderStyle(b)}">
      ${b.project ? `<div style="margin-bottom:8px">${branchProjectChipHtml(b)}</div>` : ''}
      <div class="row">
        <span class="id">${escapeHtmlBright(b.title)}</span>
        <div class="badge-col">
          ${foreign ? hubBadge.replace(/ data-open-hub="[^"]*"/, '').replace('cursor:pointer', 'cursor:default') : hubBadge}
          ${conflictBadge}
          <span class="badge warn">${b.ahead} commit${b.ahead === 1 ? '' : 's'} ahead</span>
          ${behindBadge}
        </div>
      </div>
      ${branchVerdictBadgeHtml(b)}
      <div class="meta">
        ${b.domain ? `domain <strong>${escapeHtml(b.domain)}</strong>${b.source ? ' · source <strong>' + escapeHtml(b.source) + '</strong>' : ''} · ` : ''}
        pushed ${fmtAge((Date.now() - new Date(b.pushedAt).getTime()) / 1000)} ago
        ${!b.matchedTaskState ? ' · <span title="No matching queue/ task file found -- label is the branch\'s own last commit subject.">no task record found</span>' : ''}
        ${b.matchedTaskState === 'task-log' ? ' · <span title="No live queue/ record exists for this task anymore -- this came from the git-tracked task-logs/ file apply-task.js committed alongside the change, so it survives archival.">from committed task log</span>' : ''}
      </div>
      ${b.description ? `<div style="margin-top:8px;font-size:14px;color:var(--text)">${escapeHtml(b.description)}</div>` : ''}
      <div class="meta" style="font-family:monospace;font-size:12px;margin-top:4px">${escapeHtml(b.branch)}</div>
      <div class="row" style="margin-top:8px">
        <button class="action" data-project="${escapeAttr(branchProjectRequestRoot(b))}" data-merge-branch="${escapeAttr(b.branch)}" data-will-conflict="${b.willConflict === true}" data-conflict-files="${escapeAttr((b.conflictFiles || []).join(', '))}" data-hub-midflight="${hubMidFlight === true}" data-hub-status="${escapeAttr(b.hub ? b.hub.progress.done + '/' + b.hub.progress.total + ' done' + (b.hub.integrationGate.status ? ', gate ' + b.hub.integrationGate.status : '') : '')}" data-main-branch="${escapeAttr(b.mainBranch)}">Merge to ${escapeHtml(b.mainBranch)}</button>
        <button class="secondary" data-project="${escapeAttr(branchProjectRequestRoot(b))}" data-discard-branch="${escapeAttr(b.branch)}" title="Permanently delete this remote branch and archive its task -- for a branch you've decided NOT to merge.">Discard</button>
      </div>
    </div>
  `;
}

// Wires one card's own click handlers -- called both after a full rebuild (every card)
// and after appending a single new card during a background poll (just that one), so a
// poll never has to re-wire cards that were already working.
// What to tell the owner after a merge that SUCCEEDED but left something undone (the dashboard's own checkout could not be fast-forwarded,
// or a record could not be stamped). '' when everything went through. The merge is on origin either way; never word it as a failure.
function mergeNoticeText(result) {
  const parts = [];
  const sync = result && result.liveSync;
  if (sync && sync.synced === false && sync.reason) parts.push(sync.reason);
  for (const w of (result && Array.isArray(result.warnings)) ? result.warnings : []) {
    if (w && !parts.includes(w)) parts.push(w);
  }
  return parts.length ? 'Merged, but not everything finished:\n\n' + parts.join('\n\n') : '';
}

function wireBranchCard(card) {
  card.onclick = (e) => {
    // Don't hijack the Merge/Discard buttons' own clicks -- each has its own handler
    // and confirm() flow below, opening the history modal underneath it would be
    // surprising. Same reasoning for the hub badge (data-open-hub, below): it opens a
    // DIFFERENT task's detail (the hub, not this branch), so it must win over the
    // row's own "open this branch's detail" click.
    if (e.target.closest('[data-merge-branch]') || e.target.closest('[data-discard-branch]') || e.target.closest('[data-open-hub]')) return;
    const b = currentBranches.find((x) => branchRowKey(x) === card.dataset.openBranch);
    if (b) renderBranchDetailModal(b);
  };

  const hubBadge = card.querySelector('[data-open-hub]');
  if (hubBadge) {
    hubBadge.onclick = (e) => {
      e.stopPropagation();
      openTaskAnywhere(hubBadge.dataset.openHub);
    };
  }

  const mergeBtn = card.querySelector('[data-merge-branch]');
  if (mergeBtn) {
    mergeBtn.onclick = async (e) => {
      e.stopPropagation();
      const branch = mergeBtn.dataset.mergeBranch;
      const project = mergeBtn.dataset.project || '';
      const midFlight = mergeBtn.dataset.hubMidflight === 'true';
      // mainBranch can be empty: fall back to a neutral phrase rather than hardcoding a branch name.
      const target = mergeBtn.dataset.mainBranch || 'the main branch';
      const willConflict = mergeBtn.dataset.willConflict === 'true';
      const conflictFiles = mergeBtn.dataset.conflictFiles || 'unknown files';
      const hubStatus = midFlight ? mergeBtn.dataset.hubStatus : '';
      const confirmMsg = buildMergeConfirmMessage(branch, target, willConflict, conflictFiles, midFlight, hubStatus);
      const dialogMsg = addProjectPrefix(confirmMsg, mergeBtn);
      const danger = willConflict || midFlight;
      if (!(await confirmDialog({
        title: willConflict ? 'Will Conflict' : midFlight ? 'Hub Mid-Flight' : 'Confirm Merge',
        bodyLines: dialogMsg.split('\n'),
        confirmLabel: 'Merge',
        danger,
      }))) return;
      mergeBtn.disabled = true;
      mergeBtn.textContent = 'Merging...';
      try {
        const resp = await fetch(branchActionUrl(branch, 'merge', project), {
          method: 'POST',
          headers: midFlight ? { 'Content-Type': 'application/json' } : {},
          body: midFlight ? JSON.stringify({ force: true }) : undefined,
        });
        let result;
        try {
          result = await resp.json();
        } catch {
          result = {};
        }
        if (!resp.ok || !result.succeeded) throw new Error(mergeErrorMessage(resp.status, result));
        // Show the live-sync outcome for EVERY merge, not only restartTriggered ones. This file is a
        // classic script (shared global scope, no import mechanism), so mergeOutcomeText (sibling 3/6)
        // is called as a global. Until it lands, the guard falls back to mergeNoticeText, plus a generic
        // line for synced:false so that case is never dropped silently. The alert blocks until OK, which
        // is the owner's dismissal.
        const outcome = typeof mergeOutcomeText === 'function' ? mergeOutcomeText(result) : '';
        const notice = mergeNoticeText(result);
        const fallback = result.liveSync && result.liveSync.synced === false
          ? 'Merged, but the live dashboard was not synced (no reason given).'
          : '';
        const shown = outcome
          ? (notice && notice !== outcome ? outcome + '\n\n' + notice : outcome)
          : (notice || fallback);
        if (shown) notify(shown, 'info');
        // Record the owner's dismissal (alert() returns only on OK). No timer, no poll.
        if (shown) document.dispatchEvent(new CustomEvent('merge-outcome-dismissed', { detail: { synced: result.liveSync ? result.liveSync.synced : undefined, restartTriggered: !!(result.liveSync && result.liveSync.restartTriggered), text: shown } }));
        if (result.liveSync && result.liveSync.restartTriggered) {
          mergeBtn.textContent = 'Merged -- dashboard reloading...';
          // Werkzeug's reloader restart is near-instant but not synchronous with this
          // response -- give it a moment, then just re-render; if it's still mid-restart
          // renderMain()'s own try/catch shows a normal "disconnected" state until the
          // next poll succeeds, same as any other brief connection drop.
          setTimeout(() => renderMain(), 1500);
        } else {
          await renderBranchesTab();
        }
      } catch (e) {
        notify('Merge failed: ' + e.message, 'error');
        await renderBranchesTab();
      }
    };
  }

  // Discard (2026-09-08, see api_git_discard_branch's own header for the incident this
  // closes) -- for a branch you've decided NOT to merge: permanently deletes the remote
  // ref and archives its task, so it actually stops showing here instead of just being
  // hidden or forgotten about.
  const discardBtn = card.querySelector('[data-discard-branch]');
  if (discardBtn) {
    discardBtn.onclick = async (e) => {
      e.stopPropagation();
      const branch = discardBtn.dataset.discardBranch;
      const project = discardBtn.dataset.project || '';
      const discardMsg = buildDiscardConfirmMessage(branch);
      const dialogMsg = addProjectPrefix(discardMsg, discardBtn);
      if (!(await confirmDialog({
        title: 'Discard Branch',
        bodyLines: dialogMsg.split('\n'),
        confirmLabel: 'Discard',
        danger: true,
      }))) return;
      discardBtn.disabled = true;
      discardBtn.textContent = 'Discarding...';
      try {
        const resp = await fetch(branchActionUrl(branch, 'discard', project), { method: 'POST' });
        const result = await resp.json();
        if (!resp.ok || !result.succeeded) throw new Error(result.reason || `HTTP ${resp.status}`);
        await renderBranchesTab();
      } catch (e) {
        notify('Discard failed: ' + e.message, 'error');
        await renderBranchesTab();
      }
    };
  }
}

// Full (re)build from scratch -- used on first opening the tab, and after a deliberate
// user action (merge/discard) where showing the definitive fresh state matters more than
// preserving exactly what was on screen. NOT used for the passive background poll below
// (see refreshBranchesTab) -- that's what used to tear the whole list out from under a
// viewer every 5s just because one poll was slow (or timed out).
// One line for copies stuck by an unpushed commit (ahead AND behind), plus copies that could not be read. Data: /api/git/stuck-copies.
async function fetchStuckCopies() {
  try { return await fetchJson('/api/git/stuck-copies', { timeoutMs: 8000 }); } catch (e) { return null; }
}

function stuckCopiesLineHtml(list) {
  if (!Array.isArray(list)) return '<div class="meta" style="font-size:14px">Stuck copies could not be read.</div>';
  if (list.length === 0) return '<div class="meta" style="font-size:14px">0 copies stuck</div>';
  const parts = list.map((r) => r.state === 'unknown'
    ? `${escapeHtml(r.repo)} (unknown)`
    : `${escapeHtml(r.repo)} since ${escapeHtml(String(r.since || '').slice(0, 10))}`);
  return `<div class="meta" style="font-size:14px;overflow-wrap:anywhere">${list.length} ${list.length === 1 ? 'copy' : 'copies'} stuck: ${parts.join(', ')}</div>`;
}

async function renderBranchesTab() {
  const main = document.getElementById('main');
  let branches;
  try {
    // list_unmerged_branches(force=True) shells out to git per branch (fetch, 2x
    // rev-list, a merge-tree conflict preview, label/hub lookups) -- cost scales with
    // how many agent/* branches are currently unmerged. The default 8s client timeout
    // (sized for ordinary single-request routes) was already being blown past with as
    // few as 17 branches (measured 9.27s live), so this tab reliably rendered "timed
    // out after 8s" instead of the list. 30s matches the server's own per-subprocess
    // timeout (_run_git/_check_merge_conflict both use 30s) as the floor for how long a
    // single one of those git calls is allowed to legitimately take.
    branches = await fetchBranchList();
  } catch (e) {
    main.innerHTML = `<div class="empty">Error loading branches: ${escapeHtml(e.message)}</div>`;
    return;
  }
  currentBranches = branches;
  currentHeldHubs = await fetchHeldHubs();
  const stuckLine = stuckCopiesLineHtml(await fetchStuckCopies());
  if (branches.length === 0 && currentHeldHubs.length === 0) {
    main.innerHTML = stuckLine + '<div class="empty">Nothing pushed-but-unmerged -- the live copy is caught up.</div>';
    return;
  }
  renderBranchListInto(main, branches);
  main.insertAdjacentHTML('afterbegin', stuckLine);
}

// Entered from the nav click handler (core-ui.js), same "own render lifecycle, not the
// generic full-teardown 5s cycle" pattern the Project/Brain Dump tabs already use --
// started here instead of picked up by refresh()'s renderMain() dispatch.
async function enterBranchesTab() {
  await renderBranchesTab();
  // No timer: this route is the expensive one (server-side git work scales with branch count), so the list is re-read when the server says it changed
  // (branch-list-changed) and the server is asked to look when something that feeds the list happened (counts-changed, branches-changed; see live-updates.js).
}

// The actual fix for "the reset needs to stop happening": a background poll now only
// diffs the fetched list against what's already on screen -- appending cards for
// branches that are newly there, and removing cards for branches that dropped out
// (merged/discarded from elsewhere) -- instead of wiping and rebuilding everything, and
// a failed/timed-out poll leaves the existing list exactly as it was rather than
// replacing it with an error banner. The full renderBranchesTab() (tab entry, and after
// a deliberate merge/discard) is untouched and still shows a real error if IT fails --
// there's nothing yet on screen worth preserving at that point.
async function refreshBranchesTab({ kick = false } = {}) {
  if (activeTab !== 'branches') return;
  let branches;
  try {
    branches = await fetchBranchList({ kick });
  } catch (e) {
    console.warn('[branches] background refresh failed (non-fatal, keeping current list):', e.message);
    return;
  }
  if (activeTab !== 'branches') return; // tab may have changed while the fetch was in flight

  const main = document.getElementById('main');
  // Nothing rendered yet to diff against (e.g. the tab was showing the empty-state or
  // error placeholder) -- do a normal full build instead of trying to patch a list that
  // isn't there.
  if (!main.querySelector('[data-branch-row]')) {
    currentBranches = branches;
    if (branches.length) renderBranchListInto(main, branches);
    else main.innerHTML = '<div class="empty">Nothing pushed-but-unmerged -- the live copy is caught up.</div>';
    return;
  }
  if (branches.length === 0) {
    currentBranches = [];
    main.innerHTML = '<div class="empty">Nothing pushed-but-unmerged -- the live copy is caught up.</div>';
    return;
  }

  const shown = filterBranchesByVerdict(branches, branchVerdictFilter);
  const onScreen = new Set([...main.querySelectorAll('[data-branch-row]')].map((c) => c.dataset.branchRow));
  const wanted = new Set(shown.map(branchRowKey));
  const membershipChanged = onScreen.size !== wanted.size || [...wanted].some((k) => !onScreen.has(k));
  const pendingNow = main.querySelector('[data-projects-pending]') !== null;
  const refreshingNow = main.querySelector('[data-list-refreshing]') !== null;
  if (membershipChanged || pendingNow !== (branchProjectsPending.length > 0) || refreshingNow !== !!branchListRefreshing) {
    // A card appeared or went away (or the "still scanning" note changed): rebuild, keeping the scroll position. Project headers sit between the cards, so
    // appending a lone card (the old behaviour) would land it under the wrong project.
    const y = window.scrollY;
    currentBranches = branches;
    currentHeldHubs = await fetchHeldHubs();
    renderBranchListInto(main, branches);
    window.scrollTo(0, y);
    return;
  }
  for (const b of shown) {
    const existing = main.querySelector(`[data-branch-row="${CSS.escape(branchRowKey(b))}"]`);
    // Already on screen -- leave it (see header comment), unless its verdict bucket changed: then swap the card so the border/badge update.
    if (existing && existing.dataset.verdictKey !== branchVerdictKey(b)) {
      const wrapper = document.createElement('div');
      wrapper.innerHTML = branchCardHtml(b);
      const card = wrapper.firstElementChild;
      existing.replaceWith(card);
      wireBranchCard(card);
    }
  }
  currentBranches = branches;
  currentHeldHubs = await fetchHeldHubs();
  refreshBranchVerdictFilterBar(main, branches);       // the counts, including the hidden-hubs button
  refreshHeldHubsPanel(main);
}

async function renderBranchDetailModal(b) {
  const backdrop = document.getElementById('modal-backdrop');
  const content = document.getElementById('modal-content');
  content.innerHTML = `<button class="close" onclick="closeDetail()">&times;</button><h2>${escapeHtmlBright(b.title)}</h2><div class="meta">Loading history...</div>`;
  backdrop.classList.add('open');
  let data;
  try {
    // Same reasoning as renderBranchesTab's own fetchJson call above -- this hits
    // list_unmerged_branches(force=False) too (to resolve the hub), so it can be slow
    // for the same reason on a cold cache.
    data = await fetchJson(`/api/git/branches/${encodeURIComponent(b.branch)}/commits${branchIsActiveProject(b) ? '' : '?project=' + encodeURIComponent(b.project.repoRoot)}`, { timeoutMs: 30000 });
  } catch (e) {
    content.innerHTML = `<button class="close" onclick="closeDetail()">&times;</button><h2>${escapeHtmlBright(b.title)}</h2><div class="meta" style="color:var(--bad)">Error loading history: ${escapeHtml(e.message)}</div>`;
    return;
  }
  let html = `<button class="close" onclick="closeDetail()">&times;</button><h2>${escapeHtmlBright(b.title)}</h2>`;
  if (b.project) html += `<div style="margin:4px 0">${branchProjectChipHtml(b)}</div>`;
  html += `<div class="meta" style="font-family:monospace;font-size:12px">${escapeHtml(b.branch)} → ${escapeHtml(b.mainBranch)}</div>`;
  if (b.domain) html += `<div class="field-label">Domain / Source</div><div>${escapeHtml(b.domain)} / ${escapeHtml(b.source || '')}</div>`;
  if (b.description) html += `<div class="field-label">What this changes</div><div>${escapeHtml(b.description)}</div>`;
  html += branchVerdictDetailHtml(b);

  // Coordinator hub status -- a stacked file-decompose branch is a slice of a multi-task
  // hub, not a finished unit. Show where the hub stands and whether it's safe to merge.
  const hub = data.hub;
  if (hub) {
    const p = hub.progress || {};
    const gate = (hub.integrationGate || {}).status;
    html += `<div class="field-label">Coordinator hub</div>`;
    html += `<div class="worker-card" style="margin:4px 0">`;
    const hubBuilt = p.built != null ? Math.max(p.built, p.done || 0) : (p.done || 0);
    if (!hub.readyToMerge) {
      html += `<div class="badge bad" style="margin-bottom:8px">⚠ mid-flight — not ready to merge</div>`;
    } else if (hub.state === 'done') {
      html += `<div class="badge ok" style="margin-bottom:8px">✓ hub complete</div>`;
    } else {
      html += `<div class="badge ok" style="margin-bottom:8px">✓ ready to merge — every piece is built</div>`;
    }
    html += `<div class="meta"><a href="javascript:void(0)" data-open-hub="${escapeAttr(hub.id)}" style="cursor:pointer">${escapeHtmlBright(hub.title || hub.id)}</a> · ${hubBuilt}/${p.total} built${hubBuilt > (p.done || 0) ? ` · ${p.done || 0} merged` : ''}`
      + (gate ? ` · integration gate <strong>${escapeHtml(gate)}</strong>` : '') + `</div>`;
    if (hub.blockedReason) html += `<div class="meta" style="color:var(--bad);margin-top:4px">${escapeHtmlBright(hub.blockedReason)}</div>`;
    html += `<div class="task-history" style="margin-top:8px">` + (hub.subTasks || []).map((st) =>
      `<div class="task-history-row"><span class="task-history-stage">${escapeHtmlBright(st.title || st.id)}</span> `
      + `<span class="badge ${st.status === 'done' || st.status === 'merged' ? 'ok' : st.status === 'blocked' || st.status === 'needs-clarification' ? 'bad' : ''}">${escapeHtml(st.status || '?')}</span>`
      + (st.heldFor ? ` <span class="meta" title="Held until this earlier piece of the hub lands on main">held: waiting for an earlier piece (${escapeHtml(st.heldFor.status || '?')})</span>` : '') + `</div>`
    ).join('') + `</div>`;
    const checks = (hub.integrationGate || {}).checks;
    if (checks && checks.length) {
      html += `<div class="task-history" style="margin-top:4px">` + checks.map((ck) =>
        `<div class="task-history-row"><span class="task-history-stage">gate: ${escapeHtml(ck.name)}</span> `
        + `<span class="badge ${ck.status === 'pass' ? 'ok' : ck.status === 'fail' ? 'bad' : ''}">${escapeHtml(ck.status)}</span>`
        + (ck.detail ? `<pre>${escapeHtml(ck.detail)}</pre>` : '') + `</div>`
      ).join('') + `</div>`;
    }
    html += `</div>`;
  }

  html += `<div class="field-label">Commits (${data.commits.length}, newest first)</div>`;
  if (!data.commits.length) {
    html += `<div class="meta">No commits found ahead of ${escapeHtml(b.mainBranch)}.</div>`;
  } else {
    html += data.commits.map((c) => {
      const when = c.date ? new Date(c.date).toLocaleString() : '';
      let row = `<div class="worker-card" style="margin:4px 0">`
        + `<div class="task-history-row"><span class="task-history-stage">${escapeHtml(c.subject)}</span> `
        + `<span class="meta">${escapeHtml(c.author)} · ${escapeHtml(when)} · <code>${escapeHtml(c.sha.slice(0, 8))}</code></span></div>`;
      // The commit's own message body -- and, when the Task: trailer resolves, that
      // task's REAL pipeline log (plan → implement tiers → review votes → disposition).
      if (c.task) {
        const t = c.task;
        row += `<div class="meta" style="margin-top:4px">task <code>${escapeHtml(t.id)}</code> · ${escapeHtml(t.state || '?')}`
          + (t.terminalDisposition ? ` · ${escapeHtml(t.terminalDisposition)}` : '')
          + (t.reviewVotes ? ` · review ${escapeHtml(t.reviewVotes)}` : '') + `</div>`;
        if (t.description) row += `<div style="font-size:12px;margin-top:4px">${escapeHtml(t.description)}</div>`;
        row += `<div class="task-history" style="margin-top:8px">` + (t.history || []).map((e) => {
          const eWhen = e.at ? new Date(e.at).toLocaleTimeString() : '';
          return `<div class="task-history-row"><span class="task-history-stage">${escapeHtml(e.stage || '?')}</span> `
            + `<span class="meta">${escapeHtml(eWhen)}</span>`
            + (e.detail ? ` <span style="font-size:12px">${escapeHtml(e.detail)}</span>` : '') + `</div>`;
        }).join('') + `</div>`;
      } else {
        if (c.taskId) row += `<div class="meta" style="margin-top:4px">task <code>${escapeHtml(c.taskId)}</code> — no queue record found</div>`;
        if (c.body) row += `<pre>${escapeHtml(c.body)}</pre>`;
      }
      return row + `</div>`;
    }).join('');
  }
  if (!branchIsActiveProject(b)) html = html.replace(/ data-open-hub="[^"]*"/g, '');  // that hub lives in another project's queue
  content.innerHTML = html;
  content.querySelectorAll('[data-open-hub]').forEach((el) => {
    el.onclick = (e) => {
      e.stopPropagation();
      openTaskAnywhere(el.dataset.openHub);
    };
  });
}

async function renderJobListTab() {
  const main = document.getElementById('main');
  const isStale = renderStaleCheck();
  let jobTypes;
  try {
    jobTypes = await fetchJson('/api/job-types');
  } catch (e) {
    console.error('renderJobListTab: failed to fetch /api/job-types', e);
    jobTypes = null;
  }
  // 2026-08-26, Grimmethy: "After looking at pipeline map I've realized that it really
  // should just be an extension of Job List instead of a new tab entirely" -- folded in
  // here rather than kept as its own tab. Row list is /api/pipeline-map's sources (straight
  // off the real registry via --dump-topology); /api/job-types carries the per-row
  // description/domain/priority/worker-type (also registry-driven, load_topology()) and the
  // editable state. Both include AGENT_MANAGER_REGISTER_PATH plugin sources, so neither
  // can drift the way the old client-side JOB_TYPES const did.
  let pipelineMap;
  try {
    pipelineMap = await fetchJson('/api/pipeline-map');
  } catch (e) {
    console.error('[pipeline-map] fetch failed:', e);
    pipelineMap = null;
  }
  const activeByName = {};
  const alwaysActiveByName = {};
  const priorityByName = {};
  const approvalModeByName = {};
  const workerTypeByName = {};
  const timesPerformedByName = {};
  const availableByName = {};
  const familyByName = {};
  const familyLabelByName = {};
  (jobTypes || []).forEach((j) => {
    activeByName[j.name] = j.active;
    alwaysActiveByName[j.name] = j.alwaysActive;
    priorityByName[j.name] = j.priority;
    approvalModeByName[j.name] = j.approvalMode;
    workerTypeByName[j.name] = j.workerType;
    timesPerformedByName[j.name] = j.timesPerformed;
    availableByName[j.name] = j.available;
    familyByName[j.name] = j.family || null;
    familyLabelByName[j.name] = j.familyLabel || null;
  });
  const descByName = {};
  const domainByName = {};
  (jobTypes || []).forEach((j) => { descByName[j.name] = j.description; domainByName[j.name] = j.domain; });

  const mapAvailable = !!(pipelineMap && pipelineMap.available);
  // Fall back to /api/job-types' own rows when /api/pipeline-map itself is unavailable
  // (node not on PATH, script error, etc.) -- /api/job-types has a committed topology
  // snapshot fallback so it stays populated; same "degrade, don't blank the tab" treatment.
  const sourceList = mapAvailable
    ? pipelineMap.sources
    : (jobTypes || []).map((j) => ({ name: j.name, priority: j.priority, liveCounts: {} }));

  // Backbone strip: total live count per stage, summed across every source at once.
  const stageTotals = {};
  for (const stage of PIPELINE_STAGE_ORDER) stageTotals[stage] = 0;
  for (const s of sourceList) {
    for (const [stage, count] of Object.entries(s.liveCounts || {})) {
      stageTotals[stage] = (stageTotals[stage] || 0) + count;
    }
  }
  const backboneHtml = mapAvailable ? `
    <div style="display:flex; gap:8px; flex-wrap:wrap; margin-bottom:16px;">
      ${PIPELINE_STAGE_ORDER.map((stage) => `
        <div style="flex:1; min-width:110px; background:var(--panel); border:1px solid var(--border); border-radius:8px; padding:12px; text-align:center;">
          <div style="font-size:22px; font-weight:700; color:${stageTotals[stage] > 0 ? 'var(--accent)' : 'var(--muted)'};">${stageTotals[stage]}</div>
          <div class="meta">${PIPELINE_STAGE_LABELS[stage]}</div>
        </div>
      `).join('<div style="align-self:center; color:var(--muted); font-size:18px;">→</div>')}
    </div>
  ` : '';

  // Sort by the EFFECTIVE priority (server override if any, else the registry/JOB_TYPES
  // static default) -- not the bare static default -- so an edit actually reorders the
  // table.
  const buildRow = (j, opts = {}) => {
    const alwaysActive = !!alwaysActiveByName[j.name];
    const isActive = jobTypes ? (activeByName[j.name] ?? true) : true;
    const checkbox = jobTypes
      ? `<input type="checkbox" class="job-type-toggle" data-source="${escapeAttr(j.name)}" ${isActive ? 'checked' : ''} ${alwaysActive ? 'disabled title="Always active -- cannot be turned off"' : ''}>`
      : `<span class="meta">?</span>`;
    // Priority cell: click-to-type input, relying on the browser's own native number-input
    // spinner for the "up1/down1" arrows the Brain Dump request asked for -- a separate
    // pair of custom buttons above/below the input (the original implementation) was
    // redundant with that native control and looked like a duplicate widget. Disabled
    // entirely when /api/job-types failed to load, same convention the checkbox already
    // uses for that case.
    const priorityCell = jobTypes
      ? `<input type="number" class="priority-input" data-source="${escapeAttr(j.name)}" value="${j.priority}">`
      : `<span class="meta">${j.priority}</span>`;
    // Approval mode (three-tier approval mode, 2026-07-26): a plain native <select> --
    // there's no custom-dropdown component anywhere in this dashboard, and a 3-option
    // enum is exactly what a native select is for. 'auto' applies automatically once
    // Ornith approves; 'approve'/'prompt' both wait for a manual Apply click on the
    // Approved tab -- 'prompt' only differs in getting an active badge there instead of
    // a plain count, never in whether this automatic loop touches it.
    const approvalMode = approvalModeByName[j.name] ?? 'auto';
    const approvalModeCell = jobTypes
      ? `<select class="approval-mode-select" data-source="${escapeAttr(j.name)}">
          ${['auto', 'prompt', 'approve'].map((m) => `<option value="${m}" ${m === approvalMode ? 'selected' : ''}>${m}</option>`).join('')}
        </select>`
      : `<span class="meta">${approvalMode}</span>`;
    // Worker Type: which worker actually claims this source's tasks -- 'ornith' (the
    // local, low-reasoning worker) or 'reasoning' (the Claude-backed high-reasoning
    // worker). Note for adhoc/research_task specifically: their actual draft call is
    // hardcoded to Claude regardless of this setting (see model-provider.js's
    // reasoningTierFor() comment), so overriding those two rows to 'ornith' only changes
    // which worker's claim filter picks the task up, not what drafts it.
    const workerType = workerTypeByName[j.name] ?? 'ornith';
    const workerTypeCell = jobTypes
      ? `<select class="worker-type-select" data-source="${escapeAttr(j.name)}">
          ${['ornith', 'reasoning'].map((w) => `<option value="${w}" ${w === workerType ? 'selected' : ''}>${w}</option>`).join('')}
        </select>`
      : `<span class="meta">${workerType}</span>`;
    // Times Performed: cumulative, all-time count of how many tasks this job type has
    // ever generated (Brain Dump, 2026-08-23) -- independent of the Active/Priority/
    // Approval Mode columns above, which only affect FUTURE tasks. Read-only here; the
    // one way to change it is the "Reset counts" button below, which zeroes every row at
    // once (see /api/job-types/reset-counts's own comment for why never a single row).
    const timesPerformed = timesPerformedByName[j.name] ?? 0;
    // Available: how many Strong-rated candidates this source's own backlog doc (e.g.
    // ARCH_REVIEW_CANDIDATES.md) still has waiting, not yet claimed by any in-queue
    // fulfillment task (app.py's available_candidate_counts()). Only a handful of sources
    // have an enumerable backlog doc at all (arch_review, arch_import_review,
    // observability_fix, performance_fix) -- null for everything else, shown as a blank
    // cell rather than a misleading 0 for a source whose real backlog size just isn't
    // tracked anywhere (an inbox folder, a flags file, external scanner output, ...).
    const available = jobTypes ? availableByName[j.name] : null;
    const availableCell = available == null ? '' : String(available);
    const behaviorCell = mapAvailable ? pipelineFlagBadges(j) : '<span class="meta">?</span>';
    const liveCell = mapAvailable
      ? (Object.entries(j.liveCounts || {}).filter(([, c]) => c > 0)
          .map(([stage, c]) => `<span class="badge warn" title="${PIPELINE_STAGE_LABELS[stage] || stage}">${PIPELINE_STAGE_LABELS[stage] || stage}: ${c}</span>`)
          .join(' ') || '<span class="meta">idle</span>')
      : '<span class="meta">?</span>';
    // Turns (min/avg/max) (2026-08-26, Grimmethy: "add turnsUsed recording... a data
    // point we track for each job type in the Job List itself (min/max/average)" --
    // prompted by the Chat-panel turn-budget investigation finding zero telemetry for
    // whether ANY runPlanWithTools()-backed source's turn cap is actually enough). Only
    // populated for sources that have gone through a real recorded call at least once
    // (model-stats.db's turns_used column, model-stats-db.js's own turns-summary event)
    // -- a blank cell means "not instrumented yet or never called," not "uses 0 turns."
    const turnsCell = j.turnsStats
      ? `${j.turnsStats.minTurns} / ${Math.round(j.turnsStats.avgTurns * 10) / 10} / ${j.turnsStats.maxTurns}<span class="meta"> (n=${j.turnsStats.calls})</span>`
      : '<span class="meta">—</span>';
    const nameCellStyle = opts.inFamily ? ' style="padding-left:24px"' : '';
    const trAttrs = opts.inFamily ? ` class="fam-member" data-fam-row="${escapeAttr(opts.inFamily)}"${opts.hidden ? ' style="display:none"' : ''}` : '';
    return `
    <tr${trAttrs}>
      <td>${checkbox}</td>
      <td>${priorityCell}</td>
      <td>${approvalModeCell}</td>
      <td>${workerTypeCell}</td>
      <td${nameCellStyle}><a href="#" class="job-log-link" data-job-log="${escapeAttr(j.name)}" title="Recent runs of this job type">${escapeHtml(j.name)}</a></td>
      <td>${domainByName[j.name] ?? '—'}</td>
      <td>${behaviorCell}</td>
      <td>${liveCell}</td>
      <td>${turnsCell}</td>
      <td>${timesPerformed}</td>
      <td>${availableCell}</td>
      <td>${escapeHtml(descByName[j.name] ?? '')}</td>
    </tr>
  `;
  };

  // Group family members (arch_discovery/arch_import/arch_review/arch_import_review, ...)
  // out of the flat priority sort: a family renders as one collapsible block positioned
  // at its lowest-priority member, with a group-level Priority input that shifts every
  // member together (POST /api/job-types/priority-family). Members are NOT guaranteed
  // contiguous in a global priority sort, so pulling them into a block means a family's
  // higher-priority members can appear ahead of a singleton that outranks them -- an
  // accepted trade for the grouping. Per-source overrides still work: expand and edit a
  // member row. Collapse state persists per family in localStorage.
  let collapsedFamilies;
  try {
    collapsedFamilies = new Set(JSON.parse(localStorage.getItem('joblist-collapsed-families') || '[]'));
  } catch (e) {
    collapsedFamilies = new Set();
  }

  const sorted = sourceList.slice()
    .map((j) => ({ ...j, priority: priorityByName[j.name] ?? j.priority }))
    .sort((a, b) => a.priority - b.priority);

  const familyMembers = {};
  for (const j of sorted) {
    const fam = familyByName[j.name];
    if (fam) (familyMembers[fam] = familyMembers[fam] || []).push(j);
  }

  const renderItems = [];
  const seenFamilies = new Set();
  for (const j of sorted) {
    const fam = familyByName[j.name];
    if (!fam) { renderItems.push({ sortKey: j.priority, kind: 'single', row: j }); continue; }
    if (seenFamilies.has(fam)) continue;
    seenFamilies.add(fam);
    const members = familyMembers[fam];
    const lo = Math.min(...members.map((m) => m.priority));
    const hi = Math.max(...members.map((m) => m.priority));
    renderItems.push({ sortKey: lo, kind: 'family', key: fam, label: familyLabelByName[members[0].name] || fam, members, lo, hi });
  }
  renderItems.sort((a, b) => a.sortKey - b.sortKey);

  const rows = renderItems.map((item) => {
    if (item.kind === 'single') return buildRow(item.row);
    const collapsed = collapsedFamilies.has(item.key);
    const spread = item.lo === item.hi ? `priority ${item.lo}` : `priority ${item.lo}–${item.hi}`;
    const headerPriorityCell = jobTypes
      ? `<input type="number" class="fam-priority-input" data-family="${escapeAttr(item.key)}" value="${item.lo}" title="Set this family's position — shifts every member by the same amount, keeping their internal order. Expand to override one row.">`
      : `<span class="meta">${item.lo}</span>`;
    const header = `
    <tr class="fam-header" style="background:var(--panel)">
      <td></td>
      <td>${headerPriorityCell}</td>
      <td colspan="10">
        <button type="button" class="fam-toggle" data-family="${escapeAttr(item.key)}"
          style="background:none;border:none;color:inherit;cursor:pointer;font:inherit;padding:0 8px 0 0">${collapsed ? '▶' : '▼'}</button>
        <b>${escapeHtml(item.label)}</b>
        <span class="meta"> — ${item.members.length} sources · ${spread}</span>
      </td>
    </tr>`;
    const memberRows = item.members.map((m) => buildRow(m, { inFamily: item.key, hidden: collapsed })).join('');
    return header + memberRows;
  }).join('');

  const unregistered = mapAvailable ? (pipelineMap.unregistered || []) : [];
  const unregisteredHtml = unregistered.length ? `
    <p class="meta" style="margin-top:16px;">Tasks in the queue under a source name with no matching registry entry (a renamed/retired source with old work still sitting around):</p>
    <table><thead><tr><th>Source name</th><th>Live counts</th></tr></thead><tbody>
      ${unregistered.map((u) => `<tr><td>${escapeHtml(u.name)}</td><td>${Object.entries(u.liveCounts).map(([st, c]) => `${PIPELINE_STAGE_LABELS[st] || st}: ${c}`).join(', ')}</td></tr>`).join('')}
    </tbody></table>
  ` : '';

  // Hand-authored detail insets: the two real multi-tier paths that don't reduce to a
  // single registry flag, kept as static text/boxes reviewed by hand (rare-changing)
  // rather than auto-generated.
  const detailInsetsHtml = mapAvailable ? `
    <div style="display:flex; gap:16px; flex-wrap:wrap; margin-top:24px;">
      <div style="flex:1; min-width:320px; background:var(--panel); border:1px solid var(--border); border-radius:8px; padding:16px;">
        <div style="font-weight:600; margin-bottom:8px;">Adhoc draft (domain:'adhoc', source:'manual')</div>
        <div class="meta" style="line-height:1.7;">
          A single local multi-turn agentic pass, <b>local-agentic-write</b> (local-agentic-write-draft.js) — real read/grep/glob/edit/write/run_bash tool access against an isolated worktree. No Claude tier, and no cheaper escalation tiers ahead of it: those existed 2026-09-01 through 2026-09-06, removed after real production history showed the cheap tiers won only ~11% of the time combined while costing the other ~89% their full time for nothing, and a safety audit found no incident of this pass's write access producing a bad edit a cheaper read-only tier would have caught. Declines (blocks for a human) if it can't confidently make the change.<br>
          Can resolve to <b>decompose</b> (task judged too large — queues 2+ fresh adhoc sub-tasks to <code>queue/adhoc/</code> instead of a diff) or <b>needs-human-decision</b> (routes to <code>queue/needs-clarification/</code>, never judged by an automatic reviewer).
        </div>
      </div>
      <div style="flex:1; min-width:320px; background:var(--panel); border:1px solid var(--border); border-radius:8px; padding:16px;">
        <div style="font-weight:600; margin-bottom:8px;">Split escape hatch (candidate-fulfillment sources — see "split-capable" badge)</div>
        <div class="meta" style="line-height:1.7;">
          Implement can output <code>{"mode":"split","candidates":[...]}</code> instead of a diff when the real candidate genuinely doesn't fit one atomic JSON edit (prompts.js's candidateSplitInstructions). Skips critique (no diff to critique) and goes straight to review, judged on scope-coverage rather than "does it contain code." At apply time, the sub-candidates are written back into the <i>same</i> candidates doc the original came from (the exact appender arch_discovery's own apply already uses) — each one then flows through the normal pickup loop on a later tick, small enough to land as its own single edit.
        </div>
      </div>
    </div>
  ` : '';

  if (isStale()) return;
  main.innerHTML = `<div style="margin-bottom:8px"><button id="reset-job-type-counts" class="secondary">Reset counts</button></div>`
    + backboneHtml
    + `<div class="table-scroll"><table><thead><tr><th>Active</th><th>Priority</th><th>Approval Mode</th><th>Worker Type</th><th>Source</th><th>Domain</th><th>Behavior</th><th>Live (in-flight)</th><th title="Min / Avg / Max turnsUsed across every recorded runPlanWithTools() call for this source">Turns (min/avg/max)</th><th>Times Performed</th><th>Available</th><th>Description</th></tr></thead><tbody>${rows}</tbody></table></div>`
    + unregisteredHtml
    + detailInsetsHtml;

  main.querySelectorAll('.job-log-link').forEach((a) => {
    a.onclick = (e) => { e.preventDefault(); openJobLog(a.dataset.jobLog); };
  });

  const resetButton = document.getElementById('reset-job-type-counts');
  if (resetButton) {
    resetButton.onclick = async () => {
      if (!confirm('Reset the "Times Performed" counter for every job type back to 0?')) return;
      resetButton.disabled = true;
      try {
        await fetch('/api/job-types/reset-counts', { method: 'POST' });
        await renderJobListTab();
      } catch (e) {
        alert('Could not reset counts: ' + e.message);
        resetButton.disabled = false;
      }
    };
  }

  main.querySelectorAll('.job-type-toggle').forEach((cb) => {
    cb.onchange = async () => {
      cb.disabled = true;
      try {
        await fetch('/api/job-types/toggle', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: cb.dataset.source, active: cb.checked }),
        });
      } catch (e) {
        alert('Could not update job type: ' + e.message);
        cb.checked = !cb.checked;
      }
      cb.disabled = false;
    };
  });

  // Submits a new priority for `source`, re-rendering the (now possibly re-sorted) tab
  // on success -- reverting the input's displayed value on failure rather than leaving
  // it showing an unsaved edit.
  const submitPriority = async (source, newPriority, revertTo) => {
    const controls = main.querySelectorAll(`[data-source="${CSS.escape(source)}"]`);
    controls.forEach((el) => { el.disabled = true; });
    try {
      await fetch('/api/job-types/priority', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: source, priority: newPriority }),
      });
      await renderJobListTab();
    } catch (e) {
      alert('Could not update priority: ' + e.message);
      controls.forEach((el) => { el.disabled = false; });
      const input = main.querySelector(`input.priority-input[data-source="${CSS.escape(source)}"]`);
      if (input) input.value = revertTo;
    }
  };

  main.querySelectorAll('.priority-input').forEach((input) => {
    const commit = () => {
      const parsed = parseInt(input.value, 10);
      const original = priorityByName[input.dataset.source];
      if (Number.isNaN(parsed) || parsed === original) { input.value = original; return; }
      submitPriority(input.dataset.source, parsed, original);
    };
    input.addEventListener('blur', commit);
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); input.blur(); } });
  });

  // Family collapse toggle: show/hide the member rows in place (no refetch) and remember
  // the choice per family.
  main.querySelectorAll('.fam-toggle').forEach((btn) => {
    btn.onclick = () => {
      const fam = btn.dataset.family;
      const collapse = !collapsedFamilies.has(fam);
      if (collapse) collapsedFamilies.add(fam); else collapsedFamilies.delete(fam);
      try { localStorage.setItem('joblist-collapsed-families', JSON.stringify([...collapsedFamilies])); } catch (e) { /* private mode */ }
      btn.textContent = collapse ? '▶' : '▼';
      main.querySelectorAll(`tr[data-fam-row="${CSS.escape(fam)}"]`).forEach((tr) => {
        tr.style.display = collapse ? 'none' : '';
      });
    };
  });

  // Family-level Priority: one number shifts every member of the family together (server
  // keeps the internal 70/71/80/81-style offsets). Re-renders on success so the table
  // re-sorts; reverts the field on failure.
  main.querySelectorAll('.fam-priority-input').forEach((input) => {
    const original = Number(input.value);
    const commit = async () => {
      const parsed = parseInt(input.value, 10);
      if (Number.isNaN(parsed) || parsed === original) { input.value = original; return; }
      input.disabled = true;
      try {
        const res = await fetch('/api/job-types/priority-family', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ family: input.dataset.family, base: parsed }),
        });
        if (!res.ok) throw new Error(await res.text());
        await renderJobListTab();
      } catch (e) {
        alert('Could not update family priority: ' + e.message);
        input.value = original;
        input.disabled = false;
      }
    };
    input.addEventListener('blur', commit);
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); input.blur(); } });
  });

  main.querySelectorAll('.approval-mode-select').forEach((select) => {
    select.onchange = async () => {
      const source = select.dataset.source;
      const original = approvalModeByName[source];
      const mode = select.value;
      select.disabled = true;
      try {
        await fetch('/api/job-types/approval-mode', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: source, mode }),
        });
      } catch (e) {
        alert('Could not update approval mode: ' + e.message);
        select.value = original;
      }
      select.disabled = false;
    };
  });

  main.querySelectorAll('.worker-type-select').forEach((select) => {
    select.onchange = async () => {
      const source = select.dataset.source;
      const original = workerTypeByName[source];
      const workerType = select.value;
      select.disabled = true;
      try {
        await fetch('/api/job-types/worker-type', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: source, workerType }),
        });
      } catch (e) {
        alert('Could not update worker type: ' + e.message);
        select.value = original;
      }
      select.disabled = false;
    };
  });
}

function fmtBytes(n) {
  if (n == null) return '-';
  const gb = n / (1024 ** 3);
  return gb >= 1 ? gb.toFixed(1) + ' GB' : (n / (1024 ** 2)).toFixed(0) + ' MB';
}

function fmtMiB(n) {
  if (n == null) return '-';
  return n >= 1024 ? (n / 1024).toFixed(1) + ' GB' : Math.round(n) + ' MiB';
}

function fmtTemp(c) { return c == null ? '-' : Math.round(c) + '°C'; }

function fmtPercent(p) { return p == null ? '-' : Math.round(p) + '%'; }

function renderSparkline(history, getValue, avg, label) {
  // The label is rendered as this chart's own heading -- baked in here, not left to
  // each call site to add separately, after a real regression (2026-09-06): the
  // multi-GPU rewrite passed `label` through for the empty-state message only, so
  // every sparkline with real data rendered with no visible heading at all -- three
  // unlabeled stacked charts per GPU, no way to tell utilization from VRAM from
  // temperature, or which GPU a given chart even belonged to. Baking the heading into
  // the function itself means no future call site can drop it again by omission.
  const heading = `<div class="field-label">${escapeHtml(label)} -- last 24h</div>`;
  const W = 300, H = 60, PAD = 3;
  const points = history
    .map((entry, i) => ({ i, v: getValue(entry) }))
    .filter(p => p.v != null);
  if (points.length < 2) return `${heading}<div class="meta">Not enough history yet to graph ${escapeHtml(label)}.</div>`;
  const values = points.map(p => p.v);
  const min = Math.min(...values, avg != null ? avg : values[0]);
  const max = Math.max(...values, avg != null ? avg : values[0]);
  const span = Math.max(max - min, 1);
  const x = (i) => PAD + (i / (history.length - 1)) * (W - PAD * 2);
  const y = (v) => PAD + (1 - (v - min) / span) * (H - PAD * 2);
  const linePoints = points.map(p => `${x(p.i).toFixed(1)},${y(p.v).toFixed(1)}`).join(' ');
  const last = points[points.length - 1];
  const avgY = avg != null ? y(avg) : null;
  return `
    ${heading}
    <svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" style="width:100%;height:60px;display:block">
      ${avgY != null ? `<line x1="${PAD}" y1="${avgY.toFixed(1)}" x2="${W - PAD}" y2="${avgY.toFixed(1)}" stroke="var(--muted)" stroke-width="1" stroke-dasharray="4,3" vector-effect="non-scaling-stroke"/>` : ''}
      <polyline points="${linePoints}" fill="none" stroke="var(--accent)" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" vector-effect="non-scaling-stroke"/>
      <circle cx="${x(last.i).toFixed(1)}" cy="${y(last.v).toFixed(1)}" r="3" fill="var(--accent)"/>
    </svg>
    <div class="meta">&#8212; current &nbsp;&nbsp; &#8901;&#8901;&#8901; 24h average</div>`;
}

// Watch-category checkboxes (2026-09-12): lets an operator narrow down what the
// hardware plugin's background sampler actually measures -- e.g. CPU stats only on a
// CPU-constrained box, since the goatmon-backed plugin's own real probe call (skipped
// entirely when nothing exclusive to it is checked, see that plugin's
// goatmon_watch_config.py) is genuinely expensive, not just noisy in the UI. Not every
// hardware-tab plugin supports this -- GET /api/hardware/watch-config degrades to `{}`
// when it doesn't (or nothing's active at all), so this renders nothing in that case
// rather than a checklist with no effect.
const HARDWARE_WATCH_CATEGORY_LABELS = {
  cpu: 'CPU', ram: 'RAM', disk: 'Disk', gpu: 'GPU',
  power: 'Power', sensors: 'Sensors', processes: 'Top processes', filesystems: 'Filesystems',
};

async function toggleHardwareWatchCategory(checkboxEl, category, checked) {
  checkboxEl.disabled = true;
  try {
    const resp = await fetch('/api/hardware/watch-config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ [category]: checked }),
    });
    if (!resp.ok) throw new Error('HTTP ' + resp.status);
    if (activeTab === 'hardware') await renderHardwareTab();
  } catch (e) {
    alert('Could not update watch setting: ' + e.message);
    checkboxEl.checked = !checked;
    checkboxEl.disabled = false;
  }
}

function renderWatchConfigChecklist(watchConfig) {
  const categories = Object.keys(watchConfig);
  if (!categories.length) return ''; // plugin doesn't support this -- render nothing.
  const items = categories.map((cat) => `
    <label style="display:inline-flex; align-items:center; gap:4px; margin-right:16px; cursor:pointer;">
      <input type="checkbox" ${watchConfig[cat] ? 'checked' : ''}
        onchange="toggleHardwareWatchCategory(this, '${cat}', this.checked)">
      <span class="meta">${escapeHtml(HARDWARE_WATCH_CATEGORY_LABELS[cat] || cat)}</span>
    </label>`).join('');
  return `
    <div class="field-label">Watching</div>
    <div style="margin-bottom:8px;">${items}</div>
    <div class="meta" style="margin-bottom:16px;">Unchecked categories stop being measured
      each tick (not just hidden here) -- on a CPU-constrained box, checking only CPU
      skips the plugin's own expensive probe call entirely.</div>`;
}

async function renderHardwareTab() {
  const main = document.getElementById('main');
  const isStale = renderStaleCheck();
  const [data, watchConfig] = await Promise.all([
    fetchJson('/api/hardware/stats'),
    fetchJson('/api/hardware/watch-config').catch(() => ({})),
  ]);
  if (isStale()) return;
  // Hardware is a swappable plugin slot (2026-09-05) -- "available: false" means no
  // plugin is currently active/running for it, distinct from a plugin running but
  // still warming up its first sample (which instead shows normally with nulls/no
  // history yet, same as before this change).
  if (data.available === false) {
    main.innerHTML = `
      <div class="empty">Hardware monitoring is off -- pick a plugin on the
        <a href="#" onclick="switchToTab('plugins'); return false;">Plugins tab</a>.</div>`;
    return;
  }
  const watchChecklistHtml = renderWatchConfigChecklist(watchConfig || {});
  const cur = data.current || {};
  const avg = data.averages || {};
  const history = data.history || [];
  const ram = cur.ram || {};
  const disk = cur.disk || {};
  // Multi-GPU (2026-09-05): prefer the full "gpus" list (both this repo's plugins can
  // report it -- see hardware_stats.py's _gpus()/goatmon_adapter.py's "gpus" key) so
  // every GPU on the box gets its own labeled section, not just whichever one a
  // legacy single-"gpu" heuristic picked as "primary". Falls back to a one-item list
  // from the singular "gpu" field for any plugin that only ever reports one.
  const gpuList = (cur.gpus && cur.gpus.length) ? cur.gpus : (cur.gpu ? [cur.gpu] : []);
  const gpuLabel = (g, i) => g.name || `GPU ${g.index != null ? g.index : i}`;
  // History rows carry the same "gpus" (or singular "gpu") shape per sample -- match
  // by array position, since a GPU's index/name is stable across samples on one box.
  const gpuHistoryValue = (entry, i, field) => {
    if (entry.gpus && entry.gpus[i]) return entry.gpus[i][field];
    if (i === 0 && entry.gpu) return entry.gpu[field];
    return null;
  };
  const gpuAvg = (i, field) => {
    const values = history.map(e => gpuHistoryValue(e, i, field)).filter(v => v != null);
    return values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
  };

  const tempStat = (label, curVal, avgVal) => `
    <div class="stat"><strong>${fmtTemp(curVal)}</strong>${escapeHtml(label)} temp (24h avg ${fmtTemp(avgVal)})</div>`;

  const gpuSections = gpuList.length ? gpuList.map((g, i) => `
    <div class="field-label">${escapeHtml(gpuLabel(g, i))}</div>
    <div class="stat-row">
      <div class="stat"><strong>${fmtPercent(g.utilizationPercent)}</strong>utilization (24h avg ${fmtPercent(gpuAvg(i, 'utilizationPercent'))})</div>
      <div class="stat"><strong>${fmtMiB(g.vramUsedMiB)} / ${fmtMiB(g.vramTotalMiB)}</strong>VRAM used</div>
      <div class="stat"><strong>${fmtTemp(g.temperatureCelsius)}</strong>temp (24h avg ${fmtTemp(gpuAvg(i, 'temperatureCelsius'))})</div>
    </div>
    ${renderSparkline(history, e => gpuHistoryValue(e, i, 'utilizationPercent'), gpuAvg(i, 'utilizationPercent'), `${gpuLabel(g, i)} utilization`)}
    ${renderSparkline(history, e => gpuHistoryValue(e, i, 'vramUsedMiB'), gpuAvg(i, 'vramUsedMiB'), `${gpuLabel(g, i)} VRAM used`)}
    ${renderSparkline(history, e => gpuHistoryValue(e, i, 'temperatureCelsius'), gpuAvg(i, 'temperatureCelsius'), `${gpuLabel(g, i)} temperature`)}
  `).join('') : `<div class="field-label">GPU</div><div class="meta">No GPU detected.</div>`;

  main.innerHTML = `
    ${watchChecklistHtml}
    <div class="field-label">System</div>
    <div class="stat-row">
      <div class="stat"><strong>${fmtPercent(cur.cpuPercent)}</strong>CPU utilization (24h avg ${fmtPercent(avg.cpuPercent)})</div>
      <div class="stat"><strong>${fmtBytes(ram.usedBytes)} / ${fmtBytes(ram.totalBytes)}</strong>RAM used</div>
      <div class="stat"><strong>${fmtBytes(disk.usedBytes)} / ${fmtBytes(disk.totalBytes)}</strong>disk used</div>
      ${tempStat('CPU', cur.cpuTemperatureCelsius, avg.cpuTemperatureCelsius)}
    </div>
    ${renderSparkline(history, e => e.cpuTemperatureCelsius, avg.cpuTemperatureCelsius, 'CPU temperature')}
    ${renderSparkline(history, e => e.cpuPercent, avg.cpuPercent, 'CPU utilization')}
    ${renderSparkline(history, e => e.ram ? e.ram.usedBytes : null, avg.ramUsedBytes, 'RAM used')}
    ${renderSparkline(history, e => e.disk ? e.disk.usedBytes : null, avg.diskUsedBytes, 'disk used')}

    ${gpuSections}

    ${cur.filesystems && cur.filesystems.length ? `
    <div class="field-label">Filesystems</div>
    <table style="width:100%; border-collapse:collapse;">
      <tr><th class="meta" style="text-align:left; padding:4px 8px 4px 0;">Mount</th>
          <th class="meta" style="text-align:left; padding:4px 8px;">Device</th>
          <th class="meta" style="text-align:left; padding:4px 8px;">Type</th>
          <th class="meta" style="text-align:right; padding:4px 0;">Used / total</th></tr>
      ${cur.filesystems.map(fs => `
        <tr>
          <td class="meta" style="padding:4px 8px 4px 0; word-break:break-all;">${escapeHtml(fs.mountPoint)}${fs.readOnly ? ' <span class="badge idle">ro</span>' : ''}</td>
          <td class="meta" style="padding:4px 8px; font-family:monospace;">${escapeHtml(fs.device)}</td>
          <td class="meta" style="padding:4px 8px;">${escapeHtml(fs.type)}</td>
          <td class="meta" style="padding:4px 0; text-align:right;">${fmtBytes(fs.usedBytes)} / ${fmtBytes(fs.totalBytes)}</td>
        </tr>`).join('')}
    </table>` : ''}

    ${(cur.power || (cur.runaways && cur.runaways.length)) ? `
    <div class="field-label">Power &amp; runaway processes</div>
    <div class="stat-row">
      ${cur.power && cur.power.packageWatts != null
        ? `<div class="stat"><strong>${cur.power.packageWatts.toFixed(1)} W</strong>package power${avg.powerPackageWatts != null ? ` (24h avg ${avg.powerPackageWatts.toFixed(1)} W)` : ''}</div>`
        : ''}
    </div>
    ${cur.power && cur.power.rails && cur.power.rails.length ? `
    <table style="width:100%; border-collapse:collapse; margin-top:8px;">
      ${cur.power.rails.map(r => `
        <tr><td class="meta" style="padding:4px 8px 4px 0;">${escapeHtml(r.name)}</td>
            <td class="meta" style="padding:4px 0;">${r.watts.toFixed(2)} W</td></tr>`).join('')}
    </table>` : ''}
    ${cur.runaways && cur.runaways.length ? `
    <table style="width:100%; border-collapse:collapse; margin-top:8px;">
      ${cur.runaways.map(a => `
        <tr><td class="meta" style="padding:4px 8px 4px 0; color:var(--bad);">pid ${a.pid}</td>
            <td class="meta" style="padding:4px 0;">${escapeHtml(a.headline)}</td></tr>`).join('')}
    </table>` : `<div class="meta" style="margin-top:8px;">No runaway processes detected.</div>`}
    ` : ''}

    ${cur.processes && cur.processes.length ? `
    <div class="field-label">Top processes by CPU</div>
    <table style="width:100%; border-collapse:collapse;">
      <tr><th class="meta" style="text-align:left; padding:4px 8px 4px 0;">Process</th>
          <th class="meta" style="text-align:right; padding:4px 8px;">PID</th>
          <th class="meta" style="text-align:right; padding:4px 8px;">CPU</th>
          <th class="meta" style="text-align:right; padding:4px 8px;">RAM</th>
          <th class="meta" style="text-align:right; padding:4px 8px;">Threads</th>
          <th class="meta" style="text-align:right; padding:4px 8px;">GPU</th>
          <th class="meta" style="text-align:left; padding:4px 0;">User / scope</th></tr>
      ${cur.processes.map(p => `
        <tr>
          <td class="meta" style="padding:4px 8px 4px 0;">${escapeHtml(p.name)}</td>
          <td class="meta" style="padding:4px 8px; text-align:right;">${p.pid}</td>
          <td class="meta" style="padding:4px 8px; text-align:right;">${fmtPercent(p.cpuPercent)}</td>
          <td class="meta" style="padding:4px 8px; text-align:right;">${fmtBytes(p.rssBytes)}</td>
          <td class="meta" style="padding:4px 8px; text-align:right;">${p.threads}</td>
          <td class="meta" style="padding:4px 8px; text-align:right;">${p.gpuPercent ? fmtPercent(p.gpuPercent) : '-'}</td>
          <td class="meta" style="padding:4px 0;">${escapeHtml(p.user || '-')} &middot; ${escapeHtml(p.scopeLabel || '-')}</td>
        </tr>`).join('')}
    </table>` : ''}

    <div class="meta" style="margin-top:16px">${history.length} sample${history.length === 1 ? '' : 's'} in the last 24h &middot; sampled every 10s.</div>
  `;
}

async function renderMain() {
  // The old queue tab names open the Work queue page with their filter on (work-queue-page.js).
  if (typeof workQueueRedirect === 'function' && workQueueRedirect(activeTab)) return;
  bumpRenderGeneration(); // supersedes any older in-flight render; renderers check renderStaleCheck() before writing
  if (activeTab !== 'workers' && typeof workersTabLeft === 'function') workersTabLeft();
  // Wrap the tab render in first-fetch retry logic: on timeout with no cached data,
  // show a loading placeholder and retry once (HUB1140 4/4).
  await withFirstFetchRetry(async () => {
    // Plugin-owned tab dispatch runs FIRST, ahead of every hardcoded branch below --
    // including the 'promptforge' one. Without this, a plugin's `tab.replaces` never
    // actually takes effect at render time: activeTab === 'promptforge' would always hit
    // the hardcoded branch and call core's own renderPromptForgeTab(), even while the
    // promptforge plugin is enabled and declares a pluginScript row for that exact key
    // (found live 2026-09-23 -- the manifest route served the plugin's script fine, but
    // renderMain() never actually called it, so the plugin was never really "in control"
    // the way docs/PLUGIN_API.md's contract describes). findTabByKey() only returns a row
    // with `pluginScript` set when mergePluginTabs() put one there for the CURRENT
    // enabled/replaces state, so a disabled or absent plugin falls straight through to
    // the hardcoded branches exactly as before.
    const pluginTab = findTabByKey(activeTab);
    if (pluginTab && pluginTab.pluginScript) await renderPluginTab(pluginTab);
    else if (activeTab === 'workers') await renderWorkers(true);
    else if (activeTab === 'hardware') await renderHardwareTab();
    else if (activeTab === 'models') await renderModelsTab();
    else if (activeTab === 'joblist') await renderJobListTab();
    else if (activeTab === 'plugins') await renderPluginsTab();
    else if (activeTab === 'deepdive') await renderDeepDiveTab();
    else if (activeTab === 'discovery') await renderDiscoveryTab();
    else if (activeTab === 'branches') await renderBranchesTab();
    else if (activeTab === 'reports') await renderReportsTab();
    else if (activeTab === 'concerns') renderConcernsTab(); else if (activeTab === 'questions') renderQuestionsTab();
    else if (activeTab === 'failures') renderFailuresTab(); else if (activeTab === 'wikilinks') renderWikilinksTab();
    else if (activeTab === 'schedule') renderScheduleTab();
    else if (activeTab === 'tokenfold') await renderTokenfoldTab(); else if (activeTab === 'triggers') await renderTriggersTab();
    else if (activeTab === 'promptforge') await renderPromptForgeTab();
    else if (activeTab === 'adforge') await renderAdForgeTab();
    else if (activeTab === 'scriptforge') await renderScriptForgeTab();
    else if (activeTab === 'adhoc') await renderAdhocTasksTab();
    else if (activeTab === 'concepts') await renderConceptsTab();
    else if (activeTab === 'filed') await renderFiledFindingsTab();
    else if (activeTab === 'hygiene') await renderHygieneTab();
    // Anything left (no plugin row, no hardcoded branch above) is a plain queue-state key
    // -- the plugin check for this same activeTab already ran once, at the top of this
    // function, before any hardcoded branch got a chance to run.
    else if (activeTab === 'workqueue') await renderWorkQueueTab(); else await renderQueueTab(activeTab);
  });
}

// 5s poll entry point: skipped while the previous cycle is still running (see
// runRefreshGuarded in core-ui.js) so a slow server can't stack concurrent cycles. The cycle
// AWAITS its renderMain() on purpose: if it didn't, the guard would only span the fetches, the
// next poll's renderMain() would bump the render generation before this one finished, and a
// tab whose render takes longer than 5s would be superseded every time and never paint.
function refresh() { return runRefreshGuarded(refreshCycle); }

// Header chip for host-memory pressure (model in core-ui.js memoryChipModel). Shown only while the broker reports tight/critical; the owner-only "Unload Ollama"
// button appears only when the broker says the action is enabled, and disappears for the session if the broker answers 403/404.
let memoryUnloadHidden = false;
function renderMemoryChip(memory) {
  const el = document.getElementById('memory-chip');
  if (!el) return;
  const model = memoryChipModel(memory);
  if (!model.visible) { el.hidden = true; el.className = ''; el.textContent = ''; el.title = ''; return; }
  el.hidden = false;
  el.className = model.className;
  el.title = model.title;
  el.textContent = model.text;
  if (model.canUnload && !memoryUnloadHidden) {
    const btn = document.createElement('button');
    btn.className = 'action';
    btn.style.marginLeft = '8px';
    btn.textContent = 'Unload Ollama';
    btn.title = 'Owner action: unload the Ollama models held on the GPU (nothing does this automatically)';
    btn.onclick = unloadOllamaFromChip;
    el.appendChild(btn);
  }
}

async function unloadOllamaFromChip() {
  if (!window.confirm('Unload the Ollama models? Running generations that use them will have to reload.')) return;
  try {
    const r = await fetch('/api/memory/unload-ollama', { method: 'POST' });
    if (r.status === 403 || r.status === 404) { memoryUnloadHidden = true; renderMemoryChip(counts && counts.memory); return; }
    const body = await r.json().catch(() => ({}));
    const el = document.getElementById('memory-chip');
    if (el) el.title = r.ok ? `Unloaded: ${(body.unloaded || []).join(', ') || 'nothing was loaded'}` : `Unload failed: ${body.error || r.status}`;
  } catch (e) {
    const el = document.getElementById('memory-chip');
    if (el) el.title = `Unload failed: ${e.message}`;
  }
}

// The page's refresh, in the parts the live updates (live-updates.js) ask for one at a time. refreshCycle() below is all of them in order: the page-load refresh, the
// action-triggered refreshes and the fallback poll when the event stream is unavailable.
async function refreshSummary() {
  try {
    counts = await fetchJson('/api/summary');
    document.getElementById('pipeline-status').textContent = 'connected';
    renderMemoryChip(counts.memory);
  } catch (e) {
    document.getElementById('pipeline-status').textContent = 'disconnected';
  }
}

// Re-sync plugin-declared tabs (piece 5; docs/design-notes/hub-tasks-extraction-plan.md section 5) so a plugin toggled off/removed from elsewhere drops its nav row promptly instead of
// only at next page load. -> true when the tab the user was looking at vanished and redirectFromGoneActiveTab() already did the full leave/enter transition to a safe
// fallback tab: the caller must then skip its own render calls, which would double-render on top of that.
async function refreshPluginTabs() {
  await syncPluginTabs();
  return redirectFromGoneActiveTab();
}

// Project and Brain Dump tabs manage their own rendering (enter*Tab/leave*Tab) so a user's in-progress folder browsing or a half-typed capture note isn't wiped out by a
// generic redraw; promptforge / adforge / scriptforge are embedded iframes that a redraw would reload out from under the user's inputs; concepts, filed and branches lost
// clicks to a mid-click rebuild (branches also has its own diffing refresh, refreshBranchesTab). The list is SELF_RENDERING_TABS in live-updates.js.
async function refreshMain() {
  if (!isSelfRenderingTab(activeTab)) await renderMain();
}

async function refreshCycle() {
  await refreshSummary();
  if (await refreshPluginTabs()) return;
  renderNav();
  await refreshMain();
}

// What the event stream asked for (a plan from planForEvent), in the same order refreshCycle uses.
async function applyLivePlan(plan) {
  if (plan.summary) await refreshSummary();
  if (plan.plugins && await refreshPluginTabs()) return;
  if (plan.nav) renderNav();
  if (plan.main) await refreshMain();
  if (plan.branches && typeof refreshBranchesTab === 'function') await refreshBranchesTab({ kick: !!plan.kick });
  if (plan.panels) await refreshActiveTabPanels();
  if (plan.modal && typeof refreshTaskDetailModal === 'function') await refreshTaskDetailModal();
  if (plan.touchpoints && typeof refreshTouchpointsChip === 'function') await refreshTouchpointsChip();
}

// The open self-rendering tab's own panel refreshers (it is never redrawn whole): the Project tab's pipeline and status panels, the Brain Dump tab's entry list (unforced: it skips an open edit or discussion), the Hygiene tab's inventory (quiet: no spinner; its own in-flight guard drops an overlapping load).
async function refreshActiveTabPanels() {
  if (activeTab === 'project' && typeof refreshPipelineStatus === 'function') {
    await refreshPipelineStatus();
    if (typeof refreshProjectStatus === 'function') await refreshProjectStatus();
  } else if (activeTab === 'brain-dump' && typeof refreshBrainDumpEntries === 'function') {
    await refreshBrainDumpEntries();
  } else if (activeTab === 'hygiene' && typeof loadHygiene === 'function') {
    await loadHygiene({ quiet: true });
  }
}

function startPageLiveUpdates() {
  return startLiveUpdates({
    EventSource: typeof EventSource !== 'undefined' ? EventSource : null,
    apply: (plan) => runRefreshGuarded(() => applyLivePlan(plan)),
    poll: async () => { await refresh(); await refreshActiveTabPanels(); if (typeof refreshTaskDetailModal === 'function') await refreshTaskDetailModal(); },     // the closed-stream fallback also keeps the open tab's panels current
    getTab: () => activeTab,
    isPluginTab: (tab) => { const t = typeof findTabByKey === 'function' ? findTabByKey(tab) : null; return !!(t && t.pluginScript); },
    pluginNameOf: (tab) => { const t = typeof findTabByKey === 'function' ? findTabByKey(tab) : null; return (t && t.pluginScript && typeof t.pluginName === 'string') ? t.pluginName : null; },
    setStatus: (text) => { document.getElementById('pipeline-status').textContent = text; },
  });
}

function escapeAttr(s) { return String(s).replace(/"/g, '&quot;'); }


// Concerns tab (CEO Concerns): the page is served by routes/concerns.py at /concerns and keeps its own state; it is never redrawn by a refresh.
function renderConcernsTab() {
  if (document.querySelector('#main .concerns-frame')) return;
  document.getElementById('main').innerHTML = '<iframe class="concerns-frame" src="/concerns" title="Concerns" style="width:100%;height:calc(100vh - 90px);border:0"></iframe>';
}

// Waiting questions tab: the page is served by routes/concerns.py at /api/questions/page; like Concerns it keeps its own state (a half-typed answer).
function renderQuestionsTab() {
  if (document.querySelector('#main .questions-frame')) return;
  document.getElementById('main').innerHTML = '<iframe class="questions-frame" src="/api/questions/page" title="Waiting questions" style="width:100%;height:calc(100vh - 90px);border:0"></iframe>';
}

// Schedule tab: the page is served by routes/schedule.py at /schedule; it loads itself and is never redrawn by a refresh.
function renderScheduleTab() {
  if (document.querySelector('#main .schedule-frame')) return;
  document.getElementById('main').innerHTML = '<iframe class="schedule-frame" src="/schedule" title="Schedule" style="width:100%;height:calc(100vh - 90px);border:0"></iframe>';
}

// Failures tab (Feature Forge 'A Failures tab on the dashboard' FF-2): the page is served by routes/failures.py at /failures
// (one row per cause from src/lib/failure-reader.js, with the resolved marks); the tab shows it in place.
function renderFailuresTab() {
  document.getElementById('main').innerHTML = '<iframe class="failures-frame" src="/failures" title="Failures" style="width:100%;height:calc(100vh - 90px);border:0"></iframe>';
}
