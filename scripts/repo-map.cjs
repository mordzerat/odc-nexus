#!/usr/bin/env node
/**
 * repo-map.cjs — Repository architecture & function inventory generator.
 *
 * Scans the repository, extracts callables (with their SPS blocks), imports,
 * classes, a heuristic call graph, and a dependency graph, then writes:
 *   - scripts/repo-map.json  (machine-readable inventory / source of truth)
 *   - REPO_MAP.md            (14-section architecture & inventory document)
 *
 * Callable detection is shared with the SPS validator (lib/js-scan.cjs).
 * Output is deterministic: it depends only on repository content, never on
 * the date, the checkout folder name, or the current branch.
 *
 * Sections containing judgment-based content are emitted between
 * CURATED markers; existing curated content is preserved on regeneration
 * (LF and CRLF checkouts alike).
 *
 * Usage:
 *   node scripts/repo-map.cjs           regenerate both outputs
 *   node scripts/repo-map.cjs --check   exit 1 if either output is stale
 */
'use strict';

const fs = require('fs');
const path = require('path');
const scan = require('../lib/js-scan.cjs');

const ROOT = path.resolve(__dirname, '..');
const JSON_REL = 'scripts/repo-map.json';
const MD_REL = 'REPO_MAP.md';
const LONG_FUNCTION_LINES = 80;
const CURATED_PLACEHOLDER = '_Not yet curated._';
const TOP_LEVEL = '(top level)';
const CONFIG_CANDIDATES = [
  'package.json', 'tsconfig.json', '.eslintrc.json', '.prettierrc',
  '.editorconfig', '.gitignore', '.gitattributes', 'README.md',
  'AGENTS.md', 'CLAUDE.md', 'SPS_STANDARD.md', 'SECURITY.md',
];

// --- Scanning ----------------------------------------------------------------
/**
 * @sps repoMap.firstTag
 * @what Return the first non-empty value of an SPS tag.
 * @params {{tags: Object<string, string[]>}} block - Parsed SPS block.
 * @params {string} tag - Tag name including '@'.
 * @sideEffects none
 * @returns {string|null} The first value, or null when the tag is absent or empty.
 */
function firstTag(block, tag) {
  const vals = block.tags[tag];
  return vals && vals[0] ? vals[0] : null;
}

/**
 * @sps repoMap.spsSummary
 * @what Convert a parsed SPS block into the inventory's SPS record.
 * @params {{tags: Object<string, string[]>}|null} block - Parsed SPS block, or null.
 * @sideEffects none
 * @returns {object|null} {id, what, params, sideEffects, returns, throws, pre, post, invariants, has}, or null without a block.
 */
function spsSummary(block) {
  if (!block) return null;
  return {
    id: firstTag(block, '@sps'),
    what: firstTag(block, '@what'),
    params: (block.tags['@params'] || []).map(scan.parseParamLine).filter(Boolean),
    sideEffects: firstTag(block, '@sideEffects'),
    returns: firstTag(block, '@returns'),
    throws: firstTag(block, '@throws'),
    pre: firstTag(block, '@pre'),
    post: firstTag(block, '@post'),
    invariants: firstTag(block, '@invariants'),
    has: {
      sps: !!firstTag(block, '@sps'),
      what: !!firstTag(block, '@what'),
      params: !!block.tags['@params'],
      sideEffects: !!firstTag(block, '@sideEffects'),
    },
  };
}

/**
 * @sps repoMap.extractImports
 * @what Extract module specifiers from require(), dynamic import(), and import/export-from statements in code (not comments or strings).
 * @params {string} text - File contents.
 * @params {string} masked - The same contents with comments and literal contents masked (js-scan blankCode).
 * @sideEffects none
 * @returns {string[]} Unique module specifiers referenced by the file, in order of appearance.
 */
