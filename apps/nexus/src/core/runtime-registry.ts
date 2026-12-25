/**
 * runtime-registry.ts — Allow-list of agent runtimes and their detection
 * (FOUNDATION.MD D3/D8/D9). The allow-list is the security boundary for
 * launching CLI agents: only these executables may ever be spawned. User
 * settings (core/settings.ts) may override or add runtimes; custom additions
 * are API runtimes only in this phase (CLI additions would widen the spawn
 * boundary and are deferred to an explicit owner decision).
 */
import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { RuntimeOverride } from './settings';
import { scopedChildEnv } from './child-env';

/** A known runtime: stable id, spawn executable, and optional API endpoint flag. */
export interface RuntimeDef {
  id: string;
  exe: string;
  /** True when the runtime talks to an OpenAI-compatible HTTP endpoint instead of spawning a CLI. */
  api?: boolean;
  /** Base URL for API runtimes (resolved at detection/session time). */
  baseUrl?: string;
  /** Official download/install page (standard-package tier offers it in-app; D8/R2). */
  downloadUrl?: string;
}

/** Detection result for one runtime. */
export interface RuntimeStatus {
  available: boolean;
  version?: string;
}

/** Injectable probe so tests never spawn real processes. */
export type Probe = (exe: string) => RuntimeStatus | Promise<RuntimeStatus>;

/** Injectable API availability probe (baseUrl -> available). */
export type ApiProbe = (baseUrl: string) => Promise<boolean>;

/** The fixed built-in allow-list (apps/nexus/SECURITY.md §3). User settings may override or add runtimes (D11). */
export const RUNTIMES: RuntimeDef[] = [
  { id: 'strata', exe: 'strata' },
  { id: 'claude', exe: 'claude', downloadUrl: 'https://docs.anthropic.com/en/docs/claude-code' },
  { id: 'codex', exe: 'codex', downloadUrl: 'https://github.com/openai/codex' },
  { id: 'ollama', exe: 'ollama', downloadUrl: 'https://ollama.com/download' },
  { id: 'opencode', exe: 'opencode', downloadUrl: 'https://opencode.ai/docs/' },
  // API runtime: the local Strata service (OpenAI-compatible). Loopback stays on-machine.
  { id: 'strata-api', exe: '', api: true, baseUrl: 'http://127.0.0.1:47831/v1' },
  // API runtime: self-hosted Maya server (OpenAI/Anthropic-compatible, port 8080 per docs/RESPONSES.md).
  { id: 'maya-api', exe: '', api: true, baseUrl: 'http://127.0.0.1:8080/v1' },
];

/** A runtime after user overrides are merged in. */
export interface EffectiveRuntime {
  id: string;
  exe: string;
  api?: boolean;
  baseUrl?: string;
  model?: string;
  launchArgs?: string[];
  hidden?: boolean;
  provider?: 'openai' | 'anthropic';
  /** Official download page when the runtime ships without bundling (D8/R2). */
  downloadUrl?: string;
  /** True for built-in allow-listed runtimes; false for user-added customs. */
  builtin?: boolean;
  /** Strata with its own agent (core/strata-agent.ts): the tool groups switched on there. Absent = a plain model server. */
  agentTools?: string[];
}

/** Default per-runtime overrides shipped with the app (user settings win). */
const DEFAULT_OVERRIDES: Record<string, RuntimeOverride> = {
  // Claude Code headless print mode: `claude -p` with the prompt piped on
  // stdin (interactive mode cannot run detached and exits immediately — the
  // cause of 'code null'). A template without '{prompt}' sends the prompt on
  // stdin, which avoids the ~32k-character Windows command-line limit that
  // relay prompts can exceed and keeps a prompt starting with '-' from being
  // parsed as a flag (verified against Claude Code 2.1, 2026-12-13).
  claude: { launchArgs: ['-p'] },
  // Codex official non-interactive mode: `codex exec "<prompt>"` (verified
  // against the Codex CLI docs, 2026-12-08). Resumption keeps its own path
  // (`codex resume`, see session-capabilities) because resume starts with an
  // empty prompt and therefore never uses this template.
  codex: { launchArgs: ['exec', '{prompt}'] },
  // opencode official non-interactive mode: `opencode run "<prompt>"`
  // (verified against opencode.ai docs, 2026-12-08).
  opencode: { launchArgs: ['run', '{prompt}'] },
};

/** `.nexus` runtime token meaning "this machine's default runtime" (owner Q9, 2026-12-11). Never a runtime id. */
export const DEFAULT_RUNTIME_TOKEN = 'default';

