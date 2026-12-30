// The Critical control in the task modal (feature critical-state, FF-3). A plain global <script> holding only declarations (no DOM, no fetch), loaded by
// index.html just before task-detail-modal.js. The slot comes from GET /api/critical: null, or { type: 'task' | 'feature', id, setAt, setBy }.
// Owner, 2026-12-01: only ONE task or feature can be critical at a time; it is a higher priority than premium; it cannot be queued in sequence.

// What the button for THIS task should say and do, given the slot.
//   mode 'this'    this task holds the slot                         -> the button clears it
//   mode 'feature' the slot holds this task's feature               -> the button clears the feature's critical state (it says so)
//   mode 'other'   another task or feature holds the slot           -> the button still tries to set; the server refuses and the reason is shown
//   mode 'none'    nothing is critical                              -> the button sets this task
function criticalControlState(task, critical) {
  const id = task && task.id ? String(task.id) : '';
  const slug = task && typeof task.featureSlug === 'string' ? task.featureSlug.trim() : '';
  if (critical && critical.type === 'task' && critical.id === id) {
    return { mode: 'this', action: 'clear', on: true, label: '⚑ Critical (on)', title: 'This task is the one critical task: every lane that is on takes it before premium and before feature rank. Click to clear.' };
  }
  if (critical && critical.type === 'feature' && slug && critical.id === slug) {
    return { mode: 'feature', action: 'clear', on: true, label: '⚑ Critical through its feature', title: `The feature ${critical.id} is critical, so every task of it is. Click to clear the feature's critical state (for all its tasks).` };
  }
  if (critical) {
    return { mode: 'other', action: 'set', on: false, label: '⚐ Set Critical', title: `Only one task or feature can be critical at a time. Now critical: ${critical.type} ${critical.id}. Clear that one first.` };
  }
  return { mode: 'none', action: 'set', on: false, label: '⚐ Set Critical', title: 'Make this the ONE critical task: claimed before premium and before feature rank by every lane that is on. Only one task or feature can be critical at a time.' };
}

// The line next to the button: who holds the slot. Plain text; the caller escapes it. '' when nothing is critical or this task holds it.
function criticalNoteText(task, critical) {
  if (!critical) return '';
  const state = criticalControlState(task, critical);
  if (state.mode === 'this') return critical.setBy ? `set by ${critical.setBy}` : '';
  if (state.mode === 'feature') return `feature ${critical.id} is critical`;
  return `critical now: ${critical.type} ${critical.id}`;
}

// The success line after Set Critical: names the number the item got in the list, e.g. 'Critical, number 4 of 5'. items = GET /api/critical items (each with
// position). Falls back to the plain line when the item is not in the list (it was not found, so nothing claims a number).
function criticalSetMessage(items, id) {
  const hit = (Array.isArray(items) ? items : []).find((item) => item && item.id === id);
  return hit && hit.position ? `Critical, number ${hit.position} of 5` : 'Critical set: every lane that is on takes this task first';
}

if (typeof module !== 'undefined' && module.exports) module.exports = { criticalControlState, criticalNoteText, criticalSetMessage };
