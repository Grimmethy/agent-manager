// Cards for the agent-manager-pipeline-ops workers built on src/worker-kit.js (the poll scout, then the merge-ready checker, the merger and the idle-cost steward) for the Workers tab.
// Like the branch verifier and the Needs-Work worker they are CLIs started by the watchdog trigger (no timer), not lanes: same layout as the Needs-Work card (id left; mode badge, trigger
// badge, "last tick" and the Turn on/off button stacked right; one meta line; click the card to open the history and the questions waiting for you). ONE data-driven card for every
// worker: a plain global <script> of pure string builders (no DOM, no fetch, no require), loaded by index.html after needswork-worker-panel.js; workers-tab.js appends
// renderPipelineOpsWorkersSection(payload). `payload` is the GET /api/pipeline-ops-workers body (routes/pipeline_ops_workers.py): {workers: {<name>: card payload}}.

function poWorkerEsc(value) {
  return String(value === undefined || value === null ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function poWorkerInt(n) {
  return String(Math.round(Number(n) || 0)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

function poWorkerCut(text, max) {
  const t = String(text === undefined || text === null ? '' : text);
  return t.length > max ? t.slice(0, max - 1) + '…' : t;
}

// 45 -> '45s', 125 -> '2m', 7300 -> '2h 1m', 200000 -> '2d 7h'; unknown -> ''.
function poWorkerAge(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '';
  const s = Math.floor(seconds);
  if (s < 60) return s + 's';
  const m = Math.floor(s / 60);
  if (m < 60) return m + 'm';
  const h = Math.floor(m / 60);
  if (h < 48) return h + 'h ' + (m % 60) + 'm';
  return Math.floor(h / 24) + 'd ' + (h % 24) + 'h';
}

// The cards in the order they are shown, with the name on the card and what the worker does (the tooltip of the mode badge).
const poWorkerInfo = {
  scout: { label: '🔎 poll scout', does: 'files one low-priority task per repo for new polls' },
  checker: { label: '✅ merge-ready checker', does: 'records a merge verdict for branches that pass every check' },
  merger: { label: '🔀 merger', does: 'merges branches the checker approved' },
  steward: { label: '📉 idle-cost steward', does: 'files a task for the worst rising idle-cost originator' },
  hub: { label: '🧩 hub worker', does: 'drains the hidden hubs: answers or requeues stuck pieces, replaces abandoned ones, retires dead hubs' },
  atomizer: { label: '⚛️ task atomizer', does: 'built on src/worker-kit.js (HUB0014, docs/task-atomizer.md): replays a loop\'s model stages on smaller models and files the next step: lower a stage, split it, or ask the owner' },
  featuremanager: { label: '🧭 feature manager', does: 'built on src/worker-kit.js: decides the next step for each feature and records it in the ledger' },
  yield: { label: '🎯 first-pass report', does: 'reports how many builds pass on the first try, why the others fail, and which stopped records would pass now (no model call)' },
  deadend: { label: '🪦 dead-end register', does: 'lists every open stopped task and needs-work branch with its cause, age and responder (no model call)' },
  shepherd: { label: '🐑 feature shepherd', does: 'does the mechanical feature-manager jobs (clear a dirty checkout, set premium, pin a piece to a lane, retire a superseded hub, recommend a project switch) with no model call' },
  hubsplit: { label: '✂️ hub split', does: 'built on the pipeline-ops hub-split worker (src/hubsplit-worker.js, docs/failure-investigation.md): records its decisions in its ledger' },
};
const poWorkerOrder = ['scout', 'checker', 'merger', 'steward', 'hub', 'hubsplit', 'atomizer', 'featuremanager', 'shepherd', 'yield', 'deadend'];

function poWorkerLabel(name) {
  return poWorkerInfo[name] ? poWorkerInfo[name].label : name;
}

function poWorkerModeBadge(name, mode) {
  const does = poWorkerInfo[name] ? poWorkerInfo[name].does : 'acts';
  if (mode === 'on') return '<span class="badge ok" title="Live: the worker ' + poWorkerEsc(does) + '">live</span>';
  if (mode === 'off') return '<span class="badge idle" title="MODE=off: the worker does nothing">off</span>';
  if (mode === 'dry-run') return '<span class="badge hold" title="The worker only writes what it WOULD do to its ledger; nothing is ' + poWorkerEsc(does) + '">dry-run</span>';
  return '<span class="badge idle" title="No decision has been recorded yet">no runs yet</span>';
}

// The watchdog calls the trigger about once a minute and it rewrites its heartbeat every time, so a heartbeat older than this means the watchdog or the plugin entry is broken.
const poWorkerTriggerSilentS = 300;

function poWorkerTriggerBadge(t) {
  const ended = t && Number.isFinite(t.endedAgeS) ? ' The last drain ended ' + poWorkerAge(t.endedAgeS) + ' ago' + (t.stopped ? ' (' + poWorkerEsc(t.stopped) + ')' : '') + '.' : '';
  const checked = t && Number.isFinite(t.checkedAgeS) ? ' Checked ' + poWorkerAge(t.checkedAgeS) + ' ago.' : '';
  if (t && t.state === 'listening') return '<span class="badge ok" title="The worker is up and waiting: it reacts within seconds of a change it watches.">listening</span>';
  if (t && t.state === 'draining') return '<span class="badge ok" title="A drain is running: the watchdog saw new input and the worker is ticking through it.">draining</span>';
  if (t && Number.isFinite(t.checkedAgeS) && t.checkedAgeS > poWorkerTriggerSilentS) return '<span class="badge warn" title="The watchdog has not called the trigger for ' + poWorkerAge(t.checkedAgeS) + '. It normally does about once a minute: check the watchdog and the watchdogScripts entry.">trigger silent</span>';
  if (t && t.state === 'backlog') return '<span class="badge warn" title="The last drain stopped at its cap with work left; the next watchdog tick continues it.' + ended + checked + '">backlog</span>';
  if (t && t.state === 'idle') return '<span class="badge ok" title="The watchdog trigger is armed: it starts a drain when the input changes.' + ended + checked + '">trigger on</span>';
  return '<span class="badge warn" title="The watchdog trigger has not run yet. Check that watchdogScripts for this worker is set on its plugins.json entry.">no trigger yet</span>';
}

function poWorkerTriggerCheckedText(t) {
  return t && Number.isFinite(t.checkedAgeS) ? 'trigger checked ' + poWorkerAge(t.checkedAgeS) + ' ago' : '';
}

function poWorkerSwitchBadge(sw) {
  if (!sw) return '';   // only called for a switched-off worker
  const since = sw.disabledAt ? ' since ' + poWorkerEsc(sw.disabledAt) : '';
  return '<span class="badge idle" title="Switched off' + since + ': the worker\'s ticks do nothing until you turn it back on">switched off</span>';
}

function poWorkerSwitchButton(name, sw) {
  const off = !!(sw && sw.disabled === true);
  const title = off
    ? 'Switch the ' + name + ' worker back on: it decides again at its next tick (within a minute).'
    : 'Switch the ' + name + ' worker off: new ticks do nothing (a tick already running finishes). The watchdog trigger keeps running; nothing is deleted.';
  return '<button type="button" class="secondary po-worker-switch-btn" data-po-worker="' + poWorkerEsc(name) + '" data-next-enabled="' + (off ? 'true' : 'false') + '" title="' + poWorkerEsc(title)
    + '" style="margin-top:4px">' + (off ? '⏻ Turn on' : '⏻ Turn off') + '</button>';
}

// Which cards are open (a click on a card flips its flag and redraws), by worker name.
const poWorkerExpanded = {};

const poWorkerHoldLimit = 2;
const poWorkerQuestionChars = 90;

// "FILE-TASK 4 · HOLD-FOR-OWNER 2"; the collapsed card shows the biggest three and a "+n more".
function poWorkerTodayText(p, limit) {
  const entries = Object.entries(p.today || {}).sort((a, b) => b[1] - a[1]);
  if (!entries.length) return 'no decisions today';
  const shown = entries.slice(0, limit || entries.length).map(([k, n]) => poWorkerEsc(k) + ' ' + poWorkerInt(n)).join(' · ');
  return shown + (limit && entries.length > limit ? ' +' + (entries.length - limit) + ' more' : '');
}

function poWorkerCountsText(p) {
  const failed = Number(p.failedToday) > 0 ? ' · <span class="badge warn" title="Actions that failed or were refused; the item is looked at again later">' + poWorkerInt(p.failedToday) + ' failed</span>' : '';
  return poWorkerInt(p.actedToday) + ' acted today' + failed;
}

function poWorkerItemsText(i) {
  return i && Number(i.total) > 0 ? poWorkerInt(i.total) + ' items with a decision' : 'nothing decided yet';
}

// The questions waiting for the owner: at most `limit` of them (0 = all), each cut at poWorkerQuestionChars with the full question and the recommendation in the tooltip.
function poWorkerHoldsHtml(p, limit) {
  const holds = Array.isArray(p.holds) ? p.holds : [];
  if (!holds.length) return '';
  const shown = limit ? holds.slice(0, limit) : holds;
  const total = Number.isFinite(p.holdCount) ? p.holdCount : holds.length;
  const rows = shown.map((h) => '<div class="meta" style="margin-top:2px" title="' + poWorkerEsc(h.question) + (h.recommendation ? ' — Recommended: ' + poWorkerEsc(h.recommendation) : '') + '">'
    + '<span class="badge warn">question</span> ' + poWorkerEsc(poWorkerCut(h.question, poWorkerQuestionChars))
    + (h.recommendation ? ' → ' + poWorkerEsc(poWorkerCut(h.recommendation, poWorkerQuestionChars)) : '')
    + ' · ' + poWorkerEsc(poWorkerCut(h.key, 50)) + (h.ageS !== null && h.ageS !== undefined ? ' · ' + poWorkerEsc(poWorkerAge(h.ageS)) : '') + '</div>').join('');
  const more = total > shown.length ? '<div class="meta" style="margin-top:2px">+' + (total - shown.length) + ' more waiting</div>' : '';
  return '<div style="margin-top:6px">' + rows + more + '</div>';
}

function poWorkerRecentHtml(name, recent) {
  if (!recent || !recent.length) return '<div class="meta" style="margin-top:8px">No decisions recorded yet.</div>';
  const rows = recent.map((r) => '<div class="meta" style="margin-top:2px" title="' + poWorkerEsc(r.key) + ' — ' + poWorkerEsc(r.reason) + '">'
    + poWorkerEsc(String(r.at || '').slice(11, 16)) + ' · ' + poWorkerEsc(r.outcome || 'no outcome') + ' · ' + poWorkerEsc(poWorkerCut(r.key, 60))
    + (r.mode === 'dry-run' ? ' · dry-run' : '') + (r.result ? ' · ' + poWorkerEsc(poWorkerCut(r.result, 40)) : '') + '</div>').join('');
  return '<div style="margin-top:8px"><strong>' + poWorkerEsc(poWorkerLabel(name)) + ' history</strong>' + rows + '</div>';
}

// The merger card's last batch block (payload.batch from routes/pipeline_ops_workers.py): three marker states --
// 'none' (no ledger / empty), 'error' (ledger could not be read), 'ok' (the real data). One column at 375 px;
// long branch names wrap instead of scrolling sideways. No timer, no sleep.
function poWorkerBatchSection(batch) {
  if (!batch || batch.state === 'none') {
    return '<div class="meta" style="margin-top:6px"><span class="badge idle">batch</span> No batch yet</div>';
  }
  if (batch.state === 'error') {
    return '<div class="meta" style="margin-top:6px"><span class="badge warn">batch</span> The ledger cannot be read.</div>';
  }
  // state === 'ok'
  const outs = Array.isArray(batch.outs) ? batch.outs : [];
  const lines = [];
  lines.push('<div class="meta" style="margin-top:6px"><span class="badge idle">batch</span> in: ' + poWorkerInt(batch.inCount) + ' · out: ' + poWorkerInt(outs.length) + ' · ' + poWorkerEsc(batch.mode) + ' · ' + poWorkerEsc(batch.time) + '</div>');
  if (Array.isArray(batch.titles) && batch.titles.length) {
    lines.push('<div class="meta" style="margin-top:2px;overflow-wrap:anywhere;word-break:break-word">folded: ' + batch.titles.map(poWorkerEsc).join(' · ') + '</div>');
  }
  if (outs.length) {
    const list = outs.map((o) => '<div class="meta" style="margin-top:2px;overflow-wrap:anywhere;word-break:break-word">' + poWorkerEsc(o.branch) + ' — ' + poWorkerEsc(o.reason) + '</div>').join('');
    lines.push(list);
  }
  lines.push('<div class="meta" style="margin-top:2px">clean runs: ' + poWorkerInt(batch.cleanRuns) + '</div>');
  return lines.join('');
}

// The first-pass card's figures (payload.report, routes/yield_report_card.py). Stacked lines that wrap, so it stays one column on a phone.
function poWorkerReportHtml(r) {
  if (!r) return '';
  const line = (html) => '<div class="meta" style="margin-top:2px;overflow-wrap:anywhere">' + html + '</div>';
  const block = (html) => '<div class="po-worker-report" style="margin-top:6px">' + html + '</div>';
  if (r.state === 'missing') return block(line('<span class="badge warn">no report</span> No report has been written yet.'));
  if (r.state !== 'ok' && r.state !== 'stale') return block(line('<span class="badge warn">report unreadable</span> The report file cannot be read.'));
  const stale = r.state === 'stale' ? '<span class="badge warn" title="The report is older than a day">stale</span> report written ' + poWorkerEsc(poWorkerAge(r.ageS)) + ' ago · ' : '';
  const rate = r.decided > 0 ? Math.round(100 * r.pass / r.decided) + '% (' + poWorkerInt(r.pass) + ' of ' + poWorkerInt(r.decided) + ' code builds' : 'no result yet (0 code builds decided';
  const causes = Array.isArray(r.topCauses) ? r.topCauses : [];
  const more = r.causeCount > causes.length ? line('+' + poWorkerInt(r.causeCount - causes.length) + ' more causes') : '';
  // The failures by stop facts (src/yield-groups.js): each group is a row that opens on tap to list its task ids. Only when the report has the groups.
  const groups = Array.isArray(r.topGroups) ? r.topGroups : [];
  const moreGroups = r.groupCount > groups.length ? line('+' + poWorkerInt(r.groupCount - groups.length) + ' more groups') : '';
  const groupRows = groups.map((g) => {
    const ids = Array.isArray(g.taskIds) ? g.taskIds : [];
    const idMore = g.count > ids.length ? ' +' + poWorkerInt(g.count - ids.length) + ' more (yield-report.json has all)' : '';
    return '<details style="margin-top:2px"><summary class="meta" style="overflow-wrap:anywhere;cursor:pointer">' + poWorkerInt(g.count) + ' × ' + poWorkerEsc(g.key)
      + '</summary><div class="meta" style="overflow-wrap:anywhere">' + poWorkerEsc(ids.join(', ')) + poWorkerEsc(idMore) + '</div></details>';
  }).join('');
  const groupBlock = r.hasGroups ? line(groups.length ? 'First-try failures by stop facts (tap a row for its task ids):' : 'No first-try failures to group.') + groupRows + moreGroups : '';
  // The answer scores (src/yield-score.js, through the report and routes/yield_report_card.py): the owner's line, then one row per scored cause that opens on tap to its checks and record ids.
  const scores = Array.isArray(r.topScores) ? r.topScores : [];
  const scoreLine = r.scoreLine && Number.isFinite(r.scoreLine.share) && Number.isFinite(r.scoreLine.checks)
    ? 'Line: ' + Math.round(100 * r.scoreLine.share) + '% of at least ' + poWorkerInt(r.scoreLine.checks) + ' checks' : 'Line not set';
  const scoreRows = scores.map((c) => {
    const ids = Array.isArray(c.taskIds) ? c.taskIds : [];
    const problems = Array.isArray(c.problems) ? c.problems : [];
    return '<details style="margin-top:2px"><summary class="meta" style="overflow-wrap:anywhere;cursor:pointer">' + poWorkerEsc(c.verdict || 'no verdict') + ' · ' + poWorkerInt(c.passed) + ' of '
      + poWorkerInt(c.ran) + ' checks · ' + poWorkerEsc(c.state) + '</summary>'
      + problems.map((x) => '<div class="meta" style="overflow-wrap:anywhere">' + poWorkerEsc(x.state) + ': ' + poWorkerEsc(x.check) + (x.why ? ' — ' + poWorkerEsc(x.why) : '') + '</div>').join('')
      + '<div class="meta" style="overflow-wrap:anywhere">' + poWorkerEsc(ids.join(', ')) + '</div></details>';
  }).join('');
  const moreScores = r.scoreCount > scores.length ? line('+' + poWorkerInt(r.scoreCount - scores.length) + ' more scored causes') : '';
  const droppedScores = r.scoreDropped > 0 ? line(poWorkerInt(r.scoreDropped) + ' score entries could not be read') : '';
  const scoreBlock = r.hasScores === true
    ? line('Answer scores. ' + poWorkerEsc(scoreLine)) + (scores.length ? scoreRows : line('No scored cause yet.')) + moreScores + droppedScores
    : line('No score yet.');
  return block(line(stale + '<strong>First pass ' + rate + ', ' + poWorkerInt(r.pending) + ' pending)</strong>')
    + line(causes.length ? 'Top causes of first-try failure:' : 'No first-try failures.')
    + causes.map((c) => line(poWorkerInt(c.count) + ' × ' + poWorkerEsc(c.cause))).join('') + more
    + groupBlock
    + scoreBlock
    + line(poWorkerInt(r.wouldPass) + ' stopped records would pass now · ' + poWorkerInt(r.unreadable) + ' unreadable records'));
}

// The first-pass card's investigation lines (payload.investigation, routes/yield_report_card.py read_investigation): the investigation switch, and per model how many
// causes it closed alone and how many it failed on. Stacked lines, one column on a phone. A dry run says it takes no action, so the 'live' badge above is not read as 'acting'.
function poWorkerInvestigationHtml(inv) {
  if (!inv || inv.state === 'missing') return '';
  const line = (html) => '<div class="meta" style="margin-top:2px;overflow-wrap:anywhere">' + html + '</div>';
  const block = (html) => '<div class="po-worker-investigation" style="margin-top:6px">' + html + '</div>';
  if (inv.state !== 'ok') return block(line('<span class="badge warn">investigation unreadable</span> The investigation state cannot be read.'));
  const mode = inv.mode === 'dry-run' || inv.mode === 'on' || inv.mode === 'off' ? inv.mode : null;
  const badge = mode === null ? '<span class="badge warn">mode not recorded</span>'
    : '<span class="badge ' + (mode === 'on' ? 'ok' : 'warn') + '">' + poWorkerEsc(mode) + '</span>';
  const says = mode === 'dry-run' ? ' takes no action: it only records what it would escalate' : mode === 'off' ? ' is switched off' : mode === 'on' ? ' is acting' : '';
  const models = Array.isArray(inv.models) ? inv.models : [];
  return block(line('<strong>Investigation</strong> ' + badge + poWorkerEsc(says))
    + models.map((m) => line(poWorkerEsc(m.model) + ': ' + poWorkerInt(m.closedAlone) + ' closed alone, ' + poWorkerInt(m.failed) + ' failed')).join(''));
}

// The dead-end register card's figures (payload.register, routes/deadend_register_card.py): the total, the oldest age, one line per cause and per responder. Stacked
// lines that wrap, no table and nothing on hover, so it reads on a phone without opening the card.
function poWorkerRegisterHtml(r) {
  if (!r) return '';
  const line = (html) => '<div class="meta" style="margin-top:2px;overflow-wrap:anywhere">' + html + '</div>';
  const block = (html) => '<div class="po-worker-register" style="margin-top:6px">' + html + '</div>';
  if (r.state !== 'ok' && r.state !== 'stale') {
    return block(line('<span class="badge warn">no data yet</span> ' + (r.state === 'missing' ? 'There is no register file.' : 'The register file cannot be read.'))
      + line(r.lastGoodAt ? 'Last good read: ' + poWorkerEsc(r.lastGoodAt) : 'No good read since the dashboard started.'));
  }
  const c = r.card;
  const written = 'register written ' + poWorkerEsc(poWorkerAge(r.ageS)) + ' ago';
  const stale = r.state === 'stale' ? '<span class="badge warn">stale</span> Something changed after this register was started. ' : '';
  const rows = (list, key) => list.map((i) => line(poWorkerInt(i.count) + ' × ' + poWorkerEsc(i[key]))).join('');
  const skipped = Number(r.counts.projectsSkipped) || 0;
  const unreadable = Number(r.counts.unreadableRecords) || 0;
  return block(line('<strong>' + poWorkerInt(c.total) + ' open cases</strong>')
    + line(stale + written)
    + (c.oldest ? line('Oldest: ' + poWorkerEsc(poWorkerAge(c.oldest.ageS)) + ' (' + poWorkerEsc(c.oldest.cause) + ')') : '')
    + (skipped ? line('<span class="badge warn">incomplete</span> projects skipped: ' + poWorkerInt(skipped)) : '')
    + (unreadable ? line('<span class="badge warn">unreadable</span> records that cannot be read: ' + poWorkerInt(unreadable)) : '')
    + r.ledgers.filter((l) => l.state !== 'ok').map((l) => line('<span class="badge warn">ledger ' + poWorkerEsc(l.state) + '</span> ' + poWorkerEsc(l.tool) + (l.why ? ': ' + poWorkerEsc(l.why) : ''))).join('')
    + (c.byCause.length ? line('By cause:') + rows(c.byCause, 'cause') : '')
    + (c.byResponder.length ? line('By responder:') + rows(c.byResponder, 'responder') : ''));
}

function buildPipelineOpsWorkerHtml(name, p) {
  if (!p || !p.configured) return '';
  const off = !!(p.switch && p.switch.disabled === true);
  const open = poWorkerExpanded[name] === true;
  const age = poWorkerAge(p.lastTickAgeS);
  const head = '<div class="row"><span class="id">' + poWorkerEsc(poWorkerLabel(name)) + '</span><div class="badge-col">'
    + (off ? poWorkerSwitchBadge(p.switch) : poWorkerModeBadge(name, p.mode)) + ' ' + poWorkerTriggerBadge(p.trigger)
    + '<span class="state-timer">' + (age ? 'last tick ' + poWorkerEsc(age) + ' ago' : 'no tick recorded yet') + '</span>'
    + poWorkerSwitchButton(name, p.switch) + '</div></div>';
  const meta = '<div class="meta">' + poWorkerCountsText(p) + ' · ' + poWorkerItemsText(p.items)
    + (poWorkerTriggerCheckedText(p.trigger) ? ' · ' + poWorkerTriggerCheckedText(p.trigger) : '') + ' · today: ' + poWorkerTodayText(p, 3) + '</div>';
  const holds = poWorkerHoldsHtml(p, open ? 0 : poWorkerHoldLimit);
  const toggle = '<div class="meta" style="margin-top:4px">' + (open ? '▾ Hide history' : '▸ Show history') + (p.decisions !== undefined ? ' (' + poWorkerInt(p.decisions) + ' decisions)' : '') + '</div>';
  const detail = open ? '<div class="worker-recent-tasks"><div class="meta" style="margin-top:8px"><strong>Today</strong> ' + poWorkerTodayText(p) + '</div>'
    + poWorkerRecentHtml(name, p.recent) + '</div>' : '';
  const batch = typeof poOwnerBatchHtml === 'function' ? poOwnerBatchHtml(p.ownerBatch) : '';
  const mergerBatch = name === 'merger' && p.batch ? poWorkerBatchSection(p.batch) : '';
  const report = poWorkerReportHtml(p.report) + poWorkerInvestigationHtml(p.investigation) + poWorkerRegisterHtml(p.register) + batch + mergerBatch;
  return '<div id="po-worker-panel-' + poWorkerEsc(name) + '" class="worker-card clickable' + (off ? ' worker-off' : '') + '" data-po-worker-expand="' + poWorkerEsc(name) + '" aria-expanded="' + open + '">'
    + head + report + meta + holds + toggle + detail
    // The atomizer has its own page; stopPropagation keeps the click from also opening the card.
    + (name === 'atomizer' ? '<div class="meta"><a href="/atomizer" onclick="event.stopPropagation()">All attempts per stage →</a></div>' : '') + '</div>';
}

// The shepherd card (step 2 of 3 of the shepherd-card chain): one stacked column at 375 px, shown even when the worker is not configured (buildPipelineOpsWorkerHtml returns '' for that).
// Mode, last tick, last outcome (payload.recent[0], the newest row) and the Turn on/off button, each on its own line. No timer: it redraws only with the Workers-tab refresh.
function shepherdCardHtml(p) {
  const name = 'shepherd';
  const line = (html) => '<div class="meta" style="margin-top:4px;overflow-wrap:anywhere">' + html + '</div>';
  const head = '<div class="row"><span class="id">' + poWorkerEsc(poWorkerLabel(name)) + '</span></div>';
  if (!p || p.configured !== true) {
    return '<div id="po-worker-panel-' + name + '" class="worker-card">' + head
      + line('<span class="badge idle">not configured</span> No ledger, trigger state or switch marker has been written for this worker yet, so there is nothing to show.')
      + '</div>';
  }
  const off = !!(p.switch && p.switch.disabled === true);
  const age = poWorkerAge(p.lastTickAgeS);
  const last = Array.isArray(p.recent) && p.recent.length ? p.recent[0] : null;
  const outcome = last
    ? 'last outcome: ' + poWorkerEsc(last.outcome || 'no outcome') + ' · action ' + poWorkerEsc(last.action || 'none') + ' · result ' + poWorkerEsc(last.result || 'none')
    : 'no outcome yet';
  return '<div id="po-worker-panel-' + name + '" class="worker-card' + (off ? ' worker-off' : '') + '">' + head
    + line('mode: ' + poWorkerModeBadge(name, p.mode) + (off ? ' ' + poWorkerSwitchBadge(p.switch) : ''))
    + line(age ? 'last tick ' + poWorkerEsc(age) + ' ago' : 'no tick recorded yet')
    + line(outcome)
    + line(poWorkerSwitchButton(name, p.switch))
    + '</div>';
}

// The overseer card: what happened to the parked tasks (routes/overseer_card.py). One count per line, so it reads in one column at 375 px. No switch here.
function overseerCardHtml(p) {
  if (!p || p.configured !== true || !p.parked) return '';
  const line = (label, n) => '<div class="meta" style="margin-top:4px;overflow-wrap:anywhere">' + label + ': ' + poWorkerEsc(n == null ? 'cannot be read' : n) + '</div>';
  return '<div id="po-worker-panel-overseer" class="worker-card"><div class="row"><span class="id">🧭 overseer: parked tasks</span></div>'
    + line('archived', p.parked.archived) + line('moved', p.parked.moved) + line('retried', p.parked.retried) + line('waiting on you', p.parked.waiting)
    + '</div>';
}

// What renderWorkers() appends: one card per configured worker, in poWorkerOrder; nothing at all unless a worker has left a trace (ledger, trigger state or a switched-off marker).
function renderPipelineOpsWorkersSection(payload) {
  const workers = payload && typeof payload.workers === 'object' && payload.workers ? payload.workers : {};
  const names = poWorkerOrder.filter((n) => workers[n]).concat(Object.keys(workers).filter((n) => poWorkerOrder.indexOf(n) < 0));
  return names.map((n) => (n === 'shepherd' ? shepherdCardHtml(workers[n]) : n === 'overseer' ? overseerCardHtml(workers[n]) : buildPipelineOpsWorkerHtml(n, workers[n]))).join('');
}

// POST the switch, then redraw the Workers tab. Returns true on success.
async function setPipelineOpsWorkerEnabled(name, enabled) {
  const verb = enabled ? 'on' : 'off';
  let res;
  try {
    res = await fetch('/api/pipeline-ops-workers/' + encodeURIComponent(name) + '/enabled', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled }) });
  } catch (e) {
    showToast('Could not switch the ' + name + ' worker ' + verb + ': ' + e.message);
    return false;
  }
  if (!res.ok) {
    let why = 'HTTP ' + res.status;
    try { const body = await res.json(); why = body.error || why; } catch (e) { /* keep the HTTP status */ }
    showToast('Could not switch the ' + name + ' worker ' + verb + ': ' + why);
    return false;
  }
  await renderWorkers();
  return true;
}

function wirePipelineOpsWorkerSwitch(root) {
  root.querySelectorAll('.po-worker-switch-btn').forEach((btn) => {
    btn.onclick = async (e) => {
      e.stopPropagation();
      btn.disabled = true;
      const ok = await setPipelineOpsWorkerEnabled(btn.dataset.poWorker, btn.dataset.nextEnabled === 'true');
      if (!ok) btn.disabled = false;
    };
  });
}

// Click anywhere on a card (but its Turn on/off button, which stops propagation) opens or closes that card's history.
function wirePipelineOpsWorkerExpand(root, redraw) {
  if (typeof wirePoOwnerBatch === 'function') wirePoOwnerBatch(root);
  root.querySelectorAll('[data-po-worker-expand]').forEach((card) => {
    card.onclick = () => { const n = card.dataset.poWorkerExpand; poWorkerExpanded[n] = !poWorkerExpanded[n]; if (typeof redraw === 'function') redraw(); };
  });
}
