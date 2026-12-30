'use strict';

// The two roles a finished feature's post-op is sent to. A code constant on purpose: no config file is read.
const ROLES = Object.freeze(['dev-manager', 'ceo']);

module.exports = { ROLES };
