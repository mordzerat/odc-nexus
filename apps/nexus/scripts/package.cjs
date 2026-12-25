#!/usr/bin/env node
/**
 * package.cjs — Package-tier packaging for ODC NEXUS (FOUNDATION.MD D8/R2,
 * §5 Phase 3 item 5). Builds portable app directories with electron-packager
 * for Windows, Linux, and macOS.
 *
 * Tiers (packaging/tiers.json):
 *   standard      — detects system CLIs; offers in-app download pages. No
 *                   third-party binaries are bundled.
 *   portable-full — bundles CLIs. HARD GATE: requires --allow-bundled-cli
 *                   AND a LICENSES.md record; license verification must be
 *                   complete before distribution (R2). The script refuses
 *                   otherwise (exit 2).
 *
 * Usage:
 *   node scripts/package.cjs --tier standard [--platform win32|linux|all] [--dry-run] [--no-smoke] [--no-archive]
 *   node scripts/package.cjs --tier portable-full --allow-bundled-cli [--dry-run]
 *
 * Requires the devDependency electron-packager (`npm install` in apps/nexus).
 * Nothing is written outside apps/nexus/dist-packages.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { writeZip, readZip } = require('./zip.cjs');

const APP_DIR = path.resolve(__dirname, '..');
const OUT_ROOT = path.join(APP_DIR, 'dist-packages');
const TIERS_FILE = path.join(APP_DIR, 'packaging', 'tiers.json');
const LICENSES_FILE = path.join(APP_DIR, 'LICENSES.md');

/**
 * @sps packagePlan.resolvePlan
 * @what Resolve a packaging invocation into a validated plan (pure; no
 * process access). Enforces the portable-full license gate (R2/D8).
 * @params {string[]} argv - CLI arguments (after the script name).
 * @params {{licensesFile: boolean, packagerInstalled: boolean}} env - Environment facts.
 * @sideEffects none
 * @returns {{ok: boolean, errors: string[], tier?: string, targets: Array<{platform: string, arch: string}>, outDir?: string, commands: string[]}} The plan.
 */
function resolvePlan(argv, env) {
  const errors = [];
  // @sps packagePlan.resolvePlan.get
  // @what Read a --name value from the argv list ('' when flag present without value, null when absent).
  // @params {string} name - Flag name (without dashes).
  // @sideEffects none
  // @returns {string | null} The flag value or null.
  const get = (name) => {
    const i = argv.indexOf('--' + name);
    return i === -1 ? null : (argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : '');
  };
  const tierName = get('tier');
  if (!tierName) errors.push('missing --tier (standard | portable-full)');
  let tiers = {};
  try {
    tiers = JSON.parse(fs.readFileSync(TIERS_FILE, 'utf8')).tiers || {};
  } catch { /* unknown-tier error below covers this */ }
  const tier = tiers[tierName];
  if (tierName && !tier) errors.push(`unknown tier '${tierName}'`);
  const platform = get('platform') || 'all';
  if (platform === 'darwin') errors.push('macOS packaging is out of scope (owner decision, HANDOVER §1): use win32 or linux');
  else if (!['all', 'win32', 'linux'].includes(platform)) errors.push(`unknown platform '${platform}'`);
  const allowBundled = argv.includes('--allow-bundled-cli');
  if (tier && tier.bundledCli) {
    if (!allowBundled) errors.push('portable-full bundles third-party CLIs: pass --allow-bundled-cli only after license review (R2)');
    if (!env.licensesFile) errors.push('portable-full requires a LICENSES.md license-verification record');
  }
  if (!env.packagerInstalled) errors.push('electron-packager is not installed: run `npm install` in apps/nexus');
  const targets = (tier && tier.targets ? tier.targets : [])
    .filter((t) => t.platform !== 'darwin')
    .filter((t) => platform === 'all' || t.platform === platform);
  const outDir = path.join(OUT_ROOT, tierName || 'unknown');
  const commands = targets.map((t) => [
    'npx', 'electron-packager', '.', 'ODCNexus',
    '--platform', t.platform, '--arch', t.arch,
    '--out', outDir, '--overwrite',
  ].join(' '));
  return { ok: errors.length === 0, errors, tier: tierName || undefined, targets, outDir: targets.length ? outDir : undefined, commands };
}

/**
 * @sps packagePlan.ignorePatterns
 * @what electron-packager ignore patterns so developer data, sources, and
 * build tooling never ship inside a package (G2: the builder's boards,
 * usage, and settings must not travel with the artifact).
 * @params none
 * @sideEffects none
 * @returns {RegExp[]} Patterns matched against app-root-relative paths.
 */
