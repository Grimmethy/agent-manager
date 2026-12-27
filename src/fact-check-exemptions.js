'use strict';
// Two narrow exemptions for the deterministic grounded-values gate (src/fact-checker.js checkGroundedValues), which hard-blocks a draft that cites a URL or an
// ALLCAPS_UNDERSCORE name found nowhere in its grounding. Both shapes below are CODE, not cited facts, so no grounding can ever contain them; each one stopped real,
// correct work before any review vote:
//   2026-10-31  gpu-broker B1: an f-string health address with a {port} placeholder on the loopback host, and os.SEEK_END / os.X_OK / stat.S_IXUSR
//   2026-11-29  the Ollama proxy: a JavaScript template literal that builds the upstream address from a parsed URL (the gate reported the literal's opening as a URL)
// Pure functions, no I/O. Nothing here exempts a URL with a real external host or a bare ALLCAPS name: an invented service address and an invented data field are
// still flagged.

// The host part of a matched URL: what follows the scheme, up to the first '/', '?', '#' or the end, without a userinfo part or a port.
function hostOf(url) {
  const m = /^https?:\/\/([^/?#]*)/i.exec(String(url || ''));
  if (!m) return null;
  const authority = m[1].replace(/^[^@]*@/, '');
  if (authority.startsWith('[')) { const end = authority.indexOf(']'); return end === -1 ? authority : authority.slice(0, end + 1); }
  return authority.replace(/:[^:]*$/, '');
}

// A URL whose HOST is a format placeholder is a template the code fills in at run time: `${...}` (JavaScript, shell), `{name}` (Python f-string / str.format),
// `%s` / `%d` (printf style), `$NAME` (shell). The gate's URL pattern stops at a closing brace, so the placeholder usually arrives without it.
// A placeholder only in the PATH of a URL with a real host is not exempt: the host is still a cited fact.
const HOST_PLACEHOLDER_RE = /^(?:\$\{[^}]*\}?|\{[^}]*\}?|%[sd]|\$[A-Za-z_][A-Za-z0-9_]*)/;
function isTemplateHostUrl(url) {
  const m = /^https?:\/\/([^/?#]*)/i.exec(String(url || ''));
  return !!m && HOST_PLACEHOLDER_RE.test(m[1]);
}

// A URL on this machine's own loopback address names no outside service: 127.x.x.x, localhost, [::1], 0.0.0.0. Any other host, private ranges included, is still checked
// (a made-up 10.x or 100.x address has been a real invented value).
const LOOPBACK_HOST_RE = /^(?:localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[::1\])$/i;
function isLoopbackUrl(url) {
  const host = hostOf(url);
  return !!host && LOOPBACK_HOST_RE.test(host);
}

function isCodeAddressUrl(url) {
  return isTemplateHostUrl(url) || isLoopbackUrl(url);
}

// ALLCAPS_UNDERSCORE names the draft attributes to a standard-library module, on an ADDED line: `os.SEEK_END`, `stat.S_IXUSR`, `fcntl.LOCK_EX`, Node's
// `fs.constants.O_RDONLY`, or `from os import SEEK_END, X_OK`. The language defines these, so they are in no repo and no task text. A bare name with no module in front
// is not exempt, and neither is a name attributed to anything outside this list.
const STDLIB_MODULES = ['os', 'stat', 'signal', 'socket', 'errno', 'fcntl', 'select', 'resource', 'termios', 'mmap', 'ssl', 'sqlite3', 'zlib', 'tty', 'posix', 'fs', 'crypto', 'constants'];
const MODS = STDLIB_MODULES.join('|');
const ATTRIBUTED_RE = new RegExp(`(?<![\\w.$])(?:${MODS})\\.(?:constants\\.)?([A-Z][A-Z0-9]*_[A-Z0-9_]+)\\b`, 'g');
const FROM_IMPORT_RE = new RegExp(`^\\+\\s*from\\s+(?:${MODS})\\s+import\\s+(.+)$`);
const NAME_RE = /\b[A-Z][A-Z0-9]*_[A-Z0-9_]+\b/g;
function extractStdlibConstants(text) {
  const out = new Set();
  for (const line of String(text || '').split('\n')) {
    if (!line.startsWith('+') || line.startsWith('+++')) continue;
    for (const m of line.matchAll(ATTRIBUTED_RE)) out.add(m[1]);
    const imp = FROM_IMPORT_RE.exec(line);
    if (imp) for (const m of imp[1].matchAll(NAME_RE)) out.add(m[0]);
  }
  return out;
}

// ---- Step 1 of 2: pure helpers for the four exemptions. Nothing calls them yet (step 2 wires them into checkGroundedValues).

// Code lines of a diff's added lines (or of an array of code lines), without the leading '+'. Non-string input gives [].
function addedLinesOf(input) {
  if (Array.isArray(input)) return input.filter((l) => typeof l === 'string').map((l) => (l.startsWith('+') && !l.startsWith('+++') ? l.slice(1) : l));
  if (typeof input !== 'string') return [];
  return input.split('\n').filter((l) => l.startsWith('+') && !l.startsWith('+++')).map((l) => l.slice(1));
}

// Identifiers on unchanged (' ') or removed ('-') diff lines. File headers ('---' / '+++') are not code lines.
const IDENT_RE = /[A-Za-z_$][A-Za-z0-9_$]*/g;
function namesOnUnchangedOrRemovedLines(diff) {
  const out = new Set();
  if (typeof diff !== 'string') return out;
  for (const line of diff.split('\n')) {
    if (line.startsWith('---') || line.startsWith('+++')) continue;
    if (!line.startsWith(' ') && !line.startsWith('-')) continue;
    for (const m of line.slice(1).matchAll(IDENT_RE)) out.add(m[0]);
  }
  return out;
}

// Test files may build error codes on purpose, so they define none.
const TEST_FILE_RE = /\.(?:test|spec)\.[cm]?[jt]sx?$|(?:^|\/)__tests__\/|(?:^|\/)tests?\/|(?:^|\/)test_[^/]*\.py$|_test\.py$/;
// A code given as the code argument of a throw or raise, or as a `code` property, on an added line.
const THROW_CODE_RE = /\b(?:throw|raise)\b.*?\bcode\s*[=:,(]\s*['"]([A-Z][A-Z0-9]*_[A-Z0-9_]+)['"]/;
const CODE_PROP_RE = /\bcode\s*[:=]\s*['"]([A-Z][A-Z0-9]*_[A-Z0-9_]+)['"]/;
function errorCodeNames(addedLines, filePath) {
  const out = new Set();
  if (typeof filePath === 'string' && TEST_FILE_RE.test(filePath)) return out;
  for (const line of addedLinesOf(addedLines)) {
    const t = THROW_CODE_RE.exec(line);
    if (t) out.add(t[1]);
    const c = CODE_PROP_RE.exec(line);
    if (c) out.add(c[1]);
  }
  return out;
}

// Names declared by a destructuring declaration (const [a, b] = ..., let { a, b: c } = ...) or a Python tuple assignment (a, b = ...).
// A right side that is require(...) or import(...), and a Python from-import, declare no names here.
const DESTRUCT_DECL_RE = /^\s*(?:const|let|var)\s+[[{]([^\]}]*)[\]}]\s*=\s*(.*)$/;
const PY_TUPLE_RE = /^\s*([A-Za-z_]\w*(?:\s*,\s*[A-Za-z_]\w*)+)\s*=(?!=)/;
const PY_FROM_IMPORT_RE = /^\s*from\s+[\w.]+\s+import\b/;
const REQUIRE_OR_IMPORT_RE = /^\s*(?:await\s+)?(?:require|import)\s*\(/;
function tupleDeclaredNames(addedLine) {
  const out = new Set();
  if (typeof addedLine !== 'string') return out;
  const line = addedLine.startsWith('+') && !addedLine.startsWith('+++') ? addedLine.slice(1) : addedLine;
  if (PY_FROM_IMPORT_RE.test(line)) return out;
  const d = DESTRUCT_DECL_RE.exec(line);
  if (d) {
    if (REQUIRE_OR_IMPORT_RE.test(d[2])) return out;
    for (const part of d[1].split(',')) {
      const bare = part.trim().replace(/^\.\.\./, '');
      const target = bare.includes(':') ? bare.split(':')[1] : bare;
      const name = target.split('=')[0].trim();
      if (/^[A-Za-z_$][\w$]*$/.test(name)) out.add(name);
    }
    return out;
  }
  const p = PY_TUPLE_RE.exec(line);
  if (p) for (const part of p[1].split(',')) out.add(part.trim());
  return out;
}

// Node error codes, read from Node v20.20.2 (the codes table of internal/errors), plus MODULE_NOT_FOUND and ERR_MODULE_NOT_FOUND.
// A fixed list on purpose: it is the same on every machine, whatever Node version is running. Do not compare it with `node -v`.
const NODE_ERROR_CODES = Object.freeze(new Set(`
ERR_ACCESS_DENIED ERR_AMBIGUOUS_ARGUMENT ERR_ARG_NOT_ITERABLE ERR_ASSERTION ERR_ASYNC_CALLBACK ERR_ASYNC_TYPE ERR_BROTLI_INVALID_PARAM ERR_BUFFER_OUT_OF_BOUNDS ERR_BUFFER_TOO_LARGE ERR_CANNOT_WATCH_SIGINT ERR_CHILD_CLOSED_BEFORE_REPLY ERR_CHILD_PROCESS_IPC_REQUIRED ERR_CHILD_PROCESS_STDIO_MAXBUFFER ERR_CONSOLE_WRITABLE_STREAM ERR_CONTEXT_NOT_INITIALIZED ERR_CRYPTO_CUSTOM_ENGINE_NOT_SUPPORTED ERR_CRYPTO_ECDH_INVALID_FORMAT ERR_CRYPTO_ECDH_INVALID_PUBLIC_KEY ERR_CRYPTO_ENGINE_UNKNOWN ERR_CRYPTO_FIPS_FORCED ERR_CRYPTO_FIPS_UNAVAILABLE ERR_CRYPTO_HASH_FINALIZED ERR_CRYPTO_HASH_UPDATE_FAILED ERR_CRYPTO_INCOMPATIBLE_KEY ERR_CRYPTO_INCOMPATIBLE_KEY_OPTIONS ERR_CRYPTO_INVALID_DIGEST ERR_CRYPTO_INVALID_JWK ERR_CRYPTO_INVALID_KEY_OBJECT_TYPE ERR_CRYPTO_INVALID_STATE ERR_CRYPTO_PBKDF2_ERROR ERR_CRYPTO_SCRYPT_INVALID_PARAMETER ERR_CRYPTO_SCRYPT_NOT_SUPPORTED ERR_CRYPTO_SIGN_KEY_REQUIRED ERR_DEBUGGER_ERROR ERR_DEBUGGER_STARTUP_ERROR ERR_DIR_CLOSED ERR_DIR_CONCURRENT_OPERATION ERR_DNS_SET_SERVERS_FAILED ERR_DOMAIN_CALLBACK_NOT_AVAILABLE ERR_DOMAIN_CANNOT_SET_UNCAUGHT_EXCEPTION_CAPTURE ERR_DUPLICATE_STARTUP_SNAPSHOT_MAIN_FUNCTION ERR_ENCODING_INVALID_ENCODED_DATA ERR_ENCODING_NOT_SUPPORTED ERR_EVAL_ESM_CANNOT_PRINT ERR_EVENT_RECURSION ERR_FALSY_VALUE_REJECTION ERR_FEATURE_UNAVAILABLE_ON_PLATFORM ERR_FS_CP_DIR_TO_NON_DIR ERR_FS_CP_EEXIST ERR_FS_CP_EINVAL ERR_FS_CP_FIFO_PIPE ERR_FS_CP_NON_DIR_TO_DIR ERR_FS_CP_SOCKET ERR_FS_CP_SYMLINK_TO_SUBDIRECTORY ERR_FS_CP_UNKNOWN ERR_FS_EISDIR ERR_FS_FILE_TOO_LARGE ERR_FS_INVALID_SYMLINK_TYPE
ERR_HTTP2_ALTSVC_INVALID_ORIGIN ERR_HTTP2_ALTSVC_LENGTH ERR_HTTP2_CONNECT_AUTHORITY ERR_HTTP2_CONNECT_PATH ERR_HTTP2_CONNECT_SCHEME ERR_HTTP2_GOAWAY_SESSION ERR_HTTP2_HEADERS_AFTER_RESPOND ERR_HTTP2_HEADERS_SENT ERR_HTTP2_HEADER_SINGLE_VALUE ERR_HTTP2_INFO_STATUS_NOT_ALLOWED ERR_HTTP2_INVALID_CONNECTION_HEADERS ERR_HTTP2_INVALID_HEADER_VALUE ERR_HTTP2_INVALID_INFO_STATUS ERR_HTTP2_INVALID_ORIGIN ERR_HTTP2_INVALID_PACKED_SETTINGS_LENGTH ERR_HTTP2_INVALID_PSEUDOHEADER ERR_HTTP2_INVALID_SESSION ERR_HTTP2_INVALID_SETTING_VALUE ERR_HTTP2_INVALID_STREAM ERR_HTTP2_MAX_PENDING_SETTINGS_ACK ERR_HTTP2_NESTED_PUSH ERR_HTTP2_NO_MEM ERR_HTTP2_NO_SOCKET_MANIPULATION ERR_HTTP2_ORIGIN_LENGTH ERR_HTTP2_OUT_OF_STREAMS ERR_HTTP2_PAYLOAD_FORBIDDEN ERR_HTTP2_PING_CANCEL ERR_HTTP2_PING_LENGTH ERR_HTTP2_PSEUDOHEADER_NOT_ALLOWED ERR_HTTP2_PUSH_DISABLED ERR_HTTP2_SEND_FILE ERR_HTTP2_SEND_FILE_NOSEEK ERR_HTTP2_SESSION_ERROR ERR_HTTP2_SETTINGS_CANCEL ERR_HTTP2_SOCKET_BOUND ERR_HTTP2_SOCKET_UNBOUND ERR_HTTP2_STATUS_101 ERR_HTTP2_STATUS_INVALID ERR_HTTP2_STREAM_CANCEL ERR_HTTP2_STREAM_ERROR ERR_HTTP2_STREAM_SELF_DEPENDENCY ERR_HTTP2_TOO_MANY_CUSTOM_SETTINGS ERR_HTTP2_TOO_MANY_INVALID_FRAMES ERR_HTTP2_TRAILERS_ALREADY_SENT ERR_HTTP2_TRAILERS_NOT_READY ERR_HTTP2_UNSUPPORTED_PROTOCOL ERR_HTTP_BODY_NOT_ALLOWED ERR_HTTP_CONTENT_LENGTH_MISMATCH ERR_HTTP_HEADERS_SENT ERR_HTTP_INVALID_HEADER_VALUE ERR_HTTP_INVALID_STATUS_CODE ERR_HTTP_REQUEST_TIMEOUT ERR_HTTP_SOCKET_ASSIGNED ERR_HTTP_SOCKET_ENCODING ERR_HTTP_TRAILER_INVALID ERR_ILLEGAL_CONSTRUCTOR ERR_IMPORT_ASSERTION_TYPE_FAILED ERR_IMPORT_ASSERTION_TYPE_MISSING ERR_IMPORT_ASSERTION_TYPE_UNSUPPORTED ERR_IMPORT_ATTRIBUTE_UNSUPPORTED ERR_INCOMPATIBLE_OPTION_PAIR ERR_INPUT_TYPE_NOT_ALLOWED ERR_INSPECTOR_ALREADY_ACTIVATED ERR_INSPECTOR_ALREADY_CONNECTED ERR_INSPECTOR_CLOSED ERR_INSPECTOR_COMMAND ERR_INSPECTOR_NOT_ACTIVE ERR_INSPECTOR_NOT_AVAILABLE ERR_INSPECTOR_NOT_CONNECTED ERR_INSPECTOR_NOT_WORKER ERR_INTERNAL_ASSERTION ERR_INVALID_ADDRESS_FAMILY ERR_INVALID_ARG_TYPE ERR_INVALID_ARG_VALUE ERR_INVALID_ASYNC_ID ERR_INVALID_BUFFER_SIZE ERR_INVALID_CHAR ERR_INVALID_CURSOR_POS ERR_INVALID_FD ERR_INVALID_FD_TYPE ERR_INVALID_FILE_URL_HOST ERR_INVALID_FILE_URL_PATH ERR_INVALID_HANDLE_TYPE ERR_INVALID_HTTP_TOKEN ERR_INVALID_IP_ADDRESS ERR_INVALID_MIME_SYNTAX ERR_INVALID_MODULE_SPECIFIER ERR_INVALID_PACKAGE_CONFIG ERR_INVALID_PACKAGE_TARGET ERR_INVALID_PROTOCOL ERR_INVALID_REPL_EVAL_CONFIG ERR_INVALID_REPL_INPUT ERR_INVALID_RETURN_PROPERTY ERR_INVALID_RETURN_PROPERTY_VALUE ERR_INVALID_RETURN_VALUE ERR_INVALID_STATE ERR_INVALID_SYNC_FORK_INPUT ERR_INVALID_THIS ERR_INVALID_TUPLE ERR_INVALID_URI ERR_INVALID_URL ERR_INVALID_URL_SCHEME ERR_IPC_CHANNEL_CLOSED ERR_IPC_DISCONNECTED ERR_IPC_ONE_PIPE ERR_IPC_SYNC_FORK ERR_LOADER_CHAIN_INCOMPLETE ERR_MANIFEST_ASSERT_INTEGRITY ERR_MANIFEST_DEPENDENCY_MISSING ERR_MANIFEST_INTEGRITY_MISMATCH ERR_MANIFEST_INVALID_RESOURCE_FIELD ERR_MANIFEST_INVALID_SPECIFIER ERR_MANIFEST_TDZ ERR_MANIFEST_UNKNOWN_ONERROR ERR_METHOD_NOT_IMPLEMENTED ERR_MISSING_ARGS ERR_MISSING_OPTION ERR_MODULE_NOT_FOUND ERR_MULTIPLE_CALLBACK ERR_NAPI_CONS_FUNCTION ERR_NAPI_INVALID_DATAVIEW_ARGS ERR_NAPI_INVALID_TYPEDARRAY_ALIGNMENT ERR_NAPI_INVALID_TYPEDARRAY_LENGTH ERR_NETWORK_IMPORT_BAD_RESPONSE ERR_NETWORK_IMPORT_DISALLOWED ERR_NOT_BUILDING_SNAPSHOT ERR_NOT_IN_SINGLE_EXECUTABLE_APPLICATION ERR_NOT_SUPPORTED_IN_SNAPSHOT ERR_NO_CRYPTO ERR_NO_ICU ERR_OPERATION_FAILED ERR_OUT_OF_RANGE ERR_PACKAGE_IMPORT_NOT_DEFINED ERR_PACKAGE_PATH_NOT_EXPORTED ERR_PARSE_ARGS_INVALID_OPTION_VALUE ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL ERR_PARSE_ARGS_UNKNOWN_OPTION ERR_PERFORMANCE_INVALID_TIMESTAMP ERR_PERFORMANCE_MEASURE_INVALID_OPTIONS ERR_REQUIRE_ASYNC_MODULE ERR_REQUIRE_CYCLE_MODULE ERR_REQUIRE_ESM ERR_SCRIPT_EXECUTION_INTERRUPTED ERR_SERVER_ALREADY_LISTEN ERR_SERVER_NOT_RUNNING ERR_SINGLE_EXECUTABLE_APPLICATION_ASSET_NOT_FOUND ERR_SOCKET_ALREADY_BOUND ERR_SOCKET_BAD_BUFFER_SIZE ERR_SOCKET_BAD_PORT ERR_SOCKET_BAD_TYPE ERR_SOCKET_BUFFER_SIZE ERR_SOCKET_CLOSED ERR_SOCKET_CLOSED_BEFORE_CONNECTION ERR_SOCKET_CONNECTION_TIMEOUT ERR_SOCKET_DGRAM_IS_CONNECTED ERR_SOCKET_DGRAM_NOT_CONNECTED ERR_SOCKET_DGRAM_NOT_RUNNING ERR_SRI_PARSE ERR_STREAM_ALREADY_FINISHED ERR_STREAM_CANNOT_PIPE ERR_STREAM_DESTROYED ERR_STREAM_NULL_VALUES ERR_STREAM_PREMATURE_CLOSE ERR_STREAM_PUSH_AFTER_EOF ERR_STREAM_UNSHIFT_AFTER_END_EVENT ERR_STREAM_WRAP ERR_STREAM_WRITE_AFTER_END ERR_SYNTHETIC ERR_SYSTEM_ERROR ERR_TEST_FAILURE ERR_TLS_ALPN_CALLBACK_INVALID_RESULT ERR_TLS_ALPN_CALLBACK_WITH_PROTOCOLS ERR_TLS_CERT_ALTNAME_FORMAT ERR_TLS_CERT_ALTNAME_INVALID ERR_TLS_DH_PARAM_SIZE ERR_TLS_HANDSHAKE_TIMEOUT ERR_TLS_INVALID_CONTEXT ERR_TLS_INVALID_PROTOCOL_VERSION ERR_TLS_INVALID_STATE ERR_TLS_PROTOCOL_VERSION_CONFLICT ERR_TLS_RENEGOTIATION_DISABLED ERR_TLS_REQUIRED_SERVER_NAME ERR_TLS_SESSION_ATTACK ERR_TLS_SNI_FROM_SERVER ERR_TRACE_EVENTS_CATEGORY_REQUIRED ERR_TRACE_EVENTS_UNAVAILABLE ERR_TTY_INIT_FAILED ERR_UNAVAILABLE_DURING_EXIT ERR_UNCAUGHT_EXCEPTION_CAPTURE_ALREADY_SET ERR_UNESCAPED_CHARACTERS ERR_UNHANDLED_ERROR ERR_UNKNOWN_BUILTIN_MODULE ERR_UNKNOWN_CREDENTIAL ERR_UNKNOWN_ENCODING ERR_UNKNOWN_FILE_EXTENSION ERR_UNKNOWN_MODULE_FORMAT ERR_UNKNOWN_SIGNAL ERR_UNSUPPORTED_DIR_IMPORT ERR_UNSUPPORTED_ESM_URL_SCHEME ERR_UNSUPPORTED_RESOLVE_REQUEST ERR_USE_AFTER_CLOSE ERR_VALID_PERFORMANCE_ENTRY_TYPE ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING_FLAG ERR_VM_MODULE_ALREADY_LINKED ERR_VM_MODULE_CANNOT_CREATE_CACHED_DATA ERR_VM_MODULE_DIFFERENT_CONTEXT ERR_VM_MODULE_LINK_FAILURE ERR_VM_MODULE_NOT_MODULE ERR_VM_MODULE_STATUS ERR_WASI_ALREADY_STARTED ERR_WEBASSEMBLY_RESPONSE ERR_WORKER_INIT_FAILED ERR_WORKER_INVALID_EXEC_ARGV ERR_WORKER_MESSAGING_ERRORED ERR_WORKER_MESSAGING_FAILED ERR_WORKER_MESSAGING_SAME_THREAD ERR_WORKER_MESSAGING_TIMEOUT ERR_WORKER_NOT_RUNNING ERR_WORKER_OUT_OF_MEMORY ERR_WORKER_PATH ERR_WORKER_UNSERIALIZABLE_ERROR ERR_WORKER_UNSUPPORTED_OPERATION MODULE_NOT_FOUND
`.trim().split(/\s+/)));

// Names bound from fs.constants: the constants of a destructuring (const { O_RDONLY } = fs.constants) and the alias of the object itself (const c = fs.constants).
// Read from the added lines and from the file text, since the alias may be declared outside the diff.
const FS_CONSTANTS_DESTRUCT_RE = /\b(?:const|let|var)\s*\{([^}]*)\}\s*=\s*(?:require\(\s*['"](?:node:)?fs['"]\s*\)|\bfs)\.constants\b/;
const FS_CONSTANTS_ALIAS_RE = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:require\(\s*['"](?:node:)?fs['"]\s*\)|\bfs)\.constants(?![\w$.\[(])/;
function fsConstantsAliasNames(addedLines, fileText) {
  const out = new Set();
  const lines = [...addedLinesOf(addedLines), ...(typeof fileText === 'string' ? fileText.split('\n') : [])];
  for (const line of lines) {
    const d = FS_CONSTANTS_DESTRUCT_RE.exec(line);
    if (d) {
      for (const part of d[1].split(',')) {
        const key = part.trim().split(/[:=]/)[0].trim();
        if (/^[A-Za-z_$][\w$]*$/.test(key)) out.add(key);
      }
    }
    const a = FS_CONSTANTS_ALIAS_RE.exec(line);
    if (a) out.add(a[1]);
  }
  return out;
}

// A quoted UPPER_CASE name that the draft's ADDED lines PRODUCE in a non-test source file (checkGroundedValues in src/fact-checker.js): a call argument, after `return`,
// after a plain `=` (or `=>`), or as an object key or value. A name only COMPARED (===, !==, ==, !=, <=, >=, case, includes(...), startsWith(...), RegExp(...)),
// only in prose or a comment, or only in a test file is not produced, so it stays flagged.
const PRODUCED_QUOTED_NAME_RE = /(['"`])([A-Z][A-Z0-9]*_[A-Z0-9_]+)\1/g;
const PRODUCED_COMMENT_LINE_RE = /^\s*(?:\/\/|\/\*|\*|#)/;
const PRODUCED_COMPARED_BEFORE_RE = /(?:===|!==|==|!=|<=|>=|\bcase|\.(?:includes|startsWith|endsWith|indexOf|search|match|test)\s*\(|RegExp\s*\()\s*$/;
const PRODUCED_COMPARED_AFTER_RE = /^\s*(?:===|!==|==|!=)/;
const PRODUCED_BEFORE_RE = /(?:\breturn|(?<![=!<>])=|=>|:)\s*$|[\w$]\s*\((?:[^()]*,)?\s*$/;

// A name passed to a lookup or query call (cfg.get('X'), db.find({ code: 'X' })) is read, not written: a label nobody writes is not produced by a read.
const PRODUCED_LOOKUP_BEFORE_RE = /(?:\b(?:get|find|lookup|has|is|fetch|load|read|query|select|where|search|require|need|expect|assert|equal|strictEqual|deepEqual|notEqual|deepStrictEqual|match|test|check|compare)(?![a-z])[\w$]*|[eE][nN][vV][\w$]*)\s*\([^()]*$/;

function producedOccurrence(before, after) {
  if (PRODUCED_COMPARED_BEFORE_RE.test(before) || PRODUCED_COMPARED_AFTER_RE.test(after) || PRODUCED_LOOKUP_BEFORE_RE.test(before)) return false;
  return PRODUCED_BEFORE_RE.test(before);
}

// addedFiles: [{ file, lines }] as addedLinesByFile() gives them (lines keep their leading '+').
function isProducedByAddedLine(name, addedFiles) {
  if (typeof name !== 'string' || !Array.isArray(addedFiles)) return false;
  for (const f of addedFiles) {
    if (!f || typeof f.file !== 'string' || TEST_FILE_RE.test(f.file)) continue;
    for (const raw of Array.isArray(f.lines) ? f.lines : []) {
      if (typeof raw !== 'string') continue;
      const line = raw.startsWith('+') && !raw.startsWith('+++') ? raw.slice(1) : raw;
      if (PRODUCED_COMMENT_LINE_RE.test(line)) continue;
      for (const m of line.matchAll(PRODUCED_QUOTED_NAME_RE)) {
        if (m[2] !== name) continue;
        if (producedOccurrence(line.slice(0, m.index), line.slice(m.index + m[0].length))) return true;
      }
    }
  }
  return false;
}

module.exports = { hostOf, isTemplateHostUrl, isLoopbackUrl, isCodeAddressUrl, extractStdlibConstants, STDLIB_MODULES, namesOnUnchangedOrRemovedLines, errorCodeNames, tupleDeclaredNames, NODE_ERROR_CODES, fsConstantsAliasNames, isProducedByAddedLine };
