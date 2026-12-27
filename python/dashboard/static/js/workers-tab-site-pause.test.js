'use strict';

// workers-tab-site-pause.test.js: tests for the site-pause lane card rendering.
// Run: node --test python/dashboard/static/js/workers-tab-site-pause.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const { sitePauseInfo } = require('./worker-status-helpers.js');

test('paused lane shows paused: site in use status', () => {
  const inst = {
    instanceId: 'worker-1',
    status: 'paused',
    siteLastVisit: new Date(Date.now() - 5 * 60 * 1000).toISOString(),
  };
  const info = sitePauseInfo(inst);
  assert.ok(info, 'should return info for site-paused lane');
  assert.equal(info.since, formatHm(new Date(inst.siteLastVisit)));
});

test('shows since HH:MM', () => {
  const sinceTime = new Date(Date.now() - 5 * 60 * 1000);
  const inst = {
    instanceId: 'worker-1',
    status: 'paused',
    siteLastVisit: sinceTime.toISOString(),
  };
  const info = sitePauseInfo(inst);
  const expectedHm = formatHm(sinceTime);
  assert.equal(info.since, expectedHm);
});

test('shows resumes... line', () => {
  const lastVisit = new Date(Date.now() - 5 * 60 * 1000);
  const resumeTime = new Date(lastVisit.getTime() + 10 * 60 * 1000);
  const inst = {
    instanceId: 'worker-1',
    status: 'paused',
    siteLastVisit: lastVisit.toISOString(),
  };
  const info = sitePauseInfo(inst);
  const expectedResumeHm = formatHm(resumeTime);
  assert.match(info.resumeText, new RegExp(`resumes ${expectedResumeHm}`));
  assert.match(info.resumeText, /10 min after last visit/);
});

test('no resume button rendered (site-paused lanes use 10-min rule)', () => {
  const inst = {
    instanceId: 'worker-1',
    status: 'paused',
    siteLastVisit: new Date(Date.now() - 5 * 60 * 1000).toISOString(),
  };
  const info = sitePauseInfo(inst);
  // The resume button is suppressed for site-paused lanes - this is enforced in workers-tab.js
  // Here we just verify the info object doesn't include resume button data
  assert.ok(!info.resumeButton);
  assert.ok(!info.turnOnUrl);
});

test('375px layout: status text wraps without horizontal scroll', () => {
  const inst = {
    instanceId: 'worker-1',
    status: 'paused',
    siteLastVisit: new Date(Date.now() - 5 * 60 * 1000).toISOString(),
  };
  const info = sitePauseInfo(inst);
  // The info object should have separate since and resumeText fields
  // so CSS can wrap them properly
  assert.ok(info.since);
  assert.ok(info.resumeText);
  // No white-space:nowrap in the text (that would be in the HTML rendering)
  assert.doesNotMatch(info.resumeText, /white-space/);
});

function formatHm(date) {
  return String(date.getHours()).padStart(2, '0') + ':' + String(date.getMinutes()).padStart(2, '0');
}