/** Commands whose model runs on this computer. The others send the work to a provider, or Nexus cannot know where it goes. */
const LOCAL_COMMANDS = ['strata', 'ollama'];

/**
 * @sps runtimeRegistry.isLocalAddress
 * @what Tell whether an address belongs to this computer or the own network: loopback, a private IP range, a .local name, or a name without a dot.
 * @params {string | undefined} url - Full address.
 * @sideEffects none
 * @returns {boolean} False for every other address, and for text that is not one.
 */
export function isLocalAddress(url: string | undefined): boolean {
  let host = '';
  try { host = new URL(url ?? '').hostname.toLowerCase().replace(/^\[|\]$/g, ''); } catch { return false; }
  if (/^\d+(?:\.\d+){3}$/.test(host)) {
    const [a, b] = host.split('.').map(Number);
    return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  }
  if (host.includes(':')) return host === '::1' || /^(?:f[cd]|fe[89ab])/.test(host);
  return !!host && (!host.includes('.') || /\.(?:local|localhost)$/.test(host));
}

/**
 * @sps runtimeRegistry.isLocalRuntime
 * @what Tell whether the model of a runtime runs on this computer or in the own network. Only such a runtime may be the default (owner 2026-12-25).
 * @params {{ id: string; api?: boolean; baseUrl?: string }} rt - The runtime: a server counts by its address, a command by its name.
 * @sideEffects none
 * @returns {boolean} False for cloud runtimes and for commands Nexus does not know.
 */
export function isLocalRuntime(rt: { id: string; api?: boolean; baseUrl?: string }): boolean {
  return rt.api ? isLocalAddress(rt.baseUrl) : LOCAL_COMMANDS.includes(rt.id);
}

/**
 * @sps runtimeRegistry.localRuntimeIds
 * @what List the visible local runtimes in the order they stand in for the default: servers first (one that answers has a model), then commands.
 * @params {EffectiveRuntime[]} list - The effective runtimes.
 * @sideEffects none
 * @returns {string[]} Their ids.
 */
export function localRuntimeIds(list: EffectiveRuntime[]): string[] {
  const local = list.filter((r) => !r.hidden && isLocalRuntime(r));
  return [...local.filter((r) => r.api), ...local.filter((r) => !r.api)].map((r) => r.id);
}

/**
 * @sps runtimeRegistry.resolveNodeRuntime
 * @what Resolve the runtime a tree node actually runs as on this machine. The machine default comes first (owner 2026-12-09), then,
 *       when none is set, the runtime saved in the node. Where neither can run, only a local runtime stands in: the app never
 *       moves an agent to a cloud runtime by itself (owner 2026-12-25).
 * @params {string} saved - The node's saved runtime id, or the 'default' token.
 * @params {string} machineDefault - The machine-level default runtime id ('' when none is set).
 * @params {(id: string) => boolean} usable - Whether an id may be launched here (resolves, installed, not hidden).
 * @params {string[]} locals - Local runtime ids in the order they stand in (localRuntimeIds; may be empty).
 * @sideEffects none
 * @returns {string} The effective runtime id; when nothing may run, the default or saved one unchanged, so the caller can say what is missing.
 */
export function resolveNodeRuntime(saved: string, machineDefault: string, usable: (id: string) => boolean, locals: string[]): string {
  const set = machineDefault !== '' && machineDefault !== DEFAULT_RUNTIME_TOKEN;
  if (set && usable(machineDefault)) return machineDefault;
  if (saved !== DEFAULT_RUNTIME_TOKEN && usable(saved) && (!set || locals.includes(saved))) return saved;
  return locals.find((id) => id !== DEFAULT_RUNTIME_TOKEN && usable(id)) ?? (set ? machineDefault : saved);
}

/**
 * @sps runtimeRegistry.effectiveRuntimes
 * @what Merge built-in runtimes with shipped defaults and user overrides/custom additions.
 * @params {Record<string, RuntimeOverride>} overrides - User settings (id -> override).
 * @sideEffects none
 * @returns {EffectiveRuntime[]} Merged runtime list in declaration order, then customs.
 */
