#!/usr/bin/env node
/**
 * sps-validate.cjs — Independent SPS structural validator.
 *
 * Modes:
 *   --incremental [files...]  Validate every callable in the given files, or,
 *                             with no files, in every changed in-scope source
 *                             file reported by `git status` (staged, unstaged,
 *                             untracked, and renamed files).
 *   --full                    Validate every in-scope source file.
 *
 * Callable detection is shared with the repo-map generator
 * (lib/js-scan.cjs), so the inventory and the validator agree.
 *
 * Exit code 0 = compliant, 1 = violations found, 2 = usage/setup error.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const scan = require('../lib/js-scan.cjs');

const ROOT = path.resolve(__dirname, '..');
const REQUIRED_FIELDS = ['@sps', '@what', '@params', '@sideEffects'];
const SPS_ID_RE = /^[\w$][\w$.#-]*$/;

/**
 * @sps spsValidate.escapeRegExp
 * @what Escape a string for literal use inside a regular expression.
 * @params {string} s - Raw text.
 * @sideEffects none
 * @returns {string} Text with regex metacharacters escaped.
 */
function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * @sps spsValidate.spsIdOf
 * @what Extract the identifier from an SPS block's @sps value.
 * @params {{tags: Object<string, string[]>}} block - Parsed SPS block.
 * @sideEffects none
 * @returns {string} First token of the first @sps value ('' when absent).
 */
function spsIdOf(block) {
  const vals = block.tags['@sps'];
  return vals && vals[0] ? vals[0].split(/\s+/)[0] : '';
}

/**
 * @sps spsValidate.callableIssues
 * @what Check one callable's SPS block: presence, required fields and values, id format, parameter coverage, stale parameters, and @returns.
 * @params {object} c - Callable record from js-scan extractCallables.
 * @params {{tags: Object<string, string[]>}|null} block - Parsed SPS block above the callable, or null.
 * @sideEffects none
 * @returns {string[]} Human-readable issues (empty when compliant).
 */
function callableIssues(c, block) {
  if (!block) return ['missing SPS block'];
  const issues = [];
  for (const f of REQUIRED_FIELDS) {
    const vals = block.tags[f];
    if (!vals) issues.push(`missing required field ${f}`);
    else if (vals.every((v) => !v)) issues.push(`empty required field ${f}`);
  }
  const id = spsIdOf(block);
  if (id && !SPS_ID_RE.test(id)) issues.push(`malformed @sps id '${id}'`);

  const documented = (block.tags['@params'] || []).join(' ');
  const known = new Set();
  let destructured = false;
  for (const p of c.params) {
    if (p.destructured) destructured = true;
    for (const name of p.bound) {
      known.add(name);
      if (!new RegExp('(?:^|[^\\w$])' + escapeRegExp(name) + '(?![\\w$])').test(documented)) {
        issues.push(`@params does not document parameter '${name}'`);
      }
    }
  }
  if (!destructured) {
    for (const raw of block.tags['@params'] || []) {
      const p = scan.parseParamLine(raw);
      if (p && p.name && !known.has(p.name.split('.')[0])) issues.push(`@params documents unknown parameter '${p.name}'`);
    }
  }
  if (c.returnsValue && !block.tags['@returns']) issues.push('missing @returns (callable returns a value)');
  return issues;
}

/**
 * @sps spsValidate.validateFile
 * @what Validate every callable in a file against the SPS rules.
 * @params {string} relPath - Repository-relative file path (reported in violations).
 * @params {string} text - File contents.
 * @sideEffects none
 * @returns {Array<{file: string, line: number, callable: string, issue: string}>} Violations found.
 */
function validateFile(relPath, text) {
  const violations = [];
  const lines = text.split(/\r?\n/);
  for (const c of scan.extractCallables(text)) {
    for (const issue of callableIssues(c, scan.docBlockAbove(lines, c.line))) {
      violations.push({ file: relPath, line: c.line, callable: c.name, issue });
    }
  }
  return violations;
}

/**
 * @sps spsValidate.spsIds
 * @what List the SPS identifiers declared above the callables of a file.
 * @params {string} relPath - Repository-relative file path.
 * @params {string} text - File contents.
 * @sideEffects none
 * @returns {Array<{id: string, file: string, line: number, callable: string}>} One entry per callable with a non-empty @sps id.
 */
function spsIds(relPath, text) {
  const lines = text.split(/\r?\n/);
  const out = [];
  for (const c of scan.extractCallables(text)) {
    const block = scan.docBlockAbove(lines, c.line);
    const id = block ? spsIdOf(block) : '';
    if (id) out.push({ id, file: relPath, line: c.line, callable: c.name });
  }
  return out;
}

/**
 * @sps spsValidate.duplicateIdViolations
 * @what Report @sps identifiers declared more than once across the repository, for callables in the checked files.
 * @params {string} root - Repository root.
 * @params {Set<string>} checked - Repository-relative paths that were validated.
 * @sideEffects Reads every in-scope source file.
 * @returns {Array<{file: string, line: number, callable: string, issue: string}>} Violations for duplicate ids located in checked files.
 */
function duplicateIdViolations(root, checked) {
  const byId = new Map();
  for (const rel of scan.listSourceFiles(root)) {
    let text;
    try { text = fs.readFileSync(path.join(root, rel), 'utf8'); } catch { continue; }
    if (scan.isGenerated(text)) continue;
    for (const e of spsIds(rel, text)) {
      if (!byId.has(e.id)) byId.set(e.id, []);
      byId.get(e.id).push(e);
    }
  }
  const violations = [];
  for (const [id, entries] of byId) {
    if (entries.length < 2) continue;
    for (const e of entries) {
      if (!checked.has(e.file)) continue;
      const others = entries.filter((o) => o !== e).map((o) => `${o.file}:${o.line}`).join(', ');
      violations.push({ file: e.file, line: e.line, callable: e.callable, issue: `duplicate @sps id '${id}' (also at ${others})` });
    }
  }
  return violations;
}

