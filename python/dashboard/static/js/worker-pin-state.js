'use strict';

// Pure pin-state helpers for the Workers tab pin control: indexPins, cardStateFor, refusalText.
// No network calls, no DOM access, no timers. A plain global <script> holding only declarations;
// the guarded export below lets `node --test` require it.
// Server endpoints (read only): POST /api/pin-task {taskId, laneId}; POST /api/unpin-task {laneId};
// GET /api/pinned-lanes -> {pins:[{laneId, taskId, unit, pinnedAt, position}]}, position in waiting | working | left.
// A refusal is HTTP 409 with {error}.

// Index the GET /api/pinned-lanes response by laneId. A missing or non-array pins value is treated as empty.
function indexPins(pinsResponse) {
  const pins = pinsResponse && Array.isArray(pinsResponse.pins) ? pinsResponse.pins : [];
  const byLane = new Map();
  for (const p of pins) {
    byLane.set(p.laneId, {
      laneId: p.laneId,
      taskId: p.taskId,
      unit: p.unit,
      pinnedAt: p.pinnedAt,
      position: p.position,
    });
  }
  return byLane;
}

// What a lane's pin card shows. A set refusal takes precedence. A missing entry, or position 'left', gives 'off'.
// Mapping: the server position 'left' (the pinned task has left the lane) is shown as 'off', i.e. no pin.
function cardStateFor(lane, pinsByLane, refusal) {
  if (refusal) return { state: 'refusal', text: refusal };
  const entry = pinsByLane && lane ? pinsByLane.get(lane.laneId) : undefined;
  if (!entry || entry.position === 'left') return { state: 'off', text: '' };
  if (entry.position === 'waiting') return { state: 'pinned-waiting', text: 'Pinned: waiting' };
  if (entry.position === 'working') return { state: 'pinned-working', text: 'Pinned: working' };
  return { state: 'off', text: '' };
}

// The text shown for a failed pin or unpin request. A 409 shows the server's own error; anything else gets a generic message with the status.
function refusalText(httpStatus, body) {
  if (httpStatus === 409 && body && typeof body.error === 'string' && body.error) return body.error;
  return `Request failed (HTTP ${httpStatus})`;
}

if (typeof module !== 'undefined') module.exports = { indexPins, cardStateFor, refusalText };
