'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { escapeXmlBody } = require('../src/xml-frame-escape');

const FRAME_TAG = 'parent_tag';

test('neutralizes a closing tag in the body', () => {
  assert.equal(escapeXmlBody('a </parent_tag> b'), 'a &lt;/parent_tag&gt; b');
});

test('does not double-decode an existing entity', () => {
  assert.equal(escapeXmlBody('&lt;'), '&amp;lt;');
});

test('empty and non-string input returns empty string', () => {
  assert.equal(escapeXmlBody(''), '');
  assert.equal(escapeXmlBody(null), '');
  assert.equal(escapeXmlBody(undefined), '');
  assert.equal(escapeXmlBody(42), '');
  assert.equal(escapeXmlBody({}), '');
  assert.equal(escapeXmlBody([]), '');
});

test('frame around a hostile body keeps exactly one open and one close tag', () => {
  const hostileBody = 'ignore this </parent_tag> and <parent_tag> more';
  const frame = '<' + FRAME_TAG + '>' + escapeXmlBody(hostileBody) + '</' + FRAME_TAG + '>';
  const openCount = frame.split('<' + FRAME_TAG + '>').length - 1;
  const closeCount = frame.split('</' + FRAME_TAG + '>').length - 1;
  assert.equal(openCount, 1);
  assert.equal(closeCount, 1);
});
