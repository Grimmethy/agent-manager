// Workers tab: each lane's assign-task list is fetched when that lane's picker is opened, not on every render or poll
// (task adhoc-the-workers-tab-fetches-the-assignable-task-list-...-1796124166626). Before, renderWorkers fetched
// /api/instances/<lane>/assignable-tasks for every lane on first render and on every 5 s poll; the burst took ~15.8 s and every
// picker said "couldn't load tasks, will retry". Now renderWorkers only reads workerAssignableCache; opening a picker
// (pointerdown, touchstart or focus on its type select) fetches that one lane's list, and opening it again fetches it again.
// A plain global <script> holding only declarations, loaded by index.html before workers-tab.js.

// lane id -> { items: [...], failed: bool, loading: bool, loaded: bool }
const workerAssignableCache = {};

function workerAssignableState(id) {
  return workerAssignableCache[id] || { items: [], failed: false, loading: false, loaded: false };
}

// Fetch one lane's list. A second open while a fetch is in flight joins it instead of sending another request.
// onDone(id) runs after the cache is updated (success or failure).
const workerAssignableInFlight = {};
function loadWorkerAssignable(id, fetchFn, onDone) {
  if (workerAssignableInFlight[id]) return workerAssignableInFlight[id];
  const prev = workerAssignableState(id);
  workerAssignableCache[id] = { items: prev.items, failed: false, loading: true, loaded: prev.loaded };
  const p = (async () => {
    try {
      const r = await fetchFn(`/api/instances/${encodeURIComponent(id)}/assignable-tasks`);
      workerAssignableCache[id] = { items: (r && r.items) || [], failed: false, loading: false, loaded: true };
    } catch (e) {
      console.warn(`[core-ui] Failed to fetch assignable-tasks for instance ${id}`, e);
      workerAssignableCache[id] = { items: prev.items, failed: true, loading: false, loaded: prev.loaded };
    } finally {
      delete workerAssignableInFlight[id];
    }
    if (typeof onDone === 'function') onDone(id);
  })();
  workerAssignableInFlight[id] = p;
  return p;
}

// Wire every type select under root: opening it loads that lane's list. pointerdown and touchstart fire before a phone's native
// picker opens; focus covers keyboard. One open is one request (the in-flight join above absorbs the 2-3 events of one tap).
function wireWorkerAssignableOpen(root, fetchFn, onDone) {
  root.querySelectorAll('.worker-type-select[data-instance-id]').forEach((sel) => {
    const open = () => loadWorkerAssignable(sel.dataset.instanceId, fetchFn, onDone);
    sel.addEventListener('pointerdown', open);
    sel.addEventListener('touchstart', open, { passive: true });
    sel.addEventListener('focus', open);
  });
}

if (typeof module !== 'undefined') module.exports = { workerAssignableCache, workerAssignableState, loadWorkerAssignable, wireWorkerAssignableOpen };
