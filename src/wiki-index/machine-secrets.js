'use strict';

// Name-only gate: decides whether a file's contents may be described.
// Pure synchronous string matching. No filesystem access, no timers.

const SECRET_FOLDER_SEGMENTS = [
  '.ssh',
  '.gnupg',
  '.aws',
  '.mozilla',
  'user data',
  'profiles',
  'chrome',
  'chromium',
  'firefox',
];

const SECRET_NAME_PARTS = [
  'password',
  'passwd',
  'key',
  'token',
  'credential',
  'env',
  'cookie',
  'login',
  'logins',
  'login data',
  'key4.db',
  'local state',
];

const NOTE_EXTENSIONS = ['.md', '.txt'];

function mayDescribeContents(filePath) {
  try {
    const segments = String(filePath)
      .split(/[\\/]+/)
      .filter((s) => s.length > 0)
      .map((s) => s.toLowerCase());

    const basename = segments.length > 0 ? segments[segments.length - 1] : '';
    const folders = segments.slice(0, -1);

    for (const seg of folders) {
      if (SECRET_FOLDER_SEGMENTS.includes(seg)) {
        return { mayDescribe: false, reason: 'secret-folder' };
      }
    }

    for (const part of SECRET_NAME_PARTS) {
      if (basename.includes(part)) {
        return { mayDescribe: false, reason: 'secret-name' };
      }
    }

    if (NOTE_EXTENSIONS.some((ext) => basename.endsWith(ext))) {
      return { mayDescribe: true, reason: 'note' };
    }

    return { mayDescribe: false, reason: 'not-a-note' };
  } catch (_err) {
    return { mayDescribe: false, reason: 'error' };
  }
}

module.exports = { mayDescribeContents };
