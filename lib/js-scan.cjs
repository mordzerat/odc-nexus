/**
 * js-scan.cjs — Shared JavaScript/TypeScript scanning for SPS tooling.
 *
 * Used by scripts/sps-validate.cjs and scripts/repo-map.cjs so that the
 * validator and the inventory always agree on what a callable is.
 *
 * Detection is lexer-assisted regex, not a full parser: comments, string,
 * template, and regex literals are masked first (blankCode), so their
 * contents can never be mistaken for declarations, calls, or braces.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const SOURCE_EXTENSIONS = new Set(['.js', '.cjs', '.mjs', '.ts', '.mts', '.cts', '.jsx', '.tsx']);
const EXCLUDED_DIRS = new Set([
  'node_modules', '.git', 'dist', 'dist-packages', 'build', 'out', 'coverage',
  '.next', '.cache', 'vendor', '__generated__', 'generated',
]);
// A file is generated only when a marker appears in a comment line within
// its first GENERATED_HEADER_LINES lines (not anywhere in the text).
const GENERATED_MARKERS = ['@generated', 'DO NOT EDIT', 'AUTO-GENERATED'];
const GENERATED_HEADER_LINES = 6;
const SPS_TAGS = new Set(['@sps', '@what', '@params', '@sideEffects', '@returns', '@pre', '@post', '@throws', '@invariants']);
const MAX_SCAN = 200000;
const PAIRS = { '(': ')', '[': ']', '{': '}' };
const REGEX_PREFIX_WORDS = new Set([
  'return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void',
  'throw', 'case', 'do', 'else', 'yield', 'await',
]);
const KEYWORDS = new Set([
  'if', 'for', 'while', 'switch', 'catch', 'do', 'else', 'return', 'with',
  'function', 'typeof', 'instanceof', 'await', 'new', 'super', 'yield',
  'throw', 'delete', 'void', 'in', 'of', 'case', 'default', 'try', 'finally',
  'import', 'export', 'class', 'interface', 'type', 'enum', 'let', 'const',
  'var', 'this',
]);

const IDENT = '[A-Za-z_$][\\w$]*';
const RE_FUNC = new RegExp(`^\\s*(?:export\\s+)?(?:default\\s+)?(?:declare\\s+)?(?:async\\s+)?function\\b\\s*(\\*?)\\s*(${IDENT})\\s*(?:<[^(]*>\\s*)?\\(`);
const RE_ASSIGN = new RegExp(`^\\s*(?:export\\s+)?(?:(?:public|private|protected|static|readonly|override|declare)\\s+)*(?:(?:const|let|var)\\s+)?(#?${IDENT}(?:\\s*\\.\\s*#?${IDENT})*)\\s*(?::[^=]*?)?=(?![=>])\\s*`);
const RE_PROP = new RegExp(`^\\s*(${IDENT})\\s*:\\s*`);
const RE_METHOD = new RegExp(`^\\s*(?:(?:public|private|protected|static|readonly|override|abstract|async|get|set)\\s+)*(\\*\\s*)?(#?${IDENT})\\s*(?:<[^(]*>\\s*)?\\(`);
const RE_RHS_FUNC = new RegExp(`^(?:async\\s+)?function\\b\\s*(\\*?)\\s*(${IDENT})?\\s*(?:<[^(]*>\\s*)?\\(`);
const RE_RHS_ARROW = /^(?:async\s*)?(?:<[^(]*>\s*)?\(/;
const RE_RHS_ARROW1 = new RegExp(`^(?:async\\s+)?(${IDENT})\\s*=>`);

// --- Files -------------------------------------------------------------------
/**
 * @sps jsScan.extOf
 * @what Return a file's extension in lower case, so '.MD' and '.md' are treated alike.
 * @params {string} file - File name or path.
 * @sideEffects none
 * @returns {string} Lower-cased extension including the dot ('' when none).
 */
function extOf(file) {
  return path.extname(file).toLowerCase();
}

/**
 * @sps jsScan.isSourceFile
 * @what Tell whether a file is an in-scope JavaScript/TypeScript source file by extension.
 * @params {string} file - File name or path.
 * @sideEffects none
 * @returns {boolean} True for source extensions (case-insensitive).
 */
function isSourceFile(file) {
  return SOURCE_EXTENSIONS.has(extOf(file));
}

/**
 * @sps jsScan.toPosix
 * @what Convert a platform path to forward-slash form.
 * @params {string} p - Platform-specific relative path.
 * @sideEffects none
 * @returns {string} Path using '/' separators.
 */
function toPosix(p) {
  return p.split(path.sep).join('/');
}

