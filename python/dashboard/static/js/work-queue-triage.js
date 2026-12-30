'use strict';

// The Triage view's bulk actions on the Work queue page (Feature Forge entry one-work-queue, FF-6, decision Q15): pick a group (tasks of one age and cause),
// pick an action, read exactly which tasks it would touch, and only then confirm. Nothing is closed or changed before the confirm. Each task is acted on by
// itself through the dashboard's own routes; one that fails is reported with the server's reason and the others are not affected. A plain global <script> with a
// dual-mode export for node tests; work-queue-page.js mounts it. No timers.

(function () {
  // What each action can be done to; a task in any other queue folder is listed with the reason it is left alone.
  var ACTIONS = {
    requeue: { label: 'Requeue', states: ['blocked', 'needs-clarification'] },
    close: { label: 'Close as superseded', states: ['pending', 'adhoc', 'blocked', 'needs-clarification', 'awaiting-confirm'] },
    fold: { label: 'Fold into feature', states: ['pending', 'adhoc', 'blocked', 'needs-clarification', 'awaiting-confirm'] }
  };
  var CLOSE_REASON = 'Closed as superseded from the Work queue triage.';
  // Feature Forge's own limits on an item (its server/core/checklist.py); a longer title or text is cut, and the record keeps the whole text.
  var TITLE_CAP = 120;
  var BODY_CAP = 6000;

  function whyNot(action, task) {
    if (task.state === 'coordinating') return 'a hub: retire it from the Hub Tasks table';
    if (ACTIONS[action].states.indexOf(task.state) < 0) return 'it is ' + task.state;
    if (action === 'requeue' && task.state === 'needs-clarification' && task.adhocShaped) return 'its question needs an answer in the task panel';
    return '';
  }

  // tasks: the server's list for one group. -> {eligible, skipped: [{task, why}]}. Reads nothing and changes nothing.
  function planBulk(action, tasks) {
    var plan = { eligible: [], skipped: [] };
    tasks.forEach(function (task) {
      var why = whyNot(action, task);
      if (why) plan.skipped.push({ task: task, why: why });
      else plan.eligible.push(task);
    });
    return plan;
  }

  function foldItem(task, record) {
    var context = (record && record.promptContext) || {};
    var head = 'Folded from task ' + task.id + ' (' + (task.project || 'no project') + ') in the Work queue triage.\n\n';
    var text = String(context.rawText || record.title || task.title).replace(/<!--/g, '< !--').replace(/-->/g, '-- >');
    var cut = '\n[cut here: the archived record has the whole text]';
    if (head.length + text.length > BODY_CAP) text = text.slice(0, BODY_CAP - head.length - cut.length) + cut;
    var title = String(record.title || task.title).replace(/<!--|-->/g, ' ').replace(/\s+/g, ' ').trim();
    return { title: title.slice(0, TITLE_CAP), body: head + text };
  }

  // Acts on the confirmed tasks one at a time. deps: { fetch, slug (fold only) }. -> [{id, ok, message}], one per task, never a throw.
  async function runBulk(action, tasks, deps) {
    async function call(url, body) {
      var res = await deps.fetch(url, body === undefined ? undefined : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      var said = null;
      try { said = await res.json(); } catch (e) { said = null; }
      if (!res.ok || !said) throw new Error((said && (said.error || said.description)) || ('the server answered ' + res.status));
      return said;
    }
    var results = [];
    for (var i = 0; i < tasks.length; i++) {
      var task = tasks[i];
      var base = '/api/task/' + task.state + '/' + encodeURIComponent(task.id);
      var at = task.project ? '?project=' + encodeURIComponent(task.project) : '';
      var added = '';
      try {
        var why = whyNot(action, task);
        if (why) throw new Error(why);
        // The task must still be where the owner saw it: the archive route would follow it anywhere.
        var record;
        try { record = await call(base + at); } catch (e) { throw new Error('not where the list showed it (' + e.message + '); left alone'); }
        if (action === 'requeue') {
          await call(base + '/requeue' + at, {});
          results.push({ id: task.id, ok: true, message: 'requeued' });
        } else if (action === 'close') {
          await call(base + '/archive' + at, { reason: CLOSE_REASON });
          results.push({ id: task.id, ok: true, message: 'closed' });
        } else {
          var item = foldItem(task, record);
          var made = await call('/api/work-queue/feature-item', { slug: deps.slug, title: item.title, body: item.body });
          added = 'added to the entry as ' + made.id;
          await call(base + '/archive' + at, { reason: 'Folded into feature entry ' + deps.slug + ' as item ' + made.id + ' (Work queue triage).' });
          results.push({ id: task.id, ok: true, message: added });
        }
      } catch (e) {
        results.push({ id: task.id, ok: false, message: (added ? added + ', but not archived: ' : '') + e.message });
      }
    }
    return results;
  }

  // The group picker, the three actions and the preview. deps: { document, fetch, group (the chosen key or ''), project, choose(key), done(), log }.
  // update({groups, total}) fills the picker from the list's own answer.
  function triagePanel(deps) {
    var doc = deps.document;
    function make(tag, text, parent, className) {
      var el = doc.createElement(tag);
      if (text) el.textContent = text;
      if (className) el.className = className;
      if (parent) parent.appendChild(el);
      return el;
    }
    function button(parent, text, onClick) {
      var b = make('button', text, parent, 'secondary');
      b.type = 'button';
      b.onclick = onClick;
      return b;
    }
    var box = make('div', '', null, 'wq-triage');
    var picker = make('select', '', box, 'wq-search');
    picker.setAttribute('aria-label', 'Triage group: month created and cause');
    picker.onchange = function () { return deps.choose(picker.value); };
    var bar = make('div', '', box, 'wq-bar');
    var panel = make('div', '', box);
    var actions = Object.keys(ACTIONS).map(function (key) {
      return button(bar, ACTIONS[key].label + '…', function () { return preview(key); });
    });
    actions.forEach(function (b) { b.disabled = !deps.group; });
    var hint = make('div', deps.group ? '' : 'Pick a group to act on its tasks.', box, 'meta');

    function say(text) {
      panel.textContent = '';
      make('div', text, panel).setAttribute('role', 'alert');
    }

    async function read(url) {
      var res = await deps.fetch(url);
      var body = await res.json();
      if (!res.ok || !body.ok) throw new Error(body.error || body.description || String(res.status));
      return body;
    }

    // Lists what the action would touch. Only its confirm button changes anything.
    async function preview(action) {
      say('Reading the list…');
      var tasks;
      var slugs = null;
      try {
        tasks = (await read('/api/work-queue/triage?group=' + encodeURIComponent(deps.group) + (deps.project === 'active' ? '&project=active' : ''))).tasks;
        if (action === 'fold') slugs = (await read('/api/work-queue/feature-order')).order;
      } catch (e) {
        deps.log('work queue triage: ' + e.message);
        say('Nothing was changed. The list could not be read: ' + e.message);
        return;
      }
      var plan = planBulk(action, tasks);
      panel.textContent = '';
      make('div', ACTIONS[action].label + ': ' + plan.eligible.length + ' of ' + tasks.length + ' tasks. Untick any to leave it out.', panel);
      var list = make('div', '', panel, 'wq-preview');
      var picks = plan.eligible.map(function (task) {
        var label = make('label', '', list);
        var tick = make('input', '', label);
        tick.type = 'checkbox';
        tick.checked = true;
        tick.onchange = count;
        var frees = action !== 'requeue' && task.dependents ? ' · closing it releases ' + task.dependents + ' waiting task(s)' : '';
        make('span', ' ' + task.title + ' [' + task.state + '] ' + task.id + frees, label);
        return { task: task, tick: tick };
      });
      plan.skipped.forEach(function (s) { make('div', 'Left alone: ' + s.task.title + ' ' + s.task.id + ' (' + s.why + ')', list, 'meta'); });
      var target = null;
      if (action === 'fold') {
        target = make('select', '', panel, 'wq-search');
        target.setAttribute('aria-label', 'Feature entry to fold into');
        [''].concat(slugs).forEach(function (slug) {
          var option = make('option', slug || 'Choose a feature entry', target);
          option.value = slug;
        });
        target.value = '';
        target.onchange = count;
      }
      var confirm = button(panel, '', async function () {
        var chosen = picks.filter(function (p) { return p.tick.checked; }).map(function (p) { return p.task; });
        if (!chosen.length || (target && !target.value)) return;
        confirm.disabled = true;
        confirm.textContent = 'Working…';
        var results = await runBulk(action, chosen, { fetch: deps.fetch, slug: target ? target.value : '' });
        var failed = results.filter(function (r) { return !r.ok; });
        panel.textContent = '';
        make('div', (results.length - failed.length) + ' done, ' + failed.length + ' failed.', panel).setAttribute('role', 'alert');
        failed.forEach(function (r) { make('div', r.id + ': ' + r.message, panel); });
        failed.forEach(function (r) { deps.log('work queue triage: ' + r.id + ': ' + r.message); });
        return deps.done();
      });
      button(panel, 'Cancel', function () { panel.textContent = ''; });
      function count() {
        var n = picks.filter(function (p) { return p.tick.checked; }).length;
        confirm.textContent = ACTIONS[action].label + ' ' + n + ' tasks';
        confirm.disabled = !n || !!(target && !target.value);
      }
      count();
    }

    function update(triage) {
      if (!triage) return;
      picker.textContent = '';
      var all = [{ key: '', text: 'All groups (' + triage.total + ')' }].concat(triage.groups.map(function (g) {
        return { key: g.key, text: g.month + ' · ' + g.cause + ' (' + g.count + ')' };
      }));
      // A chosen group that has been emptied keeps its place in the picker.
      if (deps.group && !all.some(function (o) { return o.key === deps.group; })) all.push({ key: deps.group, text: deps.group.replace('|', ' · ') + ' (0)' });
      all.forEach(function (o) {
        var option = make('option', o.text, picker);
        option.value = o.key;
      });
      picker.value = deps.group;
      hint.textContent = deps.group ? '' : 'Pick a group to act on its tasks.';
    }
    return { box: box, update: update };
  }

  var api = { planBulk: planBulk, runBulk: runBulk, foldItem: foldItem, triagePanel: triagePanel };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else globalThis.WorkQueueTriage = api;
})();
