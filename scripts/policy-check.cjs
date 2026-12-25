#!/usr/bin/env node
/**
 * policy-check.cjs — Security & portability policy enforcement.
 *
 * Scans every text file in the repository (extensions matched
 * case-insensitively) for:
 *   (a) secret patterns,
 *   (b) absolute local paths (raw and JSON/JS-escaped),
 *   (c) network APIs used outside the egress chokepoint (lib/egress.cjs),
 *   (d) committed .env-style files with real values.
 *
 * There is no opt-out: generated-file markers do not exempt a file, and
 * no file is skipped wholesale. Secret and path patterns are imported from
 * lib/egress.cjs, the single source of truth.
 *
 * Exit code 0 = compliant, 1 = violations found, 2 = usage error.
 * See SECURITY.md for the binding policy.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { SECRET_PATTERNS, PATH_PATTERNS } = require('../lib/egress.cjs');
const { SOURCE_EXTENSIONS, EXCLUDED_DIRS, extOf, toPosix } = require('../lib/js-scan.cjs');

const ROOT = path.resolve(__dirname, '..');
const EGRESS_FILE = 'lib/egress.cjs';
// Directories governed by their own SECURITY.md sub-policy (FOUNDATION.MD D2/R6).
// Inside these, the global secret and path rules still apply; only the network
// rules are scoped out, because the sub-policy defines equivalent enforcement.
const SUB_POLICY_DIRS = ['apps/nexus'];

const TEXT_EXTENSIONS = new Set([
  ...SOURCE_EXTENSIONS, '.md', '.markdown', '.json', '.jsonc', '.yml', '.yaml',
  '.txt', '.toml', '.ini', '.cfg', '.conf', '.xml', '.html', '.css', '.sh',
  '.ps1', '.bat', '.cmd', '.env',
]);
const TEXT_FILENAMES = new Set([
  '.gitignore', '.gitattributes', '.npmrc', '.yarnrc', '.editorconfig', 'dockerfile', 'makefile',
]);

const NET_MODULES = 'https?|http2|net|dns|dgram|tls|undici|node-fetch|cross-fetch|isomorphic-fetch|axios|got|ws|request|superagent|needle|socket\\.io-client';
const CHILD_CALL = '\\b(?:exec|execSync|execFile|execFileSync|spawn|spawnSync|fork)\\s*\\(\\s*';
const NETWORK_PATTERNS = [
  { name: 'fetch call', re: /\bfetch\s*\(/ },
  {
    name: 'network module import',
    re: new RegExp(`(?:\\brequire\\s*\\(|\\bimport\\s*\\(|\\bfrom|\\bimport)\\s*['"\`](?:node:)?(?:${NET_MODULES})(?:/[^'"\`]*)?['"\`]`),
  },
  { name: 'WebSocket/XHR/EventSource/beacon', re: /\bnew\s+(?:WebSocket|EventSource)\b|\bXMLHttpRequest\b|\bsendBeacon\s*\(/ },
  { name: 'low-level network binding', re: /\bprocess\.binding\s*\(|\binternalBinding\s*\(/ },
  {
    name: 'network tool via child process',
    re: new RegExp(`${CHILD_CALL}['"\`][^'"\`]*\\b(?:curl|wget|ncat|nc|ssh|scp|sftp|ftp|telnet|rsync|Invoke-WebRequest|Invoke-RestMethod|iwr|irm|bitsadmin|certutil|Start-BitsTransfer)\\b`, 'i'),
  },
  {
    name: 'git network command via child process',
    re: new RegExp(`${CHILD_CALL}['"\`]git(?:\\.exe)?(?:['"\`]\\s*,\\s*\\[\\s*['"\`]|\\s+)(?:push|pull|fetch|clone|ls-remote|submodule|remote\\s+update)\\b`, 'i'),
  },
];

const ENV_FILE_RE = /^\.env(\..+)?$/i;
const ENV_TEMPLATE_RE = /\.(example|template|sample|dist)$/i;

// G10: apps/nexus sub-policy source rules (sub-policy §3.3 Phase 1 follow-up).
// The sub-policy directories are exempt from the GLOBAL network rules because
// their sub-policy defines equivalent enforcement — these rules are that
// enforcement: network module imports only inside the two API clients, those
// clients must route payloads through the egress chokepoint, every
// spawn-family call passes shell: false, and bare exec() is refused.
const NEXUS_DIR = 'apps/nexus/';
const NEXUS_NETWORK_ALLOWED = [
  'apps/nexus/src/core/openai-client.ts',
  'apps/nexus/src/core/anthropic-client.ts',
];

/**
 * @sps policyCheck.isTextFile
 * @what Tell whether a file name is a text file the policy applies to (extension or well-known name, case-insensitive).
 * @params {string} name - File base name.
 * @sideEffects none
 * @returns {boolean} True for scannable text files, including .env-style files.
 */
function isTextFile(name) {
  const lower = name.toLowerCase();
  return TEXT_EXTENSIONS.has(extOf(lower)) || TEXT_FILENAMES.has(lower) || ENV_FILE_RE.test(name);
}