function extractImports(text, masked) {
  const specs = [];
  const re = /\b(?:require|import)\s*\(\s*(['"`])|\b(?:from|import)\s+(['"])/g;
  let m;
  while ((m = re.exec(masked))) {
    const q = m[1] || m[2];
    const open = m.index + m[0].length - 1;
    const close = masked.indexOf(q, open + 1);
    if (close > open) specs.push(text.slice(open + 1, close));
  }
  return [...new Set(specs)];
}

/**
 * @sps repoMap.extractClasses
 * @what Detect class declarations by name in code.
 * @params {string} masked - Masked file contents.
 * @sideEffects none
 * @returns {string[]} Class names found in the file.
 */
function extractClasses(masked) {
  const names = [];
  const re = /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/gm;
  let m;
  while ((m = re.exec(masked))) names.push(m[1]);
  return names;
}

/**
 * @sps repoMap.detectEnvVars
 * @what Find process.env.X references in code.
 * @params {string} masked - Masked file contents.
 * @sideEffects none
 * @returns {string[]} Unique environment variable names referenced.
 */
function detectEnvVars(masked) {
  const names = new Set();
  const re = /process\.env\.([A-Za-z_][A-Za-z0-9_]*)/g;
  let m;
  while ((m = re.exec(masked))) names.add(m[1]);
  return [...names];
}

/**
 * @sps repoMap.fileRecord
 * @what Build the inventory record for one source file: callables with SPS, imports, classes, env vars, entry-point status.
 * @params {string} rel - Repository-relative posix path.
 * @params {string} text - File contents.
 * @sideEffects none
 * @returns {object} {file, generated, category, isEntry, imports, classes, envVars, callables, text, masked}; callables carry a unique key 'file:name' ('file:name@line' when a name repeats in the file).
 */
function fileRecord(rel, text) {
  const generated = scan.isGenerated(text);
  const masked = scan.blankCode(text);
  const lines = text.split(/\r?\n/);
  const exported = scan.exportedNames(masked);
  const raw = generated ? [] : scan.extractCallables(text);
  const counts = {};
  for (const c of raw) counts[c.name] = (counts[c.name] || 0) + 1;
  const callables = raw.map((c) => {
    const declLine = lines[c.line - 1] || '';
    return {
      name: c.name,
      key: counts[c.name] > 1 ? `${rel}:${c.name}@${c.line}` : `${rel}:${c.name}`,
      kind: c.kind,
      line: c.line,
      endLine: c.endLine,
      params: c.params.map((p) => p.name),
      exported: exported.has(c.name) || /^\s*(?:export\b|module\.exports\b|exports\.)/.test(declLine),
      sps: spsSummary(scan.docBlockAbove(lines, c.line)),
      declStart: c.declStart,
      sigOpen: c.sigOpen,
      bodyFrom: c.bodyFrom,
      end: c.end,
    };
  });
  return {
    file: rel,
    generated,
    category: generated ? 'generated' : (rel.startsWith('scripts/') ? 'tooling' : 'source'),
    isEntry: /\brequire\.main\s*===\s*module\b|^main\s*\(/m.test(masked),
    imports: extractImports(text, masked),
    classes: generated ? [] : extractClasses(masked),
    envVars: detectEnvVars(masked),
    callables,
    text,
    masked,
  };
}

/**
 * @sps repoMap.collectFiles
 * @what Read and parse every in-scope source file under a root.
 * @params {string} root - Repository root.
 * @sideEffects Reads the filesystem.
 * @returns {object[]} File records from fileRecord, sorted by path; unreadable files are skipped.
 */
function collectFiles(root) {
  const records = [];
  for (const rel of scan.listSourceFiles(root)) {
    let text;
    try { text = fs.readFileSync(path.join(root, rel), 'utf8'); } catch { continue; }
    records.push(fileRecord(rel, text));
  }
  return records;
}

// --- Graphs ------------------------------------------------------------------
/**
 * @sps repoMap.resolveInternal
 * @what Resolve a relative import specifier to a known repository file, if any.
 * @params {string} file - Importing file (repo-relative, posix separators).
 * @params {string} spec - Import specifier starting with '.'.
 * @params {Set<string>} fileSet - Set of known repo-relative source files.
 * @sideEffects none
 * @returns {string|null} Resolved repo-relative path (exact match first, then with extensions, then index files), or null.
 */
function resolveInternal(file, spec, fileSet) {
  const base = path.posix.join(path.posix.dirname(file), spec);
  const cands = [base, ...['.cjs', '.js', '.mjs', '.ts', '.cts', '.mts', '.tsx', '.jsx'].map((s) => base + s)];
  cands.push(base + '/index.js', base + '/index.cjs', base + '/index.ts');
  for (const c of cands) if (fileSet.has(c)) return c;
  return null;
}

/**
 * @sps repoMap.buildDependencyGraph
 * @what Build a per-file graph of internal and external import relationships.
 * @params {object[]} files - File records from collectFiles.
 * @sideEffects none
 * @returns {object} Map of file to {internal: string[], external: string[]}.
 */
function buildDependencyGraph(files) {
  const fileSet = new Set(files.map((f) => f.file));
  const graph = {};
  for (const f of files) {
    const internal = [];
    const external = [];
    for (const spec of f.imports) {
      if (spec.startsWith('.')) {
        const r = resolveInternal(f.file, spec, fileSet);
        if (r && r !== f.file) internal.push(r);
      } else {
        external.push(spec);
      }
    }
    graph[f.file] = { internal: [...new Set(internal)], external: [...new Set(external)] };
  }
  return graph;
}

/**
 * @sps repoMap.findCircularDeps
 * @what Detect circular import paths in a dependency graph via depth-first search.
 * @params {object} graph - Per-file {internal: [...]} adjacency map.
 * @sideEffects none
 * @returns {string[][]} Distinct cycles, each as a list of files.
 */
function findCircularDeps(graph) {
  const cycles = [];
  const seen = new Set();
  for (const n of Object.keys(graph)) visitDeps(graph, n, [], seen, cycles);
  return cycles;
}

/**
 * @sps repoMap.visitDeps
 * @what Depth-first walk of the dependency graph that records each distinct cycle once.
 * @params {object} graph - Per-file {internal: [...]} adjacency map.
 * @params {string} node - Current file in the walk.
 * @params {string[]} stack - Files on the current path.
 * @params {Set<string>} seen - Keys of cycles already recorded.
 * @params {string[][]} cycles - Accumulator of cycles.
 * @sideEffects Appends to cycles and seen.
 */
function visitDeps(graph, node, stack, seen, cycles) {
  if (stack.includes(node)) {
    const cyc = stack.slice(stack.indexOf(node)).concat(node);
    const key = [...cyc].sort().join('|');
    if (!seen.has(key)) { seen.add(key); cycles.push(cyc); }
    return;
  }
  for (const next of (graph[node] && graph[node].internal) || []) visitDeps(graph, next, stack.concat(node), seen, cycles);
}

/**
 * @sps repoMap.innermostCallable
 * @what Find the innermost callable whose body contains an offset.
 * @params {object[]} callables - Callable records of one file.
 * @params {number} idx - Character offset in the file.
 * @sideEffects none
 * @returns {object|null} The callable with the latest body start containing idx, or null at top level.
 */
function innermostCallable(callables, idx) {
  let best = null;
  for (const c of callables) {
    if (c.bodyFrom <= idx && idx < c.end && (!best || c.bodyFrom > best.bodyFrom)) best = c;
  }
  return best;
}

/**
 * @sps repoMap.isDeclarationSite
 * @what Tell whether a 'name(' occurrence is a declaration rather than a call.
 * @params {object} f - File record.
 * @params {string} name - Matched identifier.
 * @params {number} idx - Offset of the identifier.
 * @sideEffects none
 * @returns {boolean} True for a callable's own declaration or a named function expression.
 */
function isDeclarationSite(f, name, idx) {
  if (/\bfunction\s*\*?\s*$/.test(f.masked.slice(Math.max(0, idx - 16), idx))) return true;
  return f.callables.some((c) => c.name === name && c.declStart <= idx && c.sigOpen >= 0 && idx < c.sigOpen);
}

/**
 * @sps repoMap.buildCallGraph
 * @what Build heuristic call relationships: each 'name(' in code is attributed to the innermost enclosing callable and resolved to a same-file definition, else to definitions in internally imported files.
 * @params {object[]} files - File records from collectFiles.
 * @params {object} depGraph - Per-file dependency graph from buildDependencyGraph.
 * @sideEffects none
 * @returns {{calls: object, calledBy: object}} Caller key to sorted callee keys, and callee key to sorted caller keys; top-level code uses the key 'file:(top level)'.
 */
function buildCallGraph(files, depGraph) {
  const defs = new Map();
  for (const f of files) {
    const byName = new Map();
    for (const c of f.callables) {
      if (!byName.has(c.name)) byName.set(c.name, []);
      byName.get(c.name).push(c.key);
    }
    defs.set(f.file, byName);
  }
  const calls = {};
  const calledBy = {};
  for (const f of files) {
    for (const c of f.callables) calls[c.key] = new Set();
    const deps = (depGraph[f.file] && depGraph[f.file].internal) || [];
    const re = /([A-Za-z_$][\w$]*)\s*\(/g;
    let m;
    while ((m = re.exec(f.masked))) {
      const name = m[1];
      let targets = defs.get(f.file).get(name) || [];
      if (!targets.length) targets = deps.flatMap((d) => (defs.has(d) && defs.get(d).get(name)) || []);
      if (!targets.length || isDeclarationSite(f, name, m.index)) continue;
      const caller = innermostCallable(f.callables, m.index);
      const callerKey = caller ? caller.key : `${f.file}:${TOP_LEVEL}`;
      if (!calls[callerKey]) calls[callerKey] = new Set();
      for (const t of targets) {
        calls[callerKey].add(t);
        if (!calledBy[t]) calledBy[t] = new Set();
        calledBy[t].add(callerKey);
      }
    }
  }
  return { calls: sortedSetMap(calls), calledBy: sortedSetMap(calledBy) };
}

/**
 * @sps repoMap.sortedSetMap
 * @what Convert a map of Sets into a key-sorted map of sorted arrays, for deterministic output.
 * @params {Object<string, Set<string>>} o - Map of key to Set of strings.
 * @sideEffects none
 * @returns {Object<string, string[]>} Same entries with keys inserted in sorted order and values as sorted arrays.
 */
function sortedSetMap(o) {
  return Object.fromEntries(Object.keys(o).sort().map((k) => [k, [...o[k]].sort()]));
}

// --- Observations ------------------------------------------------------------
/**
 * @sps repoMap.detectObservations
 * @what Compute mechanical technical observations: duplicate names, long functions, SPS gaps, dependency hotspots.
 * @params {object[]} files - File records from collectFiles.
 * @params {object} depGraph - Per-file dependency graph from buildDependencyGraph.
 * @sideEffects none
 * @returns {{duplicates: object[], longFunctions: object[], spsGaps: object[], hotspots: object[]}} Observation lists.
 */
function detectObservations(files, depGraph) {
  // Null-prototype map: callable names like 'constructor' or 'toString'
  // must not collide with Object.prototype members.
  const byName = Object.create(null);
  const longFunctions = [];
  const spsGaps = [];
  for (const f of files) {
    for (const c of f.callables) {
      (byName[c.name] = byName[c.name] || []).push(f.file + ':' + c.line);
      const len = c.endLine - c.line + 1;
      if (len > LONG_FUNCTION_LINES) longFunctions.push({ file: f.file, name: c.name, line: c.line, lines: len });
      if (!c.sps || !c.sps.has.sps || !c.sps.has.what || !c.sps.has.params || !c.sps.has.sideEffects) {
        spsGaps.push({ file: f.file, name: c.name, line: c.line });
      }
    }
  }
  const duplicates = Object.keys(byName).sort().filter((n) => byName[n].length > 1)
    .map((name) => ({ name, where: byName[name] }));
  const inbound = {};
  for (const f of files) {
    for (const dep of (depGraph[f.file] && depGraph[f.file].internal) || []) {
      inbound[dep] = (inbound[dep] || 0) + 1;
    }
  }
  const hotspots = Object.entries(inbound)
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, 5)
    .map(([file, count]) => ({ file, inbound: count }));
  return { duplicates, longFunctions, spsGaps, hotspots };
}

// --- Environment ---------------------------------------------------------------
/**
 * @sps repoMap.detectConfigFiles
 * @what List known configuration/instruction files present at the repository root.
 * @params {string} root - Repository root.
 * @sideEffects Reads the filesystem.
 * @returns {string[]} Names of existing candidate files whose on-disk name matches exactly (case-sensitive on every OS).
 */
function detectConfigFiles(root) {
  let names;
  try { names = new Set(fs.readdirSync(root)); } catch { return []; }
  return CONFIG_CANDIDATES.filter((n) => names.has(n));
}

/**
 * @sps repoMap.loadPackageJson
 * @what Read package.json if present for dependency and metadata reporting.
 * @params {string} root - Repository root.
 * @sideEffects Reads the filesystem.
 * @returns {object|null} Parsed package.json, or null when absent/unreadable.
 */
function loadPackageJson(root) {
  try { return JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')); } catch { return null; }
}

/**
 * @sps repoMap.isTreeDir
 * @what Tell whether a directory entry belongs in the directory tree (not excluded, not a dot directory).
 * @params {fs.Dirent} e - Directory entry.
 * @sideEffects none
 * @returns {boolean} True for directories shown in the tree.
 */
function isTreeDir(e) {
  return e.isDirectory() && !scan.EXCLUDED_DIRS.has(e.name) && !e.name.startsWith('.');
}

/** Directories git ignores (runtime state): no part of the repository. */
const IGNORED_DIRS = scan.loadIgnoredDirs(ROOT);

/**
 * @sps repoMap.countFiles
 * @what Recursively count files under a directory, skipping excluded, dot, and
 *       gitignored directories (runtime state never counts as repo content).
 * @params {string} dir - Directory to count.
 * @params {string} [rel] - Relative path of dir from the repo root ('' at root).
 * @sideEffects Reads the filesystem.
 * @returns {number} Number of files found.
 */
function countFiles(dir, rel) {
  let n = 0;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return 0; }
  for (const e of entries) {
    if (e.isFile()) n++;
    else if (isTreeDir(e)) {
      const childRel = rel ? rel + '/' + e.name : e.name;
      if (!scan.dirIgnored(IGNORED_DIRS, childRel)) n += countFiles(path.join(dir, e.name), childRel);
    }
  }
  return n;
}

/**
 * @sps repoMap.walkTree
 * @what Render indented tree lines for the non-excluded, non-gitignored
 *       subdirectories of a directory, sorted by name. Empty ones are left out:
 *       git does not know them, so they differ from one checkout to the next.
 * @params {string} dir - Directory to render.
 * @params {string} prefix - Indentation prefix for this depth.
 * @params {string} [rel] - Relative path of dir from the repo root ('' at root).
 * @sideEffects Reads the filesystem.
 * @returns {string[]} Tree lines with per-directory file counts.
 */
function walkTree(dir, prefix, rel) {
  const out = [];
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  const dirs = entries.filter(isTreeDir).map((e) => ({ name: e.name, full: path.join(dir, e.name), rel: rel ? rel + '/' + e.name : e.name }))
    .filter((d) => !scan.dirIgnored(IGNORED_DIRS, d.rel)).map((d) => ({ ...d, files: countFiles(d.full, d.rel) }))
    .filter((d) => d.files > 0).sort((a, b) => (a.name < b.name ? -1 : 1));
  dirs.forEach((d, idx) => {
    const last = idx === dirs.length - 1;
    out.push(`${prefix}${last ? '└── ' : '├── '}${d.name}/ (${d.files} files)`);
    out.push(...walkTree(d.full, prefix + (last ? '    ' : '│   '), d.rel));
  });
  return out;
}

/**
 * @sps repoMap.buildDirectoryTree
 * @what Build the directory tree shown in section 2.
 * @params {string} root - Repository root.
 * @sideEffects Reads the filesystem.
 * @returns {string[]} Markdown lines describing the tree.
 */
function buildDirectoryTree(root) {
  return ['. (root)', ...walkTree(root, '    ', '')];
}

// --- Curation ------------------------------------------------------------------
/**
 * @sps repoMap.loadCurated
 * @what Load existing curated section content between CURATED markers from REPO_MAP.md (LF or CRLF line endings).
 * @params {string} mdPath - Path to the existing REPO_MAP.md.
 * @sideEffects Reads the filesystem.
 * @returns {object} Map of curated-key to preserved content with LF line endings (placeholders excluded).
 */
function loadCurated(mdPath) {
  const map = {};
  let text = '';
  try { text = fs.readFileSync(mdPath, 'utf8'); } catch { return map; }
  text = text.replace(/\r\n/g, '\n');
  const re = /<!-- CURATED:([\w-]+) -->\n([\s\S]*?)\n<!-- CURATED:\1 END -->/g;
  let m;
  while ((m = re.exec(text))) {
    const content = m[2].trim();
    if (content && content !== CURATED_PLACEHOLDER) map[m[1]] = content;
  }
  return map;
}

/**
 * @sps repoMap.renderCurated
 * @what Render one curated section, preserving prior content or emitting the placeholder.
 * @params {string} key - Curated section key.
 * @params {object} curated - Map of preserved curated content from loadCurated.
 * @sideEffects none
 * @returns {string[]} Markdown lines for the marked section.
 */
function renderCurated(key, curated) {
  const content = curated[key] || CURATED_PLACEHOLDER;
  return [`<!-- CURATED:${key} -->`, content, `<!-- CURATED:${key} END -->`];
}

/**
 * @sps repoMap.parseCuratedList
 * @what Parse curated 'file-purposes'-style content lines into a map.
 * @params {object} curated - Map of preserved curated content.
 * @params {string} key - Curated key holding '- path: purpose' lines.
 * @sideEffects none
 * @returns {object} Map of path to purpose text.
 */
function parseCuratedList(curated, key) {
  const map = {};
  for (const line of (curated[key] || '').split('\n')) {
    const m = /^-\s*(\S+):\s*(.+)$/.exec(line.trim());
    if (m) map[m[1]] = m[2];
  }
  return map;
}

// --- Section renderers -----------------------------------------------------------
// @sps repoMap.trunc
// @what Truncate a string to n characters, appending an ellipsis when cut.
// @params {string} s - Input string (may be null).
// @params {number} n - Maximum output length.
// @sideEffects none
// @returns {string} Truncated or original string ('' for null input).
const trunc = (s, n) => (s && s.length > n ? s.slice(0, n - 1) + '…' : s || '');
// @sps repoMap.cell
// @what Escape pipe characters so a value is safe inside a Markdown table cell.
// @params {*} s - Value to stringify and escape.
// @sideEffects none
// @returns {string} Escaped cell text ('' for null/undefined).
const cell = (s) => String(s == null ? '' : s).replace(/\|/g, '\\|');
// @sps repoMap.code
// @what Wrap a value in Markdown inline-code backticks.
// @params {string} s - Text to wrap.
// @sideEffects none
// @returns {string} The text surrounded by backticks.
const code = (s) => '`' + s + '`';

/**
 * @sps repoMap.renderOverview
 * @what Render section 1: repository overview (mechanical fields plus curated purpose).
 * @params {object} doc - Full inventory document.
 * @params {object} curated - Preserved curated content map.
 * @sideEffects none
 * @returns {string[]} Markdown lines for section 1.
 */
function renderOverview(doc, curated) {
  const exts = [...new Set(doc.files.map((f) => path.extname(f.file)))].sort();
  const deps = doc.packageJson ? Object.keys(doc.packageJson.dependencies || {}) : [];
  return [
    '## 1. Repository Overview', '',
    `- **Project purpose:**`, ...renderCurated('purpose', curated),
    `- **Primary language(s):** ${exts.join(', ') || 'none detected'}`,
    `- **Frameworks and technologies:** ${deps.length ? deps.join(', ') : 'none declared'}`,
    `- **Repository root:** \`${doc.root}\` (path intentionally not disclosed — SECURITY.md §3)`,
    `- **Files scanned:** ${doc.totals.filesScanned}`,
    `- **Directories excluded:** ${doc.config.excludedDirs.join(', ')}`,
    `- **Total functions discovered:** ${doc.totals.callables}`, '',
  ];
}

/**
 * @sps repoMap.renderStructure
 * @what Render section 2: directory tree, curated structure notes, config files, entry points.
 * @params {object} doc - Full inventory document.
 * @params {object} curated - Preserved curated content map.
 * @sideEffects none
 * @returns {string[]} Markdown lines for section 2.
 */
function renderStructure(doc, curated) {
  const out = ['## 2. Repository Structure', '', '### Directory tree', '', '```'];
  out.push(...doc.dirTree);
  out.push('```', '', '### Directory descriptions', '');
  out.push(...renderCurated('structure-notes', curated));
  out.push('', '### Key configuration files', '');
  out.push(...(doc.configFiles.length ? doc.configFiles.map((c) => `- ${code(c)}`) : ['- none detected']));
  out.push('', '### Entry points', '');
  const entries = doc.files.filter((f) => f.isEntry).map((f) => `- ${code(f.file)}`);
  out.push(...(entries.length ? entries : ['- none detected']));
  out.push('', '### Build and deployment locations', '');
  out.push(...renderCurated('build-deploy', curated), '');
  return out;
}

/**
 * @sps repoMap.renderArchitecture
 * @what Render section 3: architectural overview (entirely curated).
 * @params {object} doc - Full inventory document.
 * @params {object} curated - Preserved curated content map.
 * @sideEffects none
 * @returns {string[]} Markdown lines for section 3.
 */
function renderArchitecture(doc, curated) {
  return [
    '## 3. Architectural Overview', '',
    '_Covers application architecture, major components, responsibilities, data flow, execution flow, and external integrations._', '',
    ...renderCurated('architecture', curated), '',
  ];
}

/**
 * @sps repoMap.renderFileInventory
 * @what Render section 4: file inventory table with purposes from the curated file-purposes list.
 * @params {object} doc - Full inventory document.
 * @params {object} curated - Preserved curated content map.
 * @sideEffects none
 * @returns {string[]} Markdown lines for section 4.
 */
function renderFileInventory(doc, curated) {
  const purposes = parseCuratedList(curated, 'file-purposes');
  const out = [
    '## 4. File Inventory', '',
    '| File | Purpose | Category | Dependencies (internal) |',
    '|---|---|---|---|',
  ];
  for (const f of doc.files) {
    const deps = ((doc.depGraph[f.file] || {}).internal || []).join(', ') || '—';
    out.push(`| ${cell(f.file)} | ${cell(purposes[f.file] || '_not curated_')} | ${f.category} | ${cell(deps)} |`);
  }
  if (!doc.files.length) out.push('| _(none)_ | | | |');
  out.push('', '### Curated purposes (source of truth)', '', '_Lines of the form `- path: purpose`._', '');
  out.push(...renderCurated('file-purposes', curated), '');
  return out;
}

/**
 * @sps repoMap.renderFunctionInventory
 * @what Render section 5: flat function inventory table with SPS-derived descriptions.
 * @params {object} doc - Full inventory document.
 * @params {object} curated - Preserved curated content map.
 * @sideEffects none
 * @returns {string[]} Markdown lines for section 5.
 */
function renderFunctionInventory(doc, curated) {
  const out = [
    '## 5. Function Inventory', '',
    '| File | Function | Kind | Line | Description |',
    '|---|---|---|---|---|',
  ];
  for (const f of doc.files) {
    for (const c of f.callables) {
      const desc = (c.sps && c.sps.what) ? trunc(c.sps.what, 70) : '_no SPS_';
      out.push(`| ${cell(f.file)} | ${cell(c.name)} | ${c.kind} | ${c.line} | ${cell(desc)} |`);
    }
  }
  if (!doc.totals.callables) out.push('| _(none)_ | | | | |');
  out.push('');
  return out;
}

/**
 * @sps repoMap.renderFunctionReference
 * @what Render section 6: per-function reference built from SPS blocks plus heuristic call relationships; headings include the file so they stay unique.
 * @params {object} doc - Full inventory document.
 * @params {object} curated - Preserved curated content map.
 * @sideEffects none
 * @returns {string[]} Markdown lines for section 6.
 */
function renderFunctionReference(doc, curated) {
  const out = ['## 6. Function Reference', ''];
  for (const f of doc.files) {
    for (const c of f.callables) {
      const s = c.sps;
      out.push(`### ${c.name} — ${f.file}`, '');
      out.push(`- **File:** ${code(f.file)}`, `- **Line:** ${c.line}`, `- **Kind:** ${c.kind}`);
      out.push(`- **Description:** ${s && s.what ? s.what : '_no SPS_'}`);
      out.push('- **Parameters:**');
      if (s && s.params && s.params.length) {
        for (const p of s.params) {
          out.push(`  - ${code(p.name)}${p.type ? ` (${p.type})` : ''} — ${p.required ? 'required' : 'optional'}${p.def ? `, default ${code(p.def)}` : ''}${p.desc ? `: ${p.desc}` : ''}`);
        }
      } else {
        out.push('  - none');
      }
      if (s && s.returns) out.push(`- **Return:** ${s.returns}`);
      if (s && s.sideEffects) out.push(`- **Side effects:** ${s.sideEffects}`);
      if (s && s.throws) out.push(`- **Exceptions:** ${s.throws}`);
      const calls = doc.callGraph[c.key] || [];
      const calledBy = doc.calledBy[c.key] || [];
      out.push(`- **Calls (heuristic):** ${calls.length ? calls.map(code).join(', ') : '—'}`);
      out.push(`- **Called by (heuristic):** ${calledBy.length ? calledBy.map(code).join(', ') : '—'}`);
      out.push('');
    }
  }
  if (!doc.totals.callables) out.push('_No in-scope functions._', '');
  return out;
}

/**
 * @sps repoMap.renderClassModule
 * @what Render section 7: classes, exported members, and module responsibilities.
 * @params {object} doc - Full inventory document.
 * @params {object} curated - Preserved curated content map.
 * @sideEffects none
 * @returns {string[]} Markdown lines for section 7.
 */
function renderClassModule(doc, curated) {
  const out = ['## 7. Class & Module Inventory', ''];
  const classes = doc.files.flatMap((f) => f.classes.map((c) => ({ file: f.file, name: c })));
  if (classes.length) {
    out.push('| Class | File |', '|---|---|');
    for (const c of classes) out.push(`| ${cell(c.name)} | ${cell(c.file)} |`);
  } else {
    out.push('_No classes detected._');
  }
  out.push('', '### Exported members', '');
  let any = false;
  for (const f of doc.files) {
    const ex = f.callables.filter((c) => c.exported).map((c) => c.name);
    if (ex.length) { out.push(`- ${code(f.file)}: ${ex.map(code).join(', ')}`); any = true; }
  }
  if (!any) out.push('- none');
  out.push('', '### Module responsibilities', '');
  out.push(...renderCurated('module-responsibilities', curated), '');
  return out;
}

/**
 * @sps repoMap.renderDependencies
 * @what Render section 8: dependency edges, call relationships, external packages, cycles, hotspots.
 * @params {object} doc - Full inventory document.
 * @params {object} curated - Preserved curated content map.
 * @sideEffects none
 * @returns {string[]} Markdown lines for section 8.
 */
function renderDependencies(doc, curated) {
  const out = ['## 8. Dependencies & Relationships', '', '### Internal module dependencies', ''];
  let any = false;
  for (const f of doc.files) {
    const internal = (doc.depGraph[f.file] || {}).internal || [];
    if (internal.length) { out.push(`- ${code(f.file)} → ${internal.map(code).join(', ')}`); any = true; }
  }
  if (!any) out.push('- none');
  out.push('', '### External package dependencies', '');
  const externals = [...new Set(doc.files.flatMap((f) => (doc.depGraph[f.file] || {}).external || []))].sort();
  out.push(...(externals.length ? externals.map((x) => `- ${code(x)}`) : ['- none']));
  out.push('', '### Function call relationships', '', '_Heuristic (name-reference matching within each function body) — not exact. See section 13._', '');
  let anyCall = false;
  for (const [key, targets] of Object.entries(doc.callGraph)) {
    if (targets.length) { out.push(`- ${code(key)} → ${targets.map(code).join(', ')}`); anyCall = true; }
  }
  if (!anyCall) out.push('- none');
  out.push('', '### Circular dependencies', '');
  out.push(...(doc.cycles.length ? doc.cycles.map((c) => '- ' + c.join(' → ')) : ['- none detected']));
  out.push('', '### Dependency hotspots', '');
  out.push(...(doc.observations.hotspots.length
    ? doc.observations.hotspots.map((h) => `- ${code(h.file)} (${h.inbound} inbound)`)
    : ['- none']));
  out.push('');
  return out;
}

/**
 * @sps repoMap.renderEntryPoints
 * @what Render section 9: entry points, scripts, and curated startup/execution flows.
 * @params {object} doc - Full inventory document.
 * @params {object} curated - Preserved curated content map.
 * @sideEffects none
 * @returns {string[]} Markdown lines for section 9.
 */
function renderEntryPoints(doc, curated) {
  const out = ['## 9. Entry Points & Execution Flows', '', '### Application entry points', ''];
  const entries = doc.files.filter((f) => f.isEntry).map((f) => `- ${code(f.file)}`);
  out.push(...(entries.length ? entries : ['- none detected']));
  out.push('', '### Scripts / CLI commands', '');
  out.push('- `node scripts/repo-map.cjs` — regenerate this document and the JSON inventory.');
  out.push('- `node scripts/repo-map.cjs --check` — fail if this document or the JSON inventory is stale.');
  out.push('- `node scripts/sps-validate.cjs --full` — full SPS validation.');
  out.push('- `node scripts/sps-validate.cjs --incremental [files...]` — incremental SPS validation.');
  out.push('- `node scripts/policy-check.cjs` — security & portability policy check.');
  out.push('', '### Startup sequence and main execution paths', '');
  out.push(...renderCurated('execution-flows', curated), '');
  return out;
}

/**
 * @sps repoMap.renderConfig
 * @what Render section 10: configuration files, environment variables, curated runtime notes.
 * @params {object} doc - Full inventory document.
 * @params {object} curated - Preserved curated content map.
 * @sideEffects none
 * @returns {string[]} Markdown lines for section 10.
 */
function renderConfig(doc, curated) {
  const env = [...new Set(doc.files.flatMap((f) => f.envVars))].sort();
  return [
    '## 10. Configuration & Environment', '',
    '### Configuration files', '',
    ...(doc.configFiles.length ? doc.configFiles.map((c) => `- ${code(c)}`) : ['- none detected']),
    '', '### Environment variables referenced in source', '',
    ...(env.length ? env.map((v) => `- ${code(v)}`) : ['- none']),
    '', '### Runtime settings, feature flags, required external services', '',
    ...renderCurated('config-notes', curated), '',
  ];
}

/**
 * @sps repoMap.renderExcluded
 * @what Render section 11: excluded directories, generated patterns, and detection rules.
 * @params {object} doc - Full inventory document.
 * @params {object} curated - Preserved curated content map.
 * @sideEffects none
 * @returns {string[]} Markdown lines for section 11.
 */
function renderExcluded(doc, curated) {
  return [
    '## 11. Generated & Excluded Files', '',
    '### Excluded directories', '',
    `- ${doc.config.excludedDirs.join(', ')} (plus every directory whose name starts with \`.\` or that the root \`.gitignore\` names)`,
    '', '### Generated file detection', '',
    `- A file counts as generated only when one of ${doc.config.generatedMarkers.map(code).join(', ')} appears in a comment line within its first ${doc.config.generatedHeaderLines} lines.`,
    '- Generated files are listed but contribute no callables, and are skipped by the SPS validator.',
    '- Generated files are **not** exempt from `scripts/policy-check.cjs`.',
    '', '### Additional exclusions', '',
    ...renderCurated('exclusion-notes', curated), '',
  ];
}

/**
 * @sps repoMap.renderObservations
 * @what Render section 12: mechanical observations plus curated architectural concerns.
 * @params {object} doc - Full inventory document.
 * @params {object} curated - Preserved curated content map.
 * @sideEffects none
 * @returns {string[]} Markdown lines for section 12.
 */
function renderObservations(doc, curated) {
  const o = doc.observations;
  const out = ['## 12. Technical Observations', '', '### Mechanical findings', ''];
  out.push(`- **SPS gaps:** ${o.spsGaps.length ? o.spsGaps.map((g) => code(`${g.file}:${g.line} ${g.name}`)).join(', ') : 'none'}`);
  out.push(`- **Duplicate function names across files:** ${o.duplicates.length ? o.duplicates.map((d) => `${code(d.name)} (${d.where.join(', ')})`).join('; ') : 'none'}`);
  out.push(`- **Long functions (>${LONG_FUNCTION_LINES} lines):** ${o.longFunctions.length ? o.longFunctions.map((l) => `${code(`${l.file}:${l.line} ${l.name}`)} (~${l.lines} lines)`).join(', ') : 'none'}`);
  out.push('- **Missing documentation:** see SPS gaps above and `node scripts/sps-validate.cjs --full`.');
  out.push('', '### Potential architectural issues', '');
  out.push(...renderCurated('architectural-concerns', curated), '');
  return out;
}

/**
 * @sps repoMap.renderCoverage
 * @what Render section 13: scan coverage and static-analysis limitations.
 * @params {object} doc - Full inventory document.
 * @params {object} curated - Preserved curated content map.
 * @sideEffects none
 * @returns {string[]} Markdown lines for section 13.
 */
function renderCoverage(doc, curated) {
  const skipped = doc.files.filter((f) => f.generated).map((f) => f.file);
  return [
    '## 13. Coverage & Limitations', '',
    `- Files successfully scanned: **${doc.totals.filesScanned}**`,
    `- Files skipped as generated: ${skipped.length ? skipped.map(code).join(', ') : 'none'}`,
    `- Functions successfully identified: **${doc.totals.callables}**`,
    '', '### Extraction limitations', '',
    '- Declaration detection is lexer-assisted regex (comments and string, template, and regex literals are masked first), not a full parser; unusual formatting or higher-order wrappers may be missed.',
    '- Detected shapes: function declarations and expressions, generators, arrow functions (including single-parameter and multi-line signatures), object and class methods, class fields, and `module.exports`/`exports` assignments.',
    '- The call graph is heuristic: each `name(` in code is attributed to the innermost enclosing callable and resolved to a same-file definition, else to definitions in internally imported files. Method calls on other objects with the same name are conflated.',
    '- TypeScript support is partial: interface and type-literal members are skipped; overload signatures without bodies are not inventoried.',
    '', '### Curated notes on coverage', '',
    ...renderCurated('coverage-notes', curated), '',
  ];
}

/**
 * @sps repoMap.renderMaintenance
 * @what Render section 14: regeneration, validation, and CI maintenance guidance.
 * @params {object} doc - Full inventory document.
 * @params {object} curated - Preserved curated content map.
 * @sideEffects none
 * @returns {string[]} Markdown lines for section 14.
 */
function renderMaintenance(doc, curated) {
  return [
    '## 14. Maintenance & Regeneration', '',
    '- **Generator script:** `scripts/repo-map.cjs`',
    '- **Regenerate:** `node scripts/repo-map.cjs` (after adding, moving, removing, or changing functions)',
    '- **Freshness check:** `node scripts/repo-map.cjs --check` (CI; exits 1 when stale)',
    '- **Validate:** `node scripts/sps-validate.cjs --full` (CI/release) or `--incremental` (per change)',
    '- **Machine-readable inventory:** `scripts/repo-map.json`',
    '- **Curated content:** edit only between `CURATED` markers; it survives regeneration.',
    '- **Determinism:** output depends only on repository content (no dates, folder names, or branch names).',
    '',
  ];
}

/**
 * @sps repoMap.renderAll
 * @what Assemble the full 14-section REPO_MAP.md document from section renderers.
 * @params {object} doc - Full inventory document.
 * @params {object} curated - Preserved curated content map.
 * @sideEffects none
 * @returns {string} Complete REPO_MAP.md content.
 */
function renderAll(doc, curated) {
  const head = [
    '# REPO_MAP — Repository Architecture & Function Inventory', '',
    '**Generator:** `scripts/repo-map.cjs` (regenerate after code changes; verify with `--check`)', '', '---', '',
  ];
  const sections = [
    renderOverview, renderStructure, renderArchitecture, renderFileInventory,
    renderFunctionInventory, renderFunctionReference, renderClassModule,
    renderDependencies, renderEntryPoints, renderConfig, renderExcluded,
    renderObservations, renderCoverage, renderMaintenance,
  ].map((fn) => fn(doc, curated)).flat();
  return [...head, ...sections, '---', '', '_End of REPO_MAP. Regenerate with `node scripts/repo-map.cjs`._', ''].join('\n');
}

// --- Main --------------------------------------------------------------------
/**
 * @sps repoMap.publicCallable
 * @what Strip scanner-internal offsets from a callable record for the JSON inventory.
 * @params {object} c - Callable record from fileRecord.
 * @sideEffects none
 * @returns {object} {name, key, kind, line, endLine, params, exported, sps}.
 */
function publicCallable(c) {
  return { name: c.name, key: c.key, kind: c.kind, line: c.line, endLine: c.endLine, params: c.params, exported: c.exported, sps: c.sps };
}

/**
 * @sps repoMap.buildDocument
 * @what Scan a repository and build the complete inventory document.
 * @params {string} root - Repository root.
 * @sideEffects Reads the filesystem.
 * @returns {object} Inventory document; identical for identical repository content.
 */
function buildDocument(root) {
  const files = collectFiles(root);
  const depGraph = buildDependencyGraph(files);
  const { calls, calledBy } = buildCallGraph(files, depGraph);
  return {
    root: '.',
    generator: 'scripts/repo-map.cjs',
    packageJson: loadPackageJson(root),
    configFiles: detectConfigFiles(root),
    config: {
      sourceExtensions: [...scan.SOURCE_EXTENSIONS],
      excludedDirs: [...scan.EXCLUDED_DIRS],
      generatedMarkers: scan.GENERATED_MARKERS,
      generatedHeaderLines: scan.GENERATED_HEADER_LINES,
    },
    totals: {
      filesScanned: files.length,
      callables: files.reduce((n, f) => n + f.callables.length, 0),
      classes: files.reduce((n, f) => n + f.classes.length, 0),
    },
    dirTree: buildDirectoryTree(root),
    files: files.map((f) => ({
      file: f.file, generated: f.generated, category: f.category, isEntry: f.isEntry,
      imports: f.imports, classes: f.classes, envVars: f.envVars,
      callables: f.callables.map(publicCallable),
    })),
    depGraph,
    cycles: findCircularDeps(depGraph),
    callGraph: calls,
    calledBy,
    observations: detectObservations(files, depGraph),
  };
}

/**
 * @sps repoMap.renderOutputs
 * @what Produce the JSON and Markdown outputs for a repository, preserving curated content from its existing REPO_MAP.md.
 * @params {string} root - Repository root.
 * @sideEffects Reads the filesystem.
 * @returns {{json: string, md: string, curatedCount: number, doc: object}} Output texts (LF line endings), the number of curated sections preserved, and the document.
 */
function renderOutputs(root) {
  const curated = loadCurated(path.join(root, MD_REL));
  const doc = buildDocument(root);
  return {
    json: JSON.stringify(doc, null, 2) + '\n',
    md: renderAll(doc, curated),
    curatedCount: Object.keys(curated).length,
    doc,
  };
}

/**
 * @sps repoMap.isStale
 * @what Compare an expected output with the file on disk, ignoring CRLF/LF differences.
 * @params {string} file - Absolute path of the output file.
 * @params {string} expected - Expected content.
 * @sideEffects Reads the filesystem.
 * @returns {boolean} True when the file is missing or differs.
 */
function isStale(file, expected) {
  let actual;
  try { actual = fs.readFileSync(file, 'utf8'); } catch { return true; }
  return actual.replace(/\r\n/g, '\n') !== expected;
}

/**
 * @sps repoMap.main
 * @what CLI entry: regenerate scripts/repo-map.json and REPO_MAP.md, or with --check report whether they are stale.
 * @params {string[]} argv - Command-line arguments after the script name.
 * @sideEffects Reads the filesystem; writes scripts/repo-map.json and REPO_MAP.md unless --check; prints to stdout/stderr.
 * @returns {number} Exit code: 0 success/fresh, 1 stale (--check), 2 usage error.
 */
function main(argv) {
  const check = argv.includes('--check');
  if (argv.some((a) => a !== '--check')) {
    console.error('Usage: node scripts/repo-map.cjs [--check]');
    return 2;
  }
  const out = renderOutputs(ROOT);
  const jsonPath = path.join(ROOT, JSON_REL);
  const mdPath = path.join(ROOT, MD_REL);
  if (check) {
    const stale = [[JSON_REL, jsonPath, out.json], [MD_REL, mdPath, out.md]]
      .filter(([, file, text]) => isStale(file, text)).map(([rel]) => rel);
    if (stale.length) {
      console.log(`repo-map --check: STALE: ${stale.join(', ')}. Run: node scripts/repo-map.cjs`);
      return 1;
    }
    console.log('repo-map --check: up to date.');
    return 0;
  }
  fs.writeFileSync(jsonPath, out.json, 'utf8');
  fs.writeFileSync(mdPath, out.md, 'utf8');
  console.log(`repo-map: ${out.doc.totals.filesScanned} file(s), ${out.doc.totals.callables} in-scope callable(s).`);
  console.log(`Wrote ${JSON_REL} and ${MD_REL} (${out.curatedCount} curated section(s) preserved).`);
  return 0;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = {
  fileRecord, extractImports, resolveInternal, buildDependencyGraph, findCircularDeps,
  buildCallGraph, loadCurated, renderAll, buildDocument, renderOutputs,
};