function ignorePatterns() {
  return [
    /^\/data/,
    /^\/dist-packages/,
    /^\/src/,
    /^\/test/,
    /^\/scripts/,
    /^\/tsconfig\.json$/,
    /^\/build-assets\.cjs$/,
    /^\/build-core-bundle\.cjs$/,
    /^\/package-lock\.json$/,
    /^\/node_modules\/\.package-lock\.json$/,
    /^\/HANDOVER\.md$/,
  ];
}

/**
 * @sps packagePlan.packagerOptions
 * @what Build the electron-packager options for one target: app identity and
 * version from package.json, Windows file metadata, the shipped icon when one
 * exists, and the G2 ignore list.
 * @params {{platform: string, arch: string}} target - Target platform/arch.
 * @params {string} outDir - Packaging output directory for the tier.
 * @params {{version?: string, productName?: string, description?: string}} pkg - Parsed package.json.
 * @params {string | null} icon - Icon path without extension (packager picks .ico/.png), or null.
 * @sideEffects none
 * @returns {object} Options for electron-packager.
 */
function packagerOptions(target, outDir, pkg, icon) {
  const version = pkg.version || '0.0.0';
  const product = pkg.productName || 'ODC Nexus';
  const opts = {
    dir: APP_DIR,
    platform: target.platform,
    arch: target.arch,
    out: outDir,
    overwrite: true,
    name: 'ODCNexus',
    executableName: 'ODCNexus',
    appVersion: version,
    buildVersion: version,
    appCopyright: 'Copyright (C) 2026 mordzerat',
    ignore: ignorePatterns(),
    prune: true,
    asar: false,
    win32metadata: {
      CompanyName: 'ODC',
      FileDescription: product,
      ProductName: product,
      InternalName: 'ODCNexus',
      OriginalFilename: 'ODCNexus.exe',
    },
  };
  if (icon) opts.icon = icon;
  return opts;
}

/**
 * @sps packagePlan.archiveName
 * @what Name the distributable archive for a built artifact.
 * @params {string} platform - Target platform.
 * @params {string} arch - Target architecture.
 * @params {string} version - App version from package.json.
 * @params {string} tier - Package tier name.
 * @sideEffects none
 * @returns {string} File name such as ODCNexus-0.1.0-win32-x64.zip (portable-full tiers add "-full").
 */
function archiveName(platform, arch, version, tier) {
  return 'ODCNexus-' + version + '-' + platform + '-' + arch + (tier === 'portable-full' ? '-full' : '') + '.zip';
}

/**
 * @sps packagePlan.removeEmptyDirs
 * @what Delete empty folders below (and including) a directory, deepest first
 * — electron-packager's prune leaves empty @scope folders in node_modules.
 * @params {string} dir - Directory to clean.
 * @sideEffects Removes empty directories on disk.
 * @returns {number} How many directories were removed.
 */
function removeEmptyDirs(dir) {
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return 0;
  let removed = 0;
  for (const it of fs.readdirSync(dir, { withFileTypes: true })) {
    if (it.isDirectory()) removed += removeEmptyDirs(path.join(dir, it.name));
  }
  if (fs.readdirSync(dir).length === 0) { fs.rmdirSync(dir); removed += 1; }
  return removed;
}

/**
 * @sps packagePlan.addLicenses
 * @what Put the license and the notice of ODC Nexus at the top of a built package. Electron's own license, which
 * electron-packager leaves there under the same name, stays beside it as LICENSE.electron.txt.
 * @params {string} dir - The built package folder.
 * @params {string} [root] - Folder that holds LICENSE and NOTICE.md (default: the repository).
 * @sideEffects Renames Electron's license file; copies two files into the package.
 * @returns {void}
 * @throws {Error} When the license or the notice is missing: no package leaves without them.
 */
function addLicenses(dir, root = path.resolve(APP_DIR, '..', '..')) {
  const own = path.join(dir, 'LICENSE');
  if (fs.existsSync(own) && /Electron contributors/.test(fs.readFileSync(own, 'utf8'))) fs.renameSync(own, path.join(dir, 'LICENSE.electron.txt'));
  for (const name of ['LICENSE', 'NOTICE.md']) fs.copyFileSync(path.join(root, name), path.join(dir, name));
}

/**
 * @sps packagePlan.sha256File
 * @what Hash a file with SHA-256 in streaming-free chunks.
 * @params {string} file - File to hash.
 * @sideEffects Reads the file.
 * @returns {string} Lowercase hex digest.
 */
function sha256File(file) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  const chunk = Buffer.alloc(1 << 20);
  try {
    let n;
    while ((n = fs.readSync(fd, chunk, 0, chunk.length, null)) > 0) hash.update(chunk.subarray(0, n));
  } finally { fs.closeSync(fd); }
  return hash.digest('hex');
}

