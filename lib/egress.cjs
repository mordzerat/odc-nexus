/**
 * egress.cjs — Single egress chokepoint for all outbound data.
 *
 * Policy (SECURITY.md §2): every payload leaving this machine must pass
 * through assertSendable here before transmission. Direct network APIs
 * are prohibited elsewhere in the repository.
 *
 * This module currently implements the filtering core (pure functions).
 * The live-send path is added together with the first network feature and
 * must call assertSendable on every payload.
 *
 * Scope limit: this filter only sees data that this repository's own code
 * hands to it. Separate programs (for example third-party CLI agents) make
 * their own network connections, and that traffic never passes through here.
 *
 * The pattern lists below are the single source of truth: the policy checker
 * (scripts/policy-check.cjs) imports them, so the two cannot drift.
 */
'use strict';

// Secret patterns. Kept deliberately specific to avoid flagging ordinary
// identifiers (e.g. "skipSomething"): prefixed keys need their separator.
const SECRET_PATTERNS = Object.freeze([
  { name: 'private key block', re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  {
    name: 'credential assignment',
    re: /\b(?:api[_-]?key|apikey|client[_-]?secret|secret|auth[_-]?token|access[_-]?token|token|password|passwd|pwd|access[_-]?key)\b['"]?\s*[:=]\s*['"][^'"\s]{8,}['"]/i,
  },
  {
    name: 'known key prefix',
    re: /\b(?:(?:sk|pk|rk)[-_](?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{20,}|npm_[A-Za-z0-9]{30,}|xox[abprse]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,})/,
  },
  { name: 'bearer token', re: /\bBearer\s+[A-Za-z0-9._~+/-]{20,}=*/ },
].map(Object.freeze));

// Absolute local path patterns. Windows paths are matched both raw and
// JSON/JS-escaped (doubled backslashes); '//' after a drive-like prefix is a
// URL scheme, not a path.
const PATH_PATTERNS = Object.freeze([
  { name: 'windows absolute path', re: /\b[A-Za-z]:(?:\\|\/(?!\/))/ },
  { name: 'windows UNC path', re: /(?:^|[\s'"`(=,[])\\{2}(?:\\{2})?[A-Za-z0-9._$-]{2,}\\{1,2}[A-Za-z0-9._$-]+/ },
  { name: 'unix home path', re: /(?:^|[\s'"`(=,[])\/(?:home|Users|root|Volumes)\// },
  {
    name: 'mounted drive path',
    re: /(?:^|[\s'"`(=,[])\/(?:mnt\/[A-Za-z]\/|[A-Za-z]\/(?:Users|home|Documents|Windows|ProgramData|Program Files)\b)/,
  },
].map(Object.freeze));

/**
 * @sps egress.decodeBytes
 * @what Decode a Buffer, typed array, DataView, or ArrayBuffer as UTF-8 text for scanning.
 * @params {Buffer|ArrayBufferView|ArrayBuffer} bytes - Binary payload.
 * @sideEffects none
 * @returns {string} UTF-8 decoding of the bytes.
 */
function decodeBytes(bytes) {
  if (bytes instanceof ArrayBuffer) return Buffer.from(bytes).toString('utf8');
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('utf8');
}

/**
 * @sps egress.isBinary
 * @what Tell whether a value is a binary container (Buffer, typed array, DataView, ArrayBuffer).
 * @params {*} value - Candidate value.
 * @sideEffects none
 * @returns {boolean} True for binary containers.
 */
function isBinary(value) {
  return value instanceof ArrayBuffer || ArrayBuffer.isView(value);
}

/**
 * @sps egress.collectObjectTexts
 * @what Walk a plain-data object/array and collect every key, string value, and "key": "value" pair as scannable text.
 * @params {*} value - Current node of the payload.
 * @params {Set<object>} stack - Objects on the current walk path (cycle detection).
 * @params {string[]} out - Accumulator of texts to scan.
 * @sideEffects Appends to out; adds and removes entries in stack.
 * @throws {TypeError} For circular structures, functions, symbols, bigints, and non-plain objects (Map, Set, class instances), which cannot be scanned reliably.
 */
function collectObjectTexts(value, stack, out) {
  if (value === null || value === undefined) return;
  const t = typeof value;
  if (t === 'string') { out.push(value); return; }
  if (t === 'number' || t === 'boolean') return;
  if (t === 'function' || t === 'symbol' || t === 'bigint') {
    throw new TypeError(`egress blocked: unsupported value type '${t}' in payload`);
  }
  if (isBinary(value)) { out.push(decodeBytes(value)); return; }
  if (value instanceof Date) return;
  if (stack.has(value)) throw new TypeError('egress blocked: circular payload');
  stack.add(value);
  if (Array.isArray(value)) {
    for (const v of value) collectObjectTexts(v, stack, out);
  } else {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      const ctor = value.constructor && value.constructor.name ? value.constructor.name : 'object';
      throw new TypeError(`egress blocked: unsupported object type '${ctor}' in payload`);
    }
    for (const [k, v] of Object.entries(value)) {
      out.push(k);
      if (typeof v === 'string') out.push(JSON.stringify(k) + ': ' + JSON.stringify(v));
      collectObjectTexts(v, stack, out);
    }
  }
  stack.delete(value);
}

/**
 * @sps egress.toScannableTexts
 * @what Normalize any supported outbound payload into the list of texts the filters must scan.
 * @params {*} payload - Outbound payload: string, number, boolean, null/undefined, binary buffer, URLSearchParams, or plain object/array.
 * @sideEffects none
 * @returns {string[]} Texts to scan; for strings containing percent-escapes the URI-decoded form is included too.
 * @throws {TypeError} For unsupported payload types (functions, symbols, bigints, Map/Set/class instances, circular objects).
 */
function toScannableTexts(payload) {
  if (payload === null || payload === undefined) return [];
  const t = typeof payload;
  let texts;
  if (t === 'string') texts = [payload];
  else if (t === 'number' || t === 'boolean') texts = [String(payload)];
  else if (isBinary(payload)) texts = [decodeBytes(payload)];
  else if (payload instanceof URLSearchParams) {
    texts = [payload.toString()];
    for (const [k, v] of payload) texts.push(k, v, JSON.stringify(k) + ': ' + JSON.stringify(v));
  } else {
    texts = [];
    collectObjectTexts(payload, new Set(), texts);
  }
  const decoded = [];
  for (const s of texts) {
    if (!s.includes('%')) continue;
    try { decoded.push(decodeURIComponent(s)); } catch { /* not URI-encoded */ }
  }
  return texts.concat(decoded);
}

/**
 * @sps egress.matchRules
 * @what Apply a rule list to a list of texts and report the distinct rule names that matched.
 * @params {string[]} texts - Texts to scan.
 * @params {ReadonlyArray<{name: string, re: RegExp}>} patterns - Rules to apply.
 * @sideEffects none
 * @returns {string[]} Names of matched rules, in rule order, without duplicates.
 */
function matchRules(texts, patterns) {
  return patterns.filter((p) => texts.some((s) => p.re.test(s))).map((p) => p.name);
}

/**
 * @sps egress.scanForSecrets
 * @what Detect secret-pattern matches in an outbound payload.
 * @params {*} payload - Outbound payload candidate (see toScannableTexts for supported types).
 * @sideEffects none
 * @returns {string[]} Names of secret rules matched (empty when clean).
 * @throws {TypeError} For unsupported payload types.
 */
function scanForSecrets(payload) {
  return matchRules(toScannableTexts(payload), SECRET_PATTERNS);
}

/**
 * @sps egress.scanForLocalPaths
 * @what Detect absolute local filesystem path patterns (raw or escaped) in an outbound payload.
 * @params {*} payload - Outbound payload candidate (see toScannableTexts for supported types).
 * @sideEffects none
 * @returns {string[]} Names of path rules matched (empty when clean).
 * @throws {TypeError} For unsupported payload types.
 */
function scanForLocalPaths(payload) {
  return matchRules(toScannableTexts(payload), PATH_PATTERNS);
}

/**
 * @sps egress.assertSendable
 * @what Gate every outbound payload: throw when it contains secrets or absolute local paths, or cannot be scanned.
 * @params {*} payload - Outbound payload candidate (see toScannableTexts for supported types).
 * @sideEffects none
 * @returns {*} The payload unchanged (same reference) when it passes both filters.
 * @throws {Error} When secrets or absolute local paths are detected; the message lists matched rules and never includes the payload itself.
 * @throws {TypeError} When the payload type cannot be scanned reliably.
 */
function assertSendable(payload) {
  const texts = toScannableTexts(payload);
  const findings = [...matchRules(texts, SECRET_PATTERNS), ...matchRules(texts, PATH_PATTERNS)];
  if (findings.length) {
    throw new Error('egress blocked: payload matched rule(s): ' + findings.join(', '));
  }
  return payload;
}

module.exports = {
  SECRET_PATTERNS, PATH_PATTERNS,
  toScannableTexts, scanForSecrets, scanForLocalPaths, assertSendable,
};