/**
 * @sps jsScan.isInScopePath
 * @what Tell whether a repository-relative path lies outside excluded and dot directories.
 * @params {string} rel - Repository-relative posix path.
 * @sideEffects none
 * @returns {boolean} False when any directory segment is excluded or starts with '.'.
 */
function isInScopePath(rel) {
  const dirs = rel.split('/').slice(0, -1);
  return !dirs.some((d) => EXCLUDED_DIRS.has(d) || d.startsWith('.') || d === '..');
}

/**
 * @sps jsScan.loadIgnoredDirs
 * @what Read the root .gitignore and collect its directory patterns (entries
 *       ending in '/'; negations and comments skipped). What git ignores is no
 *       part of the repository, for example the app's runtime state.
 * @params {string} root - Repository root.
 * @sideEffects Reads the file when present.
 * @returns {string[]} Ignore patterns with the trailing slash removed.
 */
function loadIgnoredDirs(root) {
  try {
    return fs.readFileSync(path.join(root, '.gitignore'), 'utf8').split(/\r?\n/).map((l) => l.trim())
      .filter((t) => t.endsWith('/') && !t.startsWith('#') && !t.startsWith('!')).map((t) => t.slice(0, -1));
  } catch { return []; }
}

/**
 * @sps jsScan.dirIgnored
 * @what Tell whether a directory is ignored by the .gitignore patterns (slash
 *       patterns match relative paths from the root; bare patterns match the
 *       basename at any depth).
 * @params {string[]} patterns - Patterns from loadIgnoredDirs.
 * @params {string} rel - Root-relative posix path of the directory.
 * @sideEffects none
 * @returns {boolean} True when the directory is gitignored.
 */
function dirIgnored(patterns, rel) {
  const name = rel.slice(rel.lastIndexOf('/') + 1);
  return patterns.some((p) => (p.includes('/') ? rel === p || rel.startsWith(p + '/') : name === p));
}

/**
 * @sps jsScan.listSourceFiles
 * @what List every in-scope source file under a root directory, sorted for deterministic output.
 * @params {string} root - Directory to scan (normally the repository root).
 * @sideEffects Reads the filesystem.
 * @returns {string[]} Sorted root-relative posix paths of source files.
 */
function listSourceFiles(root) {
  const acc = [];
  walkSources(root, root, acc, loadIgnoredDirs(root));
  return acc.sort();
}

/**
 * @sps jsScan.walkSources
 * @what Recursively collect source files, skipping excluded, dot, and
 *       gitignored directories, symlinks, and nested git checkouts below the root (a
 *       directory holding its own .git entry, e.g. an agent worktree Nexus
 *       creates under apps/nexus/data/worktrees: it is another working tree,
 *       checked at its real paths when its branch is merged; scanning it here
 *       would duplicate every SPS id and repo-map entry). Owner decision 2026-12-11.
 * @params {string} root - Root that results are made relative to.
 * @params {string} dir - Directory currently being walked.
 * @params {string[]} acc - Accumulator for root-relative posix paths.
 * @params {string[]} ignored - Patterns from loadIgnoredDirs.
 * @sideEffects Reads the filesystem; appends to acc.
 */
function walkSources(root, dir, acc, ignored) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (!EXCLUDED_DIRS.has(e.name) && !e.name.startsWith('.') && !dirIgnored(ignored, toPosix(path.relative(root, full))) && !fs.existsSync(path.join(full, '.git'))) walkSources(root, full, acc, ignored);
    } else if (e.isFile() && isSourceFile(e.name)) {
      acc.push(toPosix(path.relative(root, full)));
    }
  }
}

/**
 * @sps jsScan.isGenerated
 * @what Detect a generated-file marker in a comment line within the file header.
 * @params {string} text - File contents.
 * @sideEffects none
 * @returns {boolean} True only when a marker appears in a comment line among the first GENERATED_HEADER_LINES lines.
 */