/**
 * @sps spsValidate.changedFilesViaGit
 * @what List in-scope source files with uncommitted changes (staged, unstaged, untracked, renamed) via git.
 * @params {string} root - Repository root (may be a subdirectory of the git work tree).
 * @sideEffects Runs `git rev-parse` and `git status` as child processes; reads the filesystem.
 * @returns {string[]|null} Sorted root-relative posix paths of existing changed source files, or null when git or the repository is unavailable.
 */
function changedFilesViaGit(root) {
  const opts = { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024 };
  let top;
  let out;
  try {
    top = cp.execFileSync('git', ['rev-parse', '--show-toplevel'], opts).trim();
    out = cp.execFileSync('git', ['status', '--porcelain=v1', '-z', '--untracked-files=all'], opts);
  } catch {
    return null;
  }
  const entries = out.split('\0');
  const files = new Set();
  for (let k = 0; k < entries.length; k++) {
    const e = entries[k];
    if (e.length < 4) continue;
    files.add(e.slice(3));
    if (e[0] === 'R' || e[0] === 'C') k++; // the next entry is the rename/copy source
  }
  return [...files]
    .map((f) => scan.toPosix(path.relative(root, path.join(top, f))))
    .filter((f) => !f.startsWith('../') && scan.isInScopePath(f) && scan.isSourceFile(f) && fs.existsSync(path.join(root, f)))
    .sort();
}

/**
 * @sps spsValidate.resolveExplicit
 * @what Resolve explicit file arguments against the repository root and sort out missing or outside paths.
 * @params {string} root - Repository root.
 * @params {string[]} args - File arguments (relative to the root, or absolute).
 * @sideEffects Reads the filesystem (existence checks).
 * @returns {{targets: string[], missing: string[], outside: string[]}} Root-relative posix targets plus rejected arguments.
 */
function resolveExplicit(root, args) {
  const targets = [];
  const missing = [];
  const outside = [];
  for (const a of args) {
    const abs = path.resolve(root, a);
    const rel = scan.toPosix(path.relative(root, abs));
    if (!rel || rel.startsWith('../') || rel === '..' || path.isAbsolute(rel)) outside.push(a);
    else if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) missing.push(a);
    else targets.push(rel);
  }
  return { targets, missing, outside };
}

/**
 * @sps spsValidate.main
 * @what CLI entry: select mode, gather target files, validate, print results, and compute the exit code.
 * @params {string[]} argv - Command-line arguments after the script name.
 * @sideEffects Reads the filesystem; may run git; prints to stdout/stderr.
 * @returns {number} Exit code: 0 compliant, 1 violations, 2 usage/setup error (including missing or outside-repository file arguments).
 */
function main(argv) {
  const full = argv.includes('--full');
  const incremental = argv.includes('--incremental');
  const unknownFlags = argv.filter((a) => a.startsWith('--') && a !== '--full' && a !== '--incremental');
  const fileArgs = argv.filter((a) => !a.startsWith('--'));
  if (full === incremental || unknownFlags.length || (full && fileArgs.length)) {
    console.error('Usage: node scripts/sps-validate.cjs --incremental [files...] | --full');
    return 2;
  }
  const mode = full ? 'full' : 'incremental';

  let targets;
  if (full) {
    targets = scan.listSourceFiles(ROOT);
  } else if (fileArgs.length) {
    const r = resolveExplicit(ROOT, fileArgs);
    if (r.missing.length || r.outside.length) {
      for (const a of r.missing) console.error(`sps-validate: file not found: ${a}`);
      for (const a of r.outside) console.error(`sps-validate: file is outside the repository: ${a}`);
      return 2;
    }
    targets = r.targets;
  } else {
    targets = changedFilesViaGit(ROOT);
    if (targets === null) {
      console.error('Incremental mode: no files given and git status is unavailable. Pass files explicitly.');
      return 2;
    }
  }

  const violations = [];
  const checked = new Set();
  const generated = [];
  const ignored = [];
  for (const rel of targets) {
    if (!scan.isSourceFile(rel)) { ignored.push(rel); continue; }
    let text;
    try { text = fs.readFileSync(path.join(ROOT, rel), 'utf8'); } catch { ignored.push(rel); continue; }
    if (scan.isGenerated(text)) { generated.push(rel); continue; }
    checked.add(rel);
    violations.push(...validateFile(rel, text));
  }
  violations.push(...duplicateIdViolations(ROOT, checked));

  console.log(`sps-validate [${mode}]: checked ${checked.size} file(s), ${targets.length} candidate(s).`);
  if (generated.length) console.log(`  skipped as generated (header marker): ${generated.join(', ')}`);
  if (ignored.length) console.log(`  ignored (not a readable source file): ${ignored.join(', ')}`);
  if (!violations.length) {
    console.log('PASS: no SPS violations found.');
    return 0;
  }
  console.log(`FAIL: ${violations.length} violation(s):`);
  for (const v of violations) {
    console.log(`  ${v.file}:${v.line} [${v.callable}] ${v.issue}`);
  }
  return 1;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = { callableIssues, validateFile, spsIds, duplicateIdViolations, changedFilesViaGit, resolveExplicit };