/**
 * @sps policyCheck.listFiles
 * @what Recursively collect text files under a root, skipping excluded
 *       directories, symlinks, and nested git checkouts below the root (a
 *       directory holding its own .git entry, e.g. an agent worktree Nexus
 *       creates under apps/nexus/data/worktrees: its files are checked at
 *       their real paths when its branch is merged; here path-scoped rules
 *       would misfire on the copy). Owner decision 2026-12-11.
 * @params {string} root - Root that results are made relative to.
 * @params {string} dir - Directory currently being scanned.
 * @params {string[]} acc - Accumulator for root-relative posix paths.
 * @sideEffects Reads the filesystem; appends to acc.
 * @returns {string[]} The accumulator, sorted after the top-level call completes.
 */
function listFiles(root, dir, acc) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return acc; }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (!EXCLUDED_DIRS.has(e.name) && !fs.existsSync(path.join(full, '.git'))) listFiles(root, full, acc);
    } else if (e.isFile() && isTextFile(e.name)) {
      acc.push(toPosix(path.relative(root, full)));
    }
  }
  return dir === root ? acc.sort() : acc;
}

/**
 * @sps policyCheck.scanPatterns
 * @what Apply a pattern list to text and produce one finding per matching line and rule.
 * @params {string} rel - Repository-relative file path (reported in findings).
 * @params {string} text - File contents.
 * @params {ReadonlyArray<{name: string, re: RegExp}>} patterns - Rule list to apply.
 * @sideEffects none
 * @returns {Array<{file: string, line: number, rule: string, excerpt: string}>} Findings with 1-based line numbers.
 */
function scanPatterns(rel, text, patterns) {
  const findings = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    for (const p of patterns) {
      if (p.re.test(lines[i])) {
        findings.push({ file: rel, line: i + 1, rule: p.name, excerpt: lines[i].trim().slice(0, 100) });
      }
    }
  }
  return findings;
}

/**
 * @sps policyCheck.isSubPolicyFile
 * @what Tell whether a repository-relative path lives inside a declared sub-policy directory.
 * @params {string} rel - Repository-relative posix path.
 * @sideEffects none
 * @returns {boolean} True when the path is under one of SUB_POLICY_DIRS.
 */
function isSubPolicyFile(rel) {
  return SUB_POLICY_DIRS.some((d) => rel.startsWith(d + '/'));
}

/**
 * @sps policyCheck.checkNexusSourceRules
 * @what Enforce the apps/nexus sub-policy source rules (G10): network module
 *       imports only inside the two API clients; those clients must call
 *       assertSendable; every spawn/spawnSync/execFile call passes
 *       shell: false (scanned over a small line window for multi-line option
 *       objects); bare exec() calls are refused.
 * @params {string} rel - Repository-relative posix path.
 * @params {string} text - File contents.
 * @sideEffects none
 * @returns {Array<{file: string, line: number, rule: string, excerpt: string}>} Findings for this file (empty outside apps/nexus sources).
 */