function isGenerated(text) {
  const head = text.split(/\r?\n/, GENERATED_HEADER_LINES);
  return head.some((l) => /^\s*(?:\/\/|\/\*|\*|#)/.test(l) && GENERATED_MARKERS.some((m) => l.includes(m)));
}

// --- Masking -----------------------------------------------------------------
/**
 * @sps jsScan.blankRange
 * @what Overwrite a character range with spaces, keeping line breaks so offsets and line numbers stay aligned.
 * @params {string[]} out - Mutable character array.
 * @params {number} from - First index to blank (inclusive).
 * @params {number} to - Index to stop at (exclusive).
 * @sideEffects Mutates out.
 */
function blankRange(out, from, to) {
  for (let k = from; k < to && k < out.length; k++) {
    if (out[k] !== '\n' && out[k] !== '\r') out[k] = ' ';
  }
}

/**
 * @sps jsScan.skipQuoted
 * @what Find the end of a single- or double-quoted string literal.
 * @params {string} text - Source text.
 * @params {number} i - Index of the opening quote.
 * @params {string} q - The quote character.
 * @sideEffects none
 * @returns {number} Index just past the closing quote, or of the newline/end where an unterminated string stops.
 */
function skipQuoted(text, i, q) {
  let j = i + 1;
  while (j < text.length) {
    const ch = text[j];
    if (ch === '\\') { j += 2; continue; }
    if (ch === q) return j + 1;
    if (ch === '\n') return j;
    j++;
  }
  return text.length;
}

/**
 * @sps jsScan.skipTemplate
 * @what Find the end of a template literal, including nested ${...} expressions and nested templates.
 * @params {string} text - Source text.
 * @params {number} i - Index of the opening backtick.
 * @sideEffects none
 * @returns {number} Index just past the closing backtick (text length when unterminated).
 */
function skipTemplate(text, i) {
  let j = i + 1;
  while (j < text.length) {
    const ch = text[j];
    if (ch === '\\') { j += 2; continue; }
    if (ch === '`') return j + 1;
    if (ch === '$' && text[j + 1] === '{') { j = skipTemplateExpr(text, j + 2); continue; }
    j++;
  }
  return text.length;
}

/**
 * @sps jsScan.skipTemplateExpr
 * @what Find the end of a ${...} template expression, honoring nested braces, strings, and templates.
 * @params {string} text - Source text.
 * @params {number} i - Index just after '${'.
 * @sideEffects none
 * @returns {number} Index just past the closing brace (text length when unterminated).
 */
function skipTemplateExpr(text, i) {
  let depth = 1;
  let j = i;
  while (j < text.length) {
    const ch = text[j];
    if (ch === '`') { j = skipTemplate(text, j); continue; }
    if (ch === '"' || ch === "'") { j = skipQuoted(text, j, ch); continue; }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return j + 1;
    }
    j++;
  }
  return text.length;
}

/**
 * @sps jsScan.skipRegex
 * @what Find the extent of a regex literal starting at a slash (character classes and escapes honored).
 * @params {string} text - Source text.
 * @params {number} i - Index of the opening slash.
 * @sideEffects none
 * @returns {{close: number, end: number}|null} Index of the closing slash and index past the flags, or null when no literal closes on this line.
 */
function skipRegex(text, i) {
  let j = i + 1;
  let inClass = false;
  while (j < text.length) {
    const ch = text[j];
    if (ch === '\n') return null;
    if (ch === '\\') { j += 2; continue; }
    if (inClass) { if (ch === ']') inClass = false; }
    else if (ch === '[') inClass = true;
    else if (ch === '/') break;
    j++;
  }
  if (j >= text.length) return null;
  const close = j;
  j++;
  while (j < text.length && /[A-Za-z]/.test(text[j])) j++;
  return { close, end: j };
}

/**
 * @sps jsScan.regexAllowed
 * @what Decide whether a slash starts a regex literal (rather than division) from the preceding token.
 * @params {string} prevSig - Previous significant token class: '' (start), 'w' (word), 'v' (literal value), or a punctuation character.
 * @params {string} prevWord - The previous word when prevSig is 'w'.
 * @sideEffects none
 * @returns {boolean} True when a regex literal may start here.
 */
function regexAllowed(prevSig, prevWord) {
  if (prevSig === 'w') return REGEX_PREFIX_WORDS.has(prevWord);
  return prevSig !== 'v' && prevSig !== ')' && prevSig !== ']';
}

/**
 * @sps jsScan.blankCode
 * @what Mask comments and the contents of string, template, and regex literals with spaces.
 * @params {string} text - Source text.
 * @sideEffects none
 * @returns {string} Text of identical length and line structure in which only code remains (quote and slash delimiters are kept).
 */
function blankCode(text) {
  const out = text.split('');
  const n = text.length;
  let prevSig = '';
  let prevWord = '';
  let i = 0;
  while (i < n) {
    const c = text[i];
    const d = text[i + 1];
    if (c === '/' && d === '/') {
      const nl = text.indexOf('\n', i);
      const j = nl < 0 ? n : nl;
      blankRange(out, i, j);
      i = j;
    } else if (c === '/' && d === '*') {
      const close = text.indexOf('*/', i + 2);
      const j = close < 0 ? n : close + 2;
      blankRange(out, i, j);
      i = j;
    } else if (c === '"' || c === "'" || c === '`') {
      const j = c === '`' ? skipTemplate(text, i) : skipQuoted(text, i, c);
      blankRange(out, i + 1, j - 1 > i && text[j - 1] === c ? j - 1 : j);
      prevSig = 'v';
      prevWord = '';
      i = j;
    } else if (c === '/' && regexAllowed(prevSig, prevWord)) {
      const r = skipRegex(text, i);
      if (r) {
        blankRange(out, i + 1, r.close);
        prevSig = 'v';
        prevWord = '';
        i = r.end;
      } else {
        prevSig = c;
        prevWord = '';
        i++;
      }
    } else if (/[\w$]/.test(c)) {
      let j = i + 1;
      while (j < n && /[\w$]/.test(text[j])) j++;
      prevWord = text.slice(i, j);
      prevSig = 'w';
      i = j;
    } else {
      if (!/\s/.test(c)) { prevSig = c; prevWord = ''; }
      i++;
    }
  }
  return out.join('');
}

// --- Structure helpers --------------------------------------------------------
/**
 * @sps jsScan.matchClose
 * @what Find the bracket that closes the one at openIdx, counting (), [], and {} (use on masked text).
 * @params {string} s - Text to scan (masked code, or a type expression).
 * @params {number} openIdx - Index of an opening bracket.
 * @sideEffects none
 * @returns {number} Index of the matching closer, or -1 when unbalanced or beyond MAX_SCAN characters.
 */
function matchClose(s, openIdx) {
  const stack = [];
  const limit = Math.min(s.length, openIdx + MAX_SCAN);
  for (let k = openIdx; k < limit; k++) {
    const ch = s[k];
    if (ch === '(' || ch === '[' || ch === '{') stack.push(PAIRS[ch]);
    else if (ch === ')' || ch === ']' || ch === '}') {
      if (stack.pop() !== ch) return -1;
      if (!stack.length) return k;
    }
  }
  return -1;
}

/**
 * @sps jsScan.lineStartOffsets
 * @what Compute the character offset at which each line starts.
 * @params {string} text - Text to index.
 * @sideEffects none
 * @returns {number[]} Offset of the first character of each line (0-based lines).
 */
function lineStartOffsets(text) {
  const starts = [0];
  for (let k = 0; k < text.length; k++) if (text[k] === '\n') starts.push(k + 1);
  return starts;
}

/**
 * @sps jsScan.lineIndexAt
 * @what Map a character offset to its 0-based line index by binary search.
 * @params {number[]} starts - Line start offsets from lineStartOffsets.
 * @params {number} idx - Character offset.
 * @sideEffects none
 * @returns {number} 0-based line index containing idx.
 */
function lineIndexAt(starts, idx) {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= idx) lo = mid; else hi = mid - 1;
  }
  return lo;
}