export function effectiveRuntimes(overrides: Record<string, RuntimeOverride>): EffectiveRuntime[] {
  const out: EffectiveRuntime[] = [];
  for (const r of RUNTIMES) {
    const o = { ...(DEFAULT_OVERRIDES[r.id] ?? {}), ...(overrides[r.id] ?? {}) };
    out.push({
      id: r.id,
      exe: o.exe ?? r.exe,
      api: r.api,
      baseUrl: o.baseUrl ?? r.baseUrl,
      model: o.model,
      launchArgs: o.launchArgs,
      hidden: o.hidden ?? false,
      provider: o.provider ?? (r.api ? 'openai' : undefined),
      downloadUrl: r.downloadUrl,
      builtin: true,
      ...(r.id === 'strata-api' && o.agentTools ? { agentTools: o.agentTools } : {}),
    });
  }
  for (const [id, o] of Object.entries(overrides)) {
    if (RUNTIMES.some((r) => r.id === id)) continue;
    // Q9 (owner 2026-12-11): 'default' is the .nexus token for "this machine's
    // default runtime" and can never name a custom runtime.
    if (id === DEFAULT_RUNTIME_TOKEN) continue;
    // Owner-configurable custom runtimes (D11): CLI entries need an exe;
    // API entries need a baseUrl (anthropic may default it).
    if (!o.api && !o.exe) continue;
    if (o.api) {
      if (o.provider !== 'anthropic' && !o.baseUrl) continue;
      out.push({
        id, exe: '', api: true, baseUrl: o.baseUrl, model: o.model,
        hidden: o.hidden ?? false, provider: o.provider ?? 'openai',
        builtin: false,
      });
    } else {
      out.push({
        id, exe: o.exe ?? '', api: false, launchArgs: o.launchArgs,
        hidden: o.hidden ?? false, builtin: false,
      });
    }
  }
  return out;
}

/**
 * @sps runtimeRegistry.effectiveRuntime
 * @what Resolve one runtime id against the merged effective list.
 * @params {string} id - Runtime identifier.
 * @params {Record<string, RuntimeOverride>} overrides - User settings.
 * @sideEffects none
 * @returns {EffectiveRuntime|undefined} The effective definition, or undefined.
 */
export function effectiveRuntime(id: string, overrides: Record<string, RuntimeOverride>): EffectiveRuntime | undefined {
  return effectiveRuntimes(overrides).find((r) => r.id === id);
}

/**
 * @sps runtimeRegistry.resolveExe
 * @what Resolve a bare executable name to a spawnable path on Windows (npm installs .cmd shims, which CreateProcess cannot resolve by bare name).
 * @params {string} exe - Executable name as allow-listed (may include an extension).
 * @sideEffects Reads PATH directories via the filesystem (no process spawn).
 * @returns {string} A spawnable name: the input unchanged when already resolvable or non-Windows, else the first PATH match among .cmd/.exe/.ps1/bare.
 */
export function resolveExe(exe: string): string {
  if (process.platform !== 'win32' || path.extname(exe)) return exe;
  const dirs = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
  for (const cand of [exe + '.cmd', exe + '.exe', exe + '.ps1', exe]) {
    for (const dir of dirs) {
      try {
        if (fs.existsSync(path.join(dir, cand))) return cand;
      } catch { /* unreadable dir: skip */ }
    }
  }
  return exe;
}

/**
 * @sps runtimeRegistry.resolveSpawnTarget
 * @what Resolve an allow-listed executable to a directly spawnable target. On Windows, npm-installed CLIs are .cmd shims which Node refuses to spawn without a shell; this parses the shim to its underlying Node script and returns node + script instead (shell stays false).
 * @params {string} exe - Executable name as allow-listed.
 * @sideEffects Reads PATH directories and, on Windows, the shim file (filesystem only; no process spawn).
 * @returns {{cmd: string, argsPrefix: string[]}} Spawn target: command plus argument prefix (the script path for shims, empty otherwise).
 */
export function resolveSpawnTarget(exe: string): { cmd: string; argsPrefix: string[] } {
  if (process.platform !== 'win32' || path.extname(exe)) return { cmd: exe, argsPrefix: [] };
  const dirs = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    // Native executable wins when present.
    try {
      if (fs.existsSync(path.join(dir, exe + '.exe'))) return { cmd: exe + '.exe', argsPrefix: [] };
    } catch { /* unreadable dir: skip */ }
  }
  for (const dir of dirs) {
    // npm .cmd shim: locate the node script it invokes and spawn node directly.
    const shim = path.join(dir, exe + '.cmd');
    try {
      if (!fs.existsSync(shim)) continue;
      const text = fs.readFileSync(shim, 'utf8');
      // Second form: the npm.cmd/npx.cmd that ship with Node itself.
      const m = /"%dp0%\\(node_modules\\[^"]+)"/i.exec(text) ?? /"NP[MX]_CLI_JS=%~dp0\\(node_modules\\[^"]+)"/i.exec(text);
      if (!m) continue;
      const target = path.join(dir, m[1]);
      if (!fs.existsSync(target)) continue;
      // Native binary shims (e.g. opencode.exe) spawn directly; JS shims run under node.
      if (path.extname(target).toLowerCase() === '.exe') return { cmd: target, argsPrefix: [] };
      return { cmd: resolveExe('node'), argsPrefix: [target] };
    } catch { /* unreadable shim: skip */ }
  }
  return { cmd: exe, argsPrefix: [] };
}