function checkNexusSourceRules(rel, text) {
  if (!rel.startsWith(NEXUS_DIR) || !SOURCE_EXTENSIONS.has(extOf(rel))) return [];
  const findings = [];
  const lines = text.split(/\r?\n/);
  const netRe = new RegExp(`(?:\\brequire\\s*\\(|\\bimport\\s*\\(|\\bfrom|\\bimport)\\s*['"\`](?:node:)?(?:${NET_MODULES})(?:/[^'"\`]*)?['"\`]`);
  const allowed = NEXUS_NETWORK_ALLOWED.includes(rel);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (netRe.test(line) && !allowed) {
      findings.push({ file: rel, line: i + 1, rule: 'nexus: network module outside the API clients', excerpt: line.trim().slice(0, 100) });
    }
    // Bare exec() only: a preceding dot means RegExp.prototype.exec, which is
    // not a child-process call.
    if (/(?<![.\w])exec\s*\(/.test(line)) {
      findings.push({ file: rel, line: i + 1, rule: 'nexus: bare exec() call', excerpt: line.trim().slice(0, 100) });
    }
    if (/\b(?:spawn|spawnSync|execFile|execFileSync)\s*\(/.test(line)) {
      const window = lines.slice(i, i + 6).join(' ');
      if (!window.includes('shell: false')) {
        findings.push({ file: rel, line: i + 1, rule: 'nexus: spawn without shell: false', excerpt: line.trim().slice(0, 100) });
      }
    }
  }
  if (allowed && !text.includes('assertSendable')) {
    findings.push({ file: rel, line: 1, rule: 'nexus: API client missing the egress chokepoint call', excerpt: '' });
  }
  return findings;
}

/**
 * @sps policyCheck.scanFile
 * @what Apply every content rule that covers a file: secrets and absolute paths everywhere, network APIs in source files outside the egress chokepoint and outside sub-policy directories, plus the apps/nexus sub-policy source rules (G10) which apply inside sub-policy directories too.
 * @params {string} rel - Repository-relative posix path.
 * @params {string} text - File contents.
 * @sideEffects none
 * @returns {Array<{file: string, line: number, rule: string, excerpt: string}>} Findings for this file.
 */
function scanFile(rel, text) {
  const findings = [...scanPatterns(rel, text, SECRET_PATTERNS), ...scanPatterns(rel, text, PATH_PATTERNS)];
  if (SOURCE_EXTENSIONS.has(extOf(rel)) && rel !== EGRESS_FILE && !isSubPolicyFile(rel)) {
    findings.push(...scanPatterns(rel, text, NETWORK_PATTERNS));
  }
  findings.push(...checkNexusSourceRules(rel, text));
  return findings;
}

/**
 * @sps policyCheck.checkEnvFiles
 * @what Flag .env-style files containing real values and missing .gitignore coverage.
 * @params {string} root - Repository root.
 * @params {string[]} files - Root-relative candidate file list.
 * @params {Array<object>} findings - Accumulator to append violations to.
 * @sideEffects Reads .env-style files and .gitignore from the filesystem; appends to findings.
 * @returns {Array<object>} The same findings accumulator, extended with env-file violations.
 */
function checkEnvFiles(root, files, findings) {
  const envFiles = files.filter((f) => ENV_FILE_RE.test(path.posix.basename(f)) && !ENV_TEMPLATE_RE.test(f));
  if (!envFiles.length) return findings;
  let ignore = '';
  try { ignore = fs.readFileSync(path.join(root, '.gitignore'), 'utf8'); } catch { ignore = ''; }
  for (const f of envFiles) {
    let text = '';
    try { text = fs.readFileSync(path.join(root, f), 'utf8'); } catch { continue; }
    const hasValues = text.split(/\r?\n/).some((l) => /^[A-Za-z_][A-Za-z0-9_]*\s*=\s*\S+/.test(l));
    if (hasValues) findings.push({ file: f, line: 1, rule: 'env file with real values', excerpt: '' });
    if (!/^\.env\b/m.test(ignore)) findings.push({ file: f, line: 1, rule: '.env not covered by .gitignore', excerpt: '' });
  }
  return findings;
}

/**
 * @sps policyCheck.checkSubPolicies
 * @what Verify every declared sub-policy directory exists and contains its SECURITY.md.
 * @params {string} root - Repository root.
 * @sideEffects Reads the filesystem.
 * @returns {Array<{file: string, line: number, rule: string, excerpt: string}>} Findings for missing sub-policy files.
 */
function checkSubPolicies(root) {
  const findings = [];
  for (const dir of SUB_POLICY_DIRS) {
    let exists = false;
    try { exists = fs.statSync(path.join(root, dir)).isDirectory(); } catch { exists = false; }
    if (!exists) continue;
    let hasPolicy = false;
    try { hasPolicy = fs.statSync(path.join(root, dir, 'SECURITY.md')).isFile(); } catch { hasPolicy = false; }
    if (!hasPolicy) {
      findings.push({ file: dir + '/SECURITY.md', line: 1, rule: 'declared sub-policy directory missing SECURITY.md', excerpt: '' });
    }
  }
  return findings;
}

/**
 * @sps policyCheck.checkRepo
 * @what Run every policy rule over all text files under a root, including sub-policy completeness.
 * @params {string} root - Repository root to check.
 * @sideEffects Reads the filesystem.
 * @returns {{scanned: number, findings: Array<{file: string, line: number, rule: string, excerpt: string}>}} Number of files read and all violations.
 */
function checkRepo(root) {
  const files = listFiles(root, root, []);
  const findings = [];
  let scanned = 0;
  for (const rel of files) {
    let text;
    try { text = fs.readFileSync(path.join(root, rel), 'utf8'); } catch { continue; }
    scanned++;
    findings.push(...scanFile(rel, text));
  }
  checkEnvFiles(root, files, findings);
  findings.push(...checkSubPolicies(root));
  return { scanned, findings };
}

/**
 * @sps policyCheck.main
 * @what CLI entry: check the repository, print violations, and compute the exit code.
 * @params {string[]} argv - Command-line arguments after the script name (none are accepted).
 * @sideEffects Reads the filesystem; prints to stdout/stderr.
 * @returns {number} Exit code: 0 compliant, 1 violations, 2 usage error.
 */
function main(argv) {
  if (argv.length) {
    console.error('Usage: node scripts/policy-check.cjs');
    return 2;
  }
  const { scanned, findings } = checkRepo(ROOT);
  console.log(`policy-check: scanned ${scanned} text file(s).`);
  if (!findings.length) {
    console.log('PASS: no policy violations found.');
    return 0;
  }
  console.log(`FAIL: ${findings.length} violation(s):`);
  for (const v of findings) {
    console.log(`  ${v.file}:${v.line} [${v.rule}] ${v.excerpt}`);
  }
  return 1;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = { NETWORK_PATTERNS, SUB_POLICY_DIRS, isSubPolicyFile, isTextFile, listFiles, scanFile, checkNexusSourceRules, checkEnvFiles, checkSubPolicies, checkRepo };