/**
 * @sps jsScan.splitTopLevel
 * @what Split text at commas that are not nested in brackets or TypeScript generic angle brackets.
 * @params {string} s - Masked text such as a parameter list.
 * @sideEffects none
 * @returns {string[]} Top-level comma-separated segments (untrimmed).
 */
function splitTopLevel(s) {
  const parts = [];
  let depth = 0;
  let angle = 0;
  let last = 0;
  for (let k = 0; k < s.length; k++) {
    const ch = s[k];
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') depth--;
    else if (ch === '<' && /[\w$.]/.test(s[k - 1] || '') && /[\w${[(]/.test(s[k + 1] || '')) angle++;
    else if (ch === '>' && angle > 0 && s[k - 1] !== '=') angle--;
    else if (ch === ',' && depth === 0 && angle === 0) {
      parts.push(s.slice(last, k));
      last = k + 1;
    }
  }
  parts.push(s.slice(last));
  return parts;
}

/**
 * @sps jsScan.topLevelIndex
 * @what Find the first top-level occurrence of ':' or an assignment '=' (not '=>', '==', '<=', '>=', '!=').
 * @params {string} s - Masked text segment.
 * @params {string} ch - Character to find: ':' or '='.
 * @sideEffects none
 * @returns {number} Index of the occurrence, or -1 when absent.
 */
function topLevelIndex(s, ch) {
  let depth = 0;
  for (let k = 0; k < s.length; k++) {
    const c = s[k];
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') depth--;
    else if (depth === 0 && c === ch) {
      if (ch !== '=') return k;
      if (s[k + 1] !== '=' && s[k + 1] !== '>' && !'=!<>'.includes(s[k - 1] || ' ')) return k;
    }
  }
  return -1;
}

/**
 * @sps jsScan.patternNames
 * @what List the identifiers bound by the inside of an object or array destructuring pattern.
 * @params {string} inner - Masked text between the pattern's outer brackets.
 * @params {string} open - The pattern's opening bracket: '{' or '['.
 * @sideEffects none
 * @returns {string[]} Bound identifier names, in order, including those of nested patterns.
 */
function patternNames(inner, open) {
  const names = [];
  for (const raw of splitTopLevel(inner)) {
    let el = raw.trim();
    if (el.startsWith('...')) el = el.slice(3).trim();
    const eq = topLevelIndex(el, '=');
    if (eq >= 0) el = el.slice(0, eq).trim();
    if (open === '{') {
      const colon = topLevelIndex(el, ':');
      if (colon >= 0) el = el.slice(colon + 1).trim();
    }
    if (el[0] === '{' || el[0] === '[') {
      const close = matchClose(el, 0);
      if (close > 0) names.push(...patternNames(el.slice(1, close), el[0]));
      continue;
    }
    const m = /^([A-Za-z_$][\w$]*)/.exec(el);
    if (m) names.push(m[1]);
  }
  return names;
}

/**
 * @sps jsScan.bindingOf
 * @what Describe one declared parameter: its display name and the identifiers it binds.
 * @params {string} seg - One masked top-level parameter segment.
 * @sideEffects none
 * @returns {{name: string, bound: string[], destructured: boolean}|null} Parameter description, or null for empty segments and TypeScript 'this' parameters.
 */
function bindingOf(seg) {
  let s = seg.trim().replace(/^@[\w$.]+(?:\([^)]*\))?\s*/, '');
  s = s.replace(/^(?:(?:public|private|protected|readonly|override)\s+)+/, '');
  if (s.startsWith('...')) s = s.slice(3).trim();
  if (!s) return null;
  if (s[0] === '{' || s[0] === '[') {
    const close = matchClose(s, 0);
    const end = close > 0 ? close : s.length - 1;
    return { name: s.slice(0, end + 1).replace(/\s+/g, ' '), bound: patternNames(s.slice(1, end), s[0]), destructured: true };
  }
  const m = /^([A-Za-z_$][\w$]*)/.exec(s);
  if (!m || m[1] === 'this') return null;
  return { name: m[1], bound: [m[1]], destructured: false };
}

/**
 * @sps jsScan.paramBindings
 * @what Parse a masked parameter list into parameter descriptions (types, defaults, spreads, decorators stripped).
 * @params {string} sig - Masked text between a declaration's parentheses.
 * @sideEffects none
 * @returns {Array<{name: string, bound: string[], destructured: boolean}>} One entry per declared parameter.
 */
function paramBindings(sig) {
  return splitTopLevel(sig).map(bindingOf).filter(Boolean);
}

// --- Declarations ---------------------------------------------------------------
/**
 * @sps jsScan.rhsDeclaration
 * @what Recognize a function expression or arrow function on the right-hand side of an assignment or property.
 * @params {string} line - Masked source line.
 * @params {number} offset - Column where the right-hand side starts.
 * @params {string} lhs - Assigned name or dotted member path.
 * @params {string|null} kindHint - Kind to report instead of 'function'/'arrow' (e.g. 'property'), or null.
 * @sideEffects none
 * @returns {object|null} Declaration hit {name, kind, col, generator?, arrow?, single?, arrowAt?}, or null when the value is not a function.
 */
function rhsDeclaration(line, offset, lhs, kindHint) {
  const rhs = line.slice(offset);
  const compact = lhs.replace(/\s+/g, '');
  const isModuleExports = compact === 'module.exports';
  const name = isModuleExports ? 'module.exports' : compact.split('.').pop();
  let m = RE_RHS_FUNC.exec(rhs);
  if (m) {
    return { name: isModuleExports && m[2] ? m[2] : name, kind: kindHint || 'function', col: offset + m[0].length - 1, generator: m[1] === '*' };
  }
  m = RE_RHS_ARROW.exec(rhs);
  if (m) return { name, kind: kindHint || 'arrow', col: offset + m[0].length - 1, arrow: true };
  m = RE_RHS_ARROW1.exec(rhs);
  if (m) return { name, kind: kindHint || 'arrow', col: -1, single: m[1], arrowAt: offset + m[0].length - 2 };
  return null;
}

/**
 * @sps jsScan.matchDeclaration
 * @what Recognize the start of a callable declaration on one masked line.
 * @params {string} line - Masked source line.
 * @sideEffects none
 * @returns {object|null} Declaration hit {name, kind, col, ...} where col is the column of the parameter '(' (-1 for a bare single-parameter arrow), or null.
 */
function matchDeclaration(line) {
  let m = RE_FUNC.exec(line);
  if (m) return { name: m[2], kind: 'function', col: m[0].length - 1, generator: m[1] === '*' };
  m = RE_ASSIGN.exec(line);
  if (m) {
    const hit = rhsDeclaration(line, m[0].length, m[1], null);
    if (hit) return hit;
  }
  m = RE_PROP.exec(line);
  if (m && !KEYWORDS.has(m[1])) {
    const hit = rhsDeclaration(line, m[0].length, m[1], 'property');
    if (hit) return hit;
  }
  m = RE_METHOD.exec(line);
  if (m && !KEYWORDS.has(m[2])) return { name: m[2], kind: 'method', col: m[0].length - 1, generator: !!m[1] };
  return null;
}

/**
 * @sps jsScan.conciseEnd
 * @what Find where a concise arrow body (an expression) ends.
 * @params {string} masked - Masked source text.
 * @params {number} from - Index where the expression starts.
 * @sideEffects none
 * @returns {number} Exclusive end index: a top-level ',' or ';', an unmatched closer, or a line break that does not continue the expression.
 */
function conciseEnd(masked, from) {
  let depth = 0;
  for (let k = from; k < masked.length; k++) {
    const ch = masked[k];
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') {
      if (depth === 0) return k;
      depth--;
    } else if (depth === 0 && (ch === ';' || ch === ',')) return k;
    else if (depth === 0 && ch === '\n') {
      const lineText = masked.slice(masked.lastIndexOf('\n', k - 1) + 1, k).trimEnd();
      const nl = masked.indexOf('\n', k + 1);
      const nextLine = masked.slice(k + 1, nl < 0 ? masked.length : nl);
      if (!/(?:=>|[([{,+\-*/%&|?:.=<>!])$/.test(lineText) && !/^\s*[.?:+\-*/%&|)\]}]/.test(nextLine)) return k;
    }
  }
  return masked.length;
}

/**
 * @sps jsScan.completeDeclaration
 * @what Resolve a declaration hit into parameters and body extent; reject hits that are calls, overloads, or abstract signatures.
 * @params {string} masked - Masked source text.
 * @params {number} lineStart - Offset of the declaration line.
 * @params {object} hit - Result of matchDeclaration for that line.
 * @sideEffects none
 * @returns {object|null} {params, sigOpen, sigClose, bodyStart, bodyFrom, end, concise}, or null when the line is not a callable with a body.
 */
function completeDeclaration(masked, lineStart, hit) {
  let params;
  let sigOpen = -1;
  let sigClose = -1;
  let afterIdx;
  if (hit.col >= 0) {
    sigOpen = lineStart + hit.col;
    sigClose = matchClose(masked, sigOpen);
    if (sigClose < 0) return null;
    params = paramBindings(masked.slice(sigOpen + 1, sigClose));
    afterIdx = sigClose + 1;
  } else {
    params = [{ name: hit.single, bound: [hit.single], destructured: false }];
    afterIdx = lineStart + hit.arrowAt;
  }
  const after = masked.slice(afterIdx, afterIdx + 2000);
  let bodyStart = -1;
  let exprStart = -1;
  if (hit.arrow || hit.single) {
    const a = /^\s*(?::[^=;{]*?)?=>\s*/.exec(after);
    if (!a) return null;
    const b = afterIdx + a[0].length;
    if (masked[b] === '{') bodyStart = b; else exprStart = b;
  } else {
    const a = /^\s*(?::[^{;]*?)?([{;])/.exec(after);
    if (!a || a[1] !== '{') return null;
    bodyStart = afterIdx + a[0].length - 1;
  }
  let end;
  if (bodyStart >= 0) {
    const close = matchClose(masked, bodyStart);
    end = close < 0 ? masked.length : close + 1;
  } else {
    end = conciseEnd(masked, exprStart);
  }
  return { params, sigOpen, sigClose, bodyStart, bodyFrom: bodyStart >= 0 ? bodyStart : exprStart, end, concise: bodyStart < 0 };
}

/**
 * @sps jsScan.typeContextLines
 * @what Find lines inside TypeScript interface, object-type alias, and declare blocks, where member signatures are not callables.
 * @params {string} masked - Masked source text.
 * @params {string[]} lines - Masked lines.
 * @params {number[]} starts - Line start offsets.
 * @sideEffects none
 * @returns {Set<number>} 0-based indices of lines inside such blocks.
 */
function typeContextLines(masked, lines, starts) {
  const set = new Set();
  for (let i = 0; i < lines.length; i++) {
    if (!/^\s*(?:export\s+)?(?:declare\s|interface\s+[A-Za-z_$]|type\s+[A-Za-z_$][\w$]*\s*(?:<[^=]*>)?\s*=)/.test(lines[i])) continue;
    const open = masked.indexOf('{', starts[i]);
    const semi = masked.indexOf(';', starts[i]);
    if (open < 0 || (semi >= 0 && semi < open)) continue;
    const close = matchClose(masked, open);
    if (close < 0) continue;
    const last = lineIndexAt(starts, close);
    for (let k = i + 1; k <= last; k++) set.add(k);
  }
  return set;
}

/**
 * @sps jsScan.innerFunctionRanges
 * @what Find the extents of anonymous and nested functions (block arrows and function expressions) inside a range.
 * @params {string} masked - Masked source text.
 * @params {number} from - Range start offset (inclusive).
 * @params {number} to - Range end offset (exclusive).
 * @sideEffects none
 * @returns {Array<[number, number]>} [start, end) offset pairs of nested function bodies.
 */
function innerFunctionRanges(masked, from, to) {
  const ranges = [];
  const body = masked.slice(from, to);
  const re = /=>\s*\{|\bfunction\b[^(]*\(/g;
  let m;
  while ((m = re.exec(body))) {
    const at = from + m.index + m[0].length - 1;
    if (masked[at] === '{') {
      const close = matchClose(masked, at);
      if (close > 0) { ranges.push([at, close + 1]); re.lastIndex = close + 1 - from; }
    } else {
      const sigEnd = matchClose(masked, at);
      const open = sigEnd < 0 ? -1 : masked.indexOf('{', sigEnd);
      const close = open < 0 ? -1 : matchClose(masked, open);
      if (close > 0) { ranges.push([from + m.index, close + 1]); re.lastIndex = close + 1 - from; }
    }
  }
  return ranges;
}

/**
 * @sps jsScan.returnsValue
 * @what Decide whether a callable returns a value: a generator, a concise arrow body (not 'void'), or a 'return <expr>' outside nested functions.
 * @params {string} masked - Masked source text.
 * @params {object} c - Callable record from extractCallables.
 * @params {object[]} callables - All callables in the file (to exclude nested ones).
 * @sideEffects none
 * @returns {boolean} True when the callable returns a value.
 */
function returnsValue(masked, c, callables) {
  if (c.generator) return true;
  if (c.concise) return !/^\s*void\b/.test(masked.slice(c.bodyFrom, c.end));
  const from = c.bodyStart + 1;
  const to = c.end - 1;
  const excluded = innerFunctionRanges(masked, from, to);
  for (const o of callables) {
    if (o !== c && o.declStart >= from && o.declStart < to) excluded.push([o.declStart, o.end]);
  }
  const chars = masked.slice(from, to).split('');
  for (const r of excluded) {
    for (let k = Math.max(r[0], from); k < Math.min(r[1], to); k++) chars[k - from] = ' ';
  }
  return /\breturn\b[ \t]*(?![\s;}]|$)/.test(chars.join(''));
}

/**
 * @sps jsScan.extractCallables
 * @what Detect every callable declaration in a source file with its parameters, body extent, and return behavior.
 * @params {string} text - File contents.
 * @sideEffects none
 * @returns {object[]} Callables {name, kind, line, endLine, generator, declStart, params, sigOpen, sigClose, bodyStart, bodyFrom, end, concise, returnsValue}; line numbers are 1-based.
 */
function extractCallables(text) {
  const masked = blankCode(text);
  const lines = masked.split('\n');
  const starts = lineStartOffsets(masked);
  const typeLines = typeContextLines(masked, lines, starts);
  const found = [];
  for (let i = 0; i < lines.length; i++) {
    if (typeLines.has(i)) continue;
    const ls = starts[i];
    if (found.some((f) => f.sigOpen >= 0 && ls > f.sigOpen && ls < f.sigClose)) continue;
    const hit = matchDeclaration(lines[i]);
    if (!hit) continue;
    const decl = completeDeclaration(masked, ls, hit);
    if (!decl) continue;
    found.push(Object.assign({ name: hit.name, kind: hit.kind, line: i + 1, generator: !!hit.generator, declStart: ls }, decl, {
      endLine: lineIndexAt(starts, Math.max(decl.end - 1, ls)) + 1,
    }));
  }
  for (const c of found) c.returnsValue = returnsValue(masked, c, found);
  return found;
}

/**
 * @sps jsScan.exportedNames
 * @what Collect names exported through a 'module.exports = { ... }' object literal.
 * @params {string} masked - Masked source text.
 * @sideEffects none
 * @returns {Set<string>} Exported keys and the local identifiers they reference.
 */
function exportedNames(masked) {
  const names = new Set();
  const re = /\bmodule\.exports\s*=\s*\{/g;
  let m;
  while ((m = re.exec(masked))) {
    const open = m.index + m[0].length - 1;
    const close = matchClose(masked, open);
    if (close < 0) continue;
    for (const part of splitTopLevel(masked.slice(open + 1, close))) {
      const k = /^\s*(?:\.\.\.)?([A-Za-z_$][\w$]*)(?:\s*:\s*([A-Za-z_$][\w$]*))?/.exec(part);
      if (k) { names.add(k[1]); if (k[2]) names.add(k[2]); }
    }
  }
  return names;
}

// --- SPS blocks -------------------------------------------------------------------
/**
 * @sps jsScan.docBlockAbove
 * @what Locate and parse the SPS comment block immediately above a declaration (blank lines and decorators may intervene).
 * @params {string[]} lines - Original (unmasked) file lines.
 * @params {number} declLine - 1-based declaration line number.
 * @sideEffects none
 * @returns {{tags: Object<string, string[]>}|null} Parsed SPS tags, or null when no comment block with SPS tags precedes the declaration.
 */
function docBlockAbove(lines, declLine) {
  let i = declLine - 2;
  while (i >= 0 && (lines[i].trim() === '' || /^\s*@[A-Za-z_$][\w$.]*(?:\(.*\))?\s*$/.test(lines[i]))) i--;
  if (i < 0) return null;
  const endTrim = lines[i].trim();
  if (endTrim.endsWith('*/')) {
    const end = i;
    if (!endTrim.startsWith('*') && !endTrim.startsWith('/*')) return null;
    while (i >= 0 && !lines[i].trim().startsWith('/*')) {
      if (!lines[i].trim().startsWith('*')) return null;
      i--;
    }
    return i < 0 ? null : parseDocLines(lines.slice(i, end + 1));
  }
  const collected = [];
  while (i >= 0 && /^\s*\/\//.test(lines[i])) { collected.unshift(lines[i]); i--; }
  return collected.length ? parseDocLines(collected) : null;
}

/**
 * @sps jsScan.parseDocLines
 * @what Parse comment lines into SPS tag values; untagged lines after a tag continue that tag's value.
 * @params {string[]} blockLines - Raw comment lines (block or line comments).
 * @sideEffects none
 * @returns {{tags: Object<string, string[]>}|null} Tag-to-values map, or null when no SPS tag is present.
 */
function parseDocLines(blockLines) {
  const tags = {};
  let current = null;
  for (const raw of blockLines) {
    const l = raw.replace(/^\s*\/\*\*?/, '').replace(/\*\/\s*$/, '').replace(/^\s*\*+\s?/, '').replace(/^\s*\/\/\s?/, '').trim();
    const m = /^(@[A-Za-z]+)\b\s*(.*)$/.exec(l);
    if (m) {
      if (!tags[m[1]]) tags[m[1]] = [];
      tags[m[1]].push(m[2].trim());
      current = m[1];
    } else if (current && l) {
      const vals = tags[current];
      vals[vals.length - 1] = (vals[vals.length - 1] + ' ' + l).trim();
    }
  }
  return Object.keys(tags).some((t) => SPS_TAGS.has(t)) ? { tags } : null;
}

/**
 * @sps jsScan.parseParamLine
 * @what Parse one SPS @params value into name, type, optionality, default, and description.
 * @params {string} raw - Text following the @params tag.
 * @sideEffects none
 * @returns {{name: string, type: string|null, required: boolean, def: string|null, desc: string}|null} Parsed parameter, or null for the literal 'none'.
 */
function parseParamLine(raw) {
  let rest = raw.trim();
  if (/^none\b/i.test(rest)) return null;
  let type = null;
  if (rest[0] === '{') {
    const close = matchClose(rest, 0);
    if (close > 0) { type = rest.slice(1, close).trim(); rest = rest.slice(close + 1).trim(); }
  }
  let desc = '';
  const dash = rest.indexOf(' - ');
  if (dash >= 0) { desc = rest.slice(dash + 3).trim(); rest = rest.slice(0, dash); }
  const optional = /^\s*\[/.test(rest);
  const eq = rest.indexOf('=');
  const name = (eq >= 0 ? rest.slice(0, eq) : rest).replace(/[[\]]/g, '').trim().replace(/^\.\.\./, '').split(/\s+/)[0] || '';
  const defM = /=\s*([^\]]+)\]?/.exec(rest);
  return { name, type, required: !optional, def: defM ? defM[1].trim() : null, desc };
}

module.exports = {
  SOURCE_EXTENSIONS, EXCLUDED_DIRS, GENERATED_MARKERS, GENERATED_HEADER_LINES,
  extOf, isSourceFile, toPosix, isInScopePath, loadIgnoredDirs, dirIgnored, listSourceFiles, isGenerated,
  blankCode, matchClose, lineStartOffsets, lineIndexAt, splitTopLevel, paramBindings,
  extractCallables, exportedNames, docBlockAbove, parseParamLine,
};