/**
 * @sps packagePlan.artifactExe
 * @what Resolve the executable of a built artifact for a platform/arch target.
 * @params {string} outDir - Packaging output directory for the tier.
 * @params {string} platform - Target platform (win32 | linux | darwin).
 * @params {string} arch - Target architecture.
 * @sideEffects none
 * @returns {string} Absolute path to the artifact executable.
 */
function artifactExe(outDir, platform, arch) {
  const dir = path.join(outDir, 'ODCNexus-' + platform + '-' + arch);
  if (platform === 'win32') return path.join(dir, 'ODCNexus.exe');
  if (platform === 'darwin') return path.join(dir, 'ODCNexus.app', 'Contents', 'MacOS', 'ODCNexus');
  return path.join(dir, 'ODCNexus');
}

/**
 * @sps packagePlan.artifactDataDir
 * @what Resolve the data/ directory a built artifact uses at runtime (for
 * post-smoke cleanup so the shipped folder carries no builder data).
 * @params {string} exe - Artifact executable path (see artifactExe).
 * @params {string} platform - Target platform of the artifact.
 * @sideEffects none
 * @returns {string} Absolute path to the artifact's data directory.
 */
function artifactDataDir(exe, platform) {
  const dir = path.dirname(exe);
  const appRoot = platform === 'darwin'
    ? path.join(dir, '..', 'Resources', 'app')
    : path.join(dir, 'resources', 'app');
  return path.join(appRoot, 'data');
}

/**
 * @sps packagePlan.canSmokeOnHost
 * @what Tell whether a built artifact can be smoke-launched on this build host (same platform and architecture; a Linux or macOS binary cannot run on Windows).
 * @params {string} platform - Target platform of the artifact.
 * @params {string} arch - Target architecture of the artifact.
 * @params {string} hostPlatform - Platform of the build host (process.platform).
 * @params {string} hostArch - Architecture of the build host (process.arch).
 * @sideEffects none
 * @returns {boolean} True when the artifact can run here.
 */
function canSmokeOnHost(platform, arch, hostPlatform, hostArch) {
  return platform === hostPlatform && arch === hostArch;
}

/**
 * @sps packagePlan.smokeArtifact
 * @what Launch a built artifact with --smoke and require exit 0 plus the SMOKE ok line (G1 gate: a package that cannot load must fail the package step).
 * @params {string} exe - Artifact executable path.
 * @sideEffects Runs the packaged Electron app; prints to stdout/stderr.
 * @returns {{ok: boolean, detail: string}} Whether the packaged smoke passed.
 */
function smokeArtifact(exe) {
  if (!fs.existsSync(exe)) return { ok: false, detail: 'artifact not found: ' + path.basename(exe) };
  let res;
  try {
    res = spawnSync(exe, ['--smoke'], { encoding: 'utf8', timeout: 180000, windowsHide: true, shell: false });
  } catch (e) {
    return { ok: false, detail: 'spawn failed: ' + ((e && e.message) || e) };
  }
  const output = ((res.stdout || '') + (res.stderr || '')).trim();
  const tail = output.split(/\r?\n/).slice(-3).join(' | ');
  if (res.status !== 0) return { ok: false, detail: 'exit ' + res.status + ': ' + tail };
  if (!output.includes('"ok":true')) return { ok: false, detail: 'no SMOKE ok line: ' + tail };
  return { ok: true, detail: tail };
}

/**
 * @sps packagePlan.main
 * @what CLI entry: resolve the plan, enforce gates, optionally dry-run,
 * build each target with electron-packager (ignoring dev data/sources),
 * remove empty folders left by dependency pruning, add the licenses, smoke-test each built
 * artifact unless --no-smoke, then (unless --no-archive) zip each artifact,
 * self-check the archive, and refresh SHA256SUMS.txt in the tier folder.
 * Artifacts for another platform/arch than the host are reported as NOT
 * smoke-tested (never as passed).
 * @params {string[]} argv - CLI arguments.
 * @sideEffects May run electron-packager and write artifacts, .zip archives, and SHA256SUMS.txt under dist-packages; launches built artifacts; prints to stdout/stderr.
 * @returns {Promise<number>} Exit code: 0 success/dry-run, 1 build/smoke/archive failure, 2 gate/usage failure.
 */
