// The detail card of a parked decompose plan lists why review rejected it (task.priorRejectionFeedback). Loaded by index.html BEFORE task-detail-modal.js, which calls
// NcPriorReasons.block(task, esc) right after the open questions. Pure, so the node tests load it with require. esc escapes text for HTML.
var NcPriorReasons = (function () {
  // The reasons as a list of non-empty, trimmed, de-duplicated strings; anything that is not an array of strings gives [].
  function list(task) {
    var src = task && Array.isArray(task.priorRejectionFeedback) ? task.priorRejectionFeedback : [];
    var out = [];
    src.forEach(function (r) { var t = typeof r === 'string' ? r.trim() : ''; if (t && out.indexOf(t) === -1) out.push(t); });
    return out;
  }

  // One ordered list in a single column that wraps inside the card (no horizontal scroll at 375 px); '' unless the record's reason is decompose-plan-rejected.
  function block(task, esc) {
    var nc = task && task.needsClarification;
    var reasons = nc && nc.reason === 'decompose-plan-rejected' ? list(task) : [];
    if (!reasons.length) return '';
    return '<div class="nc-prior-reasons" style="margin-top:10px;max-width:100%"><div class="field-label">Why review rejected the plan</div>'
      + '<ol style="margin:6px 0 0;padding-left:20px;overflow-wrap:anywhere;word-break:break-word">'
      + reasons.map(function (r) { return '<li style="margin-bottom:4px">' + esc(r) + '</li>'; }).join('') + '</ol></div>';
  }

  return { list: list, block: block };
})();
if (typeof module !== 'undefined' && module.exports) module.exports = NcPriorReasons;