/**
 * @sps runtimeRegistry.defaultProbe
 * @what Probe one executable's availability by running `--version` without a
 * shell, asynchronously (the main process — and the UI — never block on a
 * slow CLI; a probe still running after 5 s counts as unavailable).
 * @params {string} exe - Executable name.
 * @sideEffects Spawns the executable (or its resolved shim target) as a child process.
 * @returns {Promise<RuntimeStatus>} Availability plus version output when it runs.
 */
export function defaultProbe(exe: string): Promise<RuntimeStatus> {
  return new Promise<RuntimeStatus>((resolve) => {
    try {
      const target = resolveSpawnTarget(exe);
      execFile(target.cmd, [...target.argsPrefix, '--version'], { shell: false, windowsHide: true, timeout: 5000, env: scopedChildEnv() }, (err, stdout) => {
        if (err) { resolve({ available: false }); return; }
        resolve({ available: true, version: String(stdout || '').trim().split(/\r?\n/)[0] });
      });
    } catch {
      resolve({ available: false });
    }
  });
}

/**
 * @sps runtimeRegistry.defaultApiProbe
 * @what Probe an OpenAI-compatible endpoint's /models route for availability.
 * @params {string} baseUrl - Provider base URL.
 * @sideEffects Makes a local/remote HTTP request (loopback by default configuration).
 * @returns {Promise<boolean>} True when the endpoint answers 200 with a model list.
 */
export async function defaultApiProbe(baseUrl: string): Promise<boolean> {
  // Lazy require avoids a cycle in tests that stub this module's exports.
  const client = require('./openai-client') as typeof import('./openai-client');
  const models = await client.listModels({ baseUrl });
  return models.length > 0;
}

/** Key availability check for credential-backed providers (e.g. anthropic). */
export type KeyCheck = (id: string) => boolean;

/**
 * @sps runtimeRegistry.detectRuntimes
 * @what Probe every effective runtime (CLI, OpenAI-compatible, Anthropic) and report availability.
 * @params {Record<string, RuntimeOverride>} [overrides={}] - User runtime settings.
 * @params {Probe} [probe=defaultProbe] - CLI probe (injectable for tests).
 * @params {ApiProbe} [apiProbe=defaultApiProbe] - API probe (injectable for tests).
 * @params {KeyCheck} [keyCheck] - Credential check for anthropic runtimes.
 * @sideEffects Runs the probes concurrently (may spawn processes / make HTTP requests by default).
 * @returns {Promise<Record<string, RuntimeStatus>>} Runtime id to status map, in runtime declaration order.
 */
export async function detectRuntimes(
  overrides: Record<string, RuntimeOverride> = {},
  probe: Probe = defaultProbe,
  apiProbe: ApiProbe = defaultApiProbe,
  keyCheck?: KeyCheck,
): Promise<Record<string, RuntimeStatus>> {
  const runtimes = effectiveRuntimes(overrides);
  // @sps runtimeRegistry.detectRuntimes.one
  // @what Probe one runtime (key check, API reachability, or CLI --version).
  // @params {EffectiveRuntime} r - The runtime.
  // @sideEffects Runs one probe.
  // @returns {Promise<RuntimeStatus>} Its status.
  const one = async (r: EffectiveRuntime): Promise<RuntimeStatus> => {
    if (r.api && r.provider === 'anthropic') {
      return { available: !!keyCheck && keyCheck('anthropic'), version: keyCheck && keyCheck('anthropic') ? 'api-key' : undefined };
    }
    if (r.api && !r.baseUrl) return { available: false, version: 'not configured' };
    if (r.api && r.baseUrl) {
      try {
        return (await apiProbe(r.baseUrl)) ? { available: true, version: 'api' } : { available: false };
      } catch {
        return { available: false };
      }
    }
    try { return await probe(r.exe); } catch { return { available: false }; }
  };
  const statuses = await Promise.all(runtimes.map(one));
  const out: Record<string, RuntimeStatus> = {};
  runtimes.forEach((r, i) => { out[r.id] = statuses[i]; });
  return out;
}