async function main(argv) {
  const plan = resolvePlan(argv, {
    licensesFile: fs.existsSync(LICENSES_FILE),
    packagerInstalled: (() => { try { require.resolve('electron-packager'); return true; } catch { return false; } })(),
  });
  for (const e of plan.errors) console.error('package: ' + e);
  if (!plan.ok) return 2;
  console.log(`package: tier '${plan.tier}' → ${plan.outDir} (${plan.targets.length} target(s))`);
  for (const c of plan.commands) console.log('  ' + c);
  if (argv.includes('--dry-run')) { console.log('package: dry run — nothing built.'); return 0; }
  let packager;
  try { packager = require('electron-packager'); } catch { console.error('package: electron-packager unavailable'); return 1; }
  const noSmoke = argv.includes('--no-smoke');
  const noArchive = argv.includes('--no-archive');
  const pkg = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'package.json'), 'utf8'));
  const iconBase = path.join(APP_DIR, 'packaging', 'icon');
  const icon = fs.existsSync(iconBase + '.ico') || fs.existsSync(iconBase + '.png') ? iconBase : null;
  const archives = [];
  for (const t of plan.targets) {
    console.log(`package: building ${t.platform}/${t.arch} …`);
    try {
      // electron-packager ≥17 takes the app directory as opts.dir (not positional).
      await packager(packagerOptions(t, plan.outDir, pkg, icon));
    } catch (e) {
      console.error(`package: build failed for ${t.platform}/${t.arch}: ${(e && e.message) || e}`);
      return 1;
    }
    const exe = artifactExe(plan.outDir, t.platform, t.arch);
    const pruned = removeEmptyDirs(path.join(path.dirname(artifactDataDir(exe, t.platform)), 'node_modules'));
    if (pruned) console.log(`package: removed ${pruned} empty folder(s) left by dependency pruning.`);
    addLicenses(path.join(plan.outDir, 'ODCNexus-' + t.platform + '-' + t.arch));
    let tested = false;
    if (!noSmoke && !canSmokeOnHost(t.platform, t.arch, process.platform, process.arch)) {
      console.log(`package: smoke SKIPPED for ${t.platform}/${t.arch} — cannot launch it on a ${process.platform}/${process.arch} host. This artifact is NOT smoke-tested: run it with --smoke on a ${t.platform} host before distributing.`);
    } else if (!noSmoke) {
      console.log(`package: smoke-testing ${path.basename(exe)} …`);
      const smoke = smokeArtifact(exe);
      if (!smoke.ok) {
        console.error(`package: packaged smoke FAILED: ${smoke.detail}`);
        return 1;
      }
      console.log('package: packaged smoke ok (' + smoke.detail + ')');
      // The smoke run creates data/ inside the artifact; remove it so the
      // shipped folder stays clean (the app recreates it at first run).
      const dataDir = artifactDataDir(exe, t.platform);
      if (fs.existsSync(dataDir)) {
        fs.rmSync(dataDir, { recursive: true, force: true });
        console.log('package: cleaned artifact data/ left by the smoke run.');
      }
      tested = true;
    }
    if (!noArchive) {
      const artifactDir = path.join(plan.outDir, 'ODCNexus-' + t.platform + '-' + t.arch);
      const zipPath = path.join(plan.outDir, archiveName(t.platform, t.arch, pkg.version || '0.0.0', plan.tier));
      console.log(`package: archiving ${path.basename(artifactDir)} → ${path.basename(zipPath)} …`);
      const info = writeZip(artifactDir, zipPath, { platform: t.platform });
      const check = readZip(zipPath).length;
      if (check !== info.entries) { console.error('package: archive self-check FAILED for ' + path.basename(zipPath)); return 1; }
      archives.push({ file: zipPath, tested });
      console.log(`package: archive ok (${info.entries} entries, ${(info.bytes / 1048576).toFixed(1)} MiB${tested ? '' : ', NOT smoke-tested'}).`);
    }
  }
  if (archives.length) {
    const sumsFile = path.join(plan.outDir, 'SHA256SUMS.txt');
    const existing = fs.existsSync(sumsFile) ? fs.readFileSync(sumsFile, 'utf8').split(/\r?\n/).filter(Boolean) : [];
    const names = new Set(archives.map((a) => path.basename(a.file)));
    const lines = existing.filter((l) => !names.has(l.replace(/^[0-9a-f]+\s+\*?/, '')) && fs.existsSync(path.join(plan.outDir, l.replace(/^[0-9a-f]+\s+\*?/, ''))));
    for (const a of archives) lines.push(sha256File(a.file) + '  ' + path.basename(a.file));
    fs.writeFileSync(sumsFile, lines.sort((x, y) => x.slice(66).localeCompare(y.slice(66))).join('\n') + '\n');
    console.log('package: wrote ' + path.basename(sumsFile) + ' (' + lines.length + ' archive(s)).');
  }
  console.log('package: done.');
  return 0;
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; });
}

module.exports = { resolvePlan, ignorePatterns, packagerOptions, archiveName, removeEmptyDirs, addLicenses, sha256File, artifactExe, artifactDataDir, canSmokeOnHost, smokeArtifact, main };