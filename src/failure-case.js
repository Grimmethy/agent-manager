'use strict';

// Failure cases: a failure with no next step is recorded against a developer.
// One writer (openFailureCase), one reader (listFailureCases), pure renderers.
// No timers here: openFailureCase runs synchronously inside the failing event's own call path,
// and every renderer is a pure function of its inputs.

const { logPipelineEvent, readPipelineHistory } = require('./pipeline-history.js');

const CASE_TYPE = 'failure-case';
const UNWRITTEN_TYPE = 'failure-case-unwritten';

// Holder is entry.developer, else fallbackDeveloper, else null. With no holder nothing is recorded as a case;
// an unwritten marker is logged instead and null is returned.
function openFailureCase(pipelineDir, { taskId, reasonClass, stage, entry, fallbackDeveloper } = {}) {
  const holder = (entry && entry.developer) || fallbackDeveloper || null;
  if (!holder) {
    logPipelineEvent(pipelineDir, UNWRITTEN_TYPE, { taskId, reasonClass, stage });
    return null;
  }
  const record = { taskId, stage, reasonClass, holder, openedAt: new Date().toISOString() };
  logPipelineEvent(pipelineDir, CASE_TYPE, record);
  return record;
}

// Malformed lines are skipped by readPipelineHistory, so one corrupt line does not hide the rest.
function listFailureCases(pipelineDir) {
  return readPipelineHistory(pipelineDir, { type: CASE_TYPE }).map(({ taskId, stage, reasonClass, holder, openedAt }) => ({
    taskId,
    stage,
    reasonClass,
    holder,
    openedAt,
  }));
}

function formatSince(openedAt, now = Date.now()) {
  const start = new Date(openedAt).getTime();
  if (Number.isNaN(start)) return '?';
  const minutes = Math.max(0, Math.floor((now - start) / 60000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

function esc(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderFailureCaseRow(record, now = Date.now()) {
  return `<div class="failure-case-row" style="white-space:nowrap">${esc(record.taskId)} - ${esc(record.reasonClass)} - ${esc(record.holder)} - ${esc(formatSince(record.openedAt, now))}</div>`;
}

function renderFailureCaseView(records, now = Date.now()) {
  const list = Array.isArray(records) ? records : [];
  const body = list.length === 0
    ? '<div class="failure-case-empty">No open failure cases</div>'
    : list.map((r) => renderFailureCaseRow(r, now)).join('');
  return `<div class="failure-case-view" style="max-width:375px">${body}</div>`;
}

module.exports = {
  openFailureCase,
  listFailureCases,
  formatSince,
  renderFailureCaseRow,
  renderFailureCaseView,
};
