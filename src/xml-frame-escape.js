'use strict';

// Escapes untrusted body text so it cannot close or open XML-style frame tags.
// The & step must run first so entities added by the < and > steps are not re-escaped.
function escapeXmlBody(text) {
  if (typeof text !== 'string') return '';
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

module.exports = { escapeXmlBody };
