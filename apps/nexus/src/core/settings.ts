/**
 * settings.ts — User-configurable runtime settings (System Settings module).
 * Persisted as JSON inside the app's own data directory
 * (apps/nexus/SECURITY.md §4). Never contains secrets in plaintext: API keys
 * live encrypted via Electron safeStorage in a separate credentials blob.
 */
import { ToolAccess, normalizeToolAccess } from './loop-tools';
import * as path from 'path';
import { saveJsonAtomic, loadJsonSafe } from './store-io';
import { LOOP_ABS_MAX } from './improve-loop';
import { clampCeiling } from './concurrency';
import { RelayLimits, RELAY_LIMIT_KEYS, clampRelayLimit, mergeRelayLimits } from './relay';
import { SECTION_CAPS, RELAY_CAPS, PipelineCaps, PIPELINE_SECTION_KEYS, PIPELINE_RELAY_KEYS, clampCap, mergePipelineCaps } from './pipeline';

/**
 * @sps settings.resolveTimeoutMinutes
 * @what Resolve a per-session timeout in minutes (owner Q2: default 30,
 *       clamped 1..1440); invalid or absent values fall back to `fallback`
 *       (the previously stored value when one exists, else the default 30).
 * @params {number | undefined} value - Candidate value (minutes), if any.
 * @params {number} [fallback=30] - Value used when `value` is invalid.
 * @sideEffects none
 * @returns {number} Resolved minutes within [1, 1440].
 */
function resolveTimeoutMinutes(value: number | undefined, fallback = 30): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return clampCeiling(fallback, 30, 1, 1440);
  return clampCeiling(Math.floor(value), fallback, 1, 1440);
}

/** Per-runtime user override. */
export interface RuntimeOverride {
  /** Override the executable name (CLI runtimes). */
  exe?: string;
  /** Override or set the API base URL (API runtimes). */
  baseUrl?: string;
  /** Model override for API runtimes. */
  model?: string;
  /** Launch argument template for CLI runtimes; {prompt} is substituted. */
  launchArgs?: string[];
  /** Hide the runtime from UI selectors. */
  hidden?: boolean;
  /** Mark a custom runtime as an API runtime (OpenAI-compatible). */
  api?: boolean;
  /** Custom runtime provider kind: 'openai' | 'anthropic'. */
  provider?: 'openai' | 'anthropic';
  /** Never stored: the tool groups of Strata's own agent, as found at the last check (ipc.runtimeSettings). */
  agentTools?: string[];
}

/** Per-project ceilings (FOUNDATION.MD Constraint 8: defaults configurable per project). */
export interface ProjectConcurrency {
  maxOperations?: number;
  maxSubagents?: number;
  /** Per-session timeout for loop/delegate sessions in minutes (owner Q2, 2026-12-08: default 30). */
  sessionTimeoutMinutes?: number;
  /** G9 (owner Q3): runtime ids the owner disabled for this project. Empty or
   *  absent = every visible runtime is allowed (permissive default). */
  disabledRuntimes?: string[];
}

/**
 * @sps settings.normalizeDisabledRuntimes
 * @what Sanitise a candidate disabled-runtimes list: keep trimmed, non-empty
 *       strings, drop duplicates, never throw.
 * @params {unknown} list - Candidate list (anything the caller hands in).
 * @sideEffects none
 * @returns {string[]} The sanitised list.
 */
export function normalizeDisabledRuntimes(list: unknown): string[] {
  if (!Array.isArray(list)) return [];
  const out: string[] = [];
  for (const item of list) {
    if (typeof item !== 'string') continue;
    const id = item.trim();
    if (id && !out.includes(id)) out.push(id);
  }
  return out;
}

/** Default and absolute maximum negotiation rounds for negotiate= pairs. */
export const NEGOTIATION_DEFAULT_ROUNDS = 4;
export const NEGOTIATION_ABS_MAX = 20;

/** The whole settings document. */
export interface SettingsDoc {
  runtimes: Record<string, RuntimeOverride>;
  /** Loop controls (owner-configurable; absent = defaults). */
  loop?: { maxPasses?: number; tools?: ToolAccess; ownRuntimes?: boolean; pause?: boolean };
  /** Per-project concurrency ceilings keyed by project key (workspace basename). */
  projects?: Record<string, ProjectConcurrency>;
  /** Tree-wide controls (owner Q4: a configurable maximum across the entire
   *  agent tree prevents uncontrolled delegation and resource consumption). */
  tree?: { maxActiveSessions?: number };
  /** Tree relay controls (owner 2026-12-09): negotiation round cap and the
   *  user-adjustable relay limit overrides (key -> character cap / depth). */
  relay?: { negotiationMaxRounds?: number; limits?: Record<string, number> };
  /** Pipeline (Run loop) cap overrides: contract sections + relay package. */
  pipeline?: { caps?: { sections?: Record<string, number>; relay?: Record<string, number> } };
  /** Machine-level preferred runtime (owner 2026-12-09: on this test
   *  environment strata-api is local and most controllable, so it defaults
   *  there even when other runtimes are installed). Absent/empty = no
   *  preference (first installed wins). */
  defaultRuntime?: string;
}

/** Resolved per-project concurrency ceilings with defaults applied. */
export interface ResolvedConcurrency {
  maxOperations: number;
  maxSubagents: number;
  /** Resolved loop/delegate session timeout in minutes (default 30). */
  sessionTimeoutMinutes: number;
}

/**
 * @sps settings.SettingsStore
 * @what Load, patch, and persist user runtime settings from the app data dir.
 */
export class SettingsStore {
  private doc: SettingsDoc = { runtimes: {} };
  private quarantinedPath: string | null = null;

  /**
   * @sps settings.SettingsStore.constructor
   * @what Load settings from the given file if present (defaults to
   *       <app>/data/settings.json). G11: a corrupt file is quarantined
   *       (moved aside) instead of being silently reset.
   * @params {string} [filePath] - Settings JSON path.
   * @sideEffects Reads the settings file when it exists; may rename a corrupt file aside.
   */
  constructor(private filePath: string = path.resolve(__dirname, '..', '..', 'data', 'settings.json')) {
    const loaded = loadJsonSafe<Partial<SettingsDoc>>(this.filePath);
    const parsed = loaded.doc;
    if (parsed && typeof parsed === 'object' && parsed.runtimes) {
      this.doc = { runtimes: parsed.runtimes, loop: parsed.loop, projects: parsed.projects, tree: parsed.tree, relay: parsed.relay, pipeline: parsed.pipeline, defaultRuntime: parsed.defaultRuntime };
    }
    this.quarantinedPath = loaded.quarantined;
    if (loaded.quarantined) console.error(`settings: corrupt state file quarantined to ${loaded.quarantined}`);
  }

  /**
   * @sps settings.SettingsStore.getQuarantined
   * @what Report where a corrupt state file was moved at load time (G11).
   * @params none
   * @sideEffects none
   * @returns {string | null} The quarantine path, or null when the file was clean.
   */
  getQuarantined(): string | null {
    return this.quarantinedPath;
  }

  /**
   * @sps settings.SettingsStore.setRuntime
   * @what Merge a patch into a runtime's override and persist.
   * @params {string} id - Runtime identifier.
   * @params {RuntimeOverride} patch - Fields to merge.
   * @sideEffects Writes the settings file.
   * @returns {void}
   */
  setRuntime(id: string, patch: RuntimeOverride): void {
    this.doc.runtimes[id] = { ...this.doc.runtimes[id], ...patch };
    this.save();
  }

  /**
   * @sps settings.SettingsStore.removeRuntime
   * @what Delete a runtime's override and persist.
   * @params {string} id - Runtime identifier.
   * @sideEffects Writes the settings file.
   * @returns {boolean} True when an override existed.
   */
  removeRuntime(id: string): boolean {
    if (!this.doc.runtimes[id]) return false;
    delete this.doc.runtimes[id];
    this.save();
    return true;
  }

  /**
   * @sps settings.SettingsStore.all
   * @params none
   * @what Read all runtime overrides.
   * @sideEffects none
   * @returns {Record<string, RuntimeOverride>} Shallow copy of the override map.
   */
  all(): Record<string, RuntimeOverride> {
    return JSON.parse(JSON.stringify(this.doc.runtimes)) as Record<string, RuntimeOverride>;
  }

  /**
   * @sps settings.SettingsStore.getProjectConcurrency
   * @what Resolve one project's concurrency ceilings (Constraint 8), applying
   *       defaults and clamping (operations 1..8, subagents 0..8).
   * @params {string} project - Project key (workspace basename).
   * @sideEffects none
   * @returns {ResolvedConcurrency} Effective ceilings for the project.
   */
  getProjectConcurrency(project: string): ResolvedConcurrency {
    const p = this.doc.projects?.[project] ?? {};
    return {
      maxOperations: clampCeiling(p.maxOperations, 2, 1, 8),
      maxSubagents: clampCeiling(p.maxSubagents, 1, 0, 8),
      sessionTimeoutMinutes: resolveTimeoutMinutes(p.sessionTimeoutMinutes),
    };
  }

  /**
   * @sps settings.SettingsStore.getSessionTimeoutMs
   * @what Resolve one project's loop/delegate session timeout (owner Q2:
   *       default 30 minutes, configurable per project, clamped 1..1440).
   * @params {string} project - Project key (workspace basename).
   * @sideEffects none
   * @returns {number} Timeout in milliseconds.
   */
  getSessionTimeoutMs(project: string): number {
    return this.getProjectConcurrency(project).sessionTimeoutMinutes * 60000;
  }

  /**
   * @sps settings.SettingsStore.getDisabledRuntimes
   * @what Read the runtime ids the owner disabled for one project (G9). An
   *       empty list means every visible runtime is allowed (owner Q3 default).
   * @params {string} project - Project key (workspace basename).
   * @sideEffects none
   * @returns {string[]} Copy of the disabled list.
   */
  getDisabledRuntimes(project: string): string[] {
    return normalizeDisabledRuntimes(this.doc.projects?.[project]?.disabledRuntimes);
  }

  /**
   * @sps settings.SettingsStore.setDisabledRuntimes
   * @what Persist the owner's per-project runtime disable list (G9) and save.
   * @params {string} project - Project key (workspace basename).
   * @params {unknown} list - Candidate disabled-runtimes list (sanitised).
   * @sideEffects Writes the settings file.
   * @returns {string[]} The sanitised list actually stored.
   */
  setDisabledRuntimes(project: string, list: unknown): string[] {
    const cur = this.doc.projects?.[project] ?? {};
    const cleaned = normalizeDisabledRuntimes(list);
    this.doc.projects = { ...this.doc.projects, [project]: { ...cur, disabledRuntimes: cleaned } };
    this.save();
    return cleaned;
  }

  /**
   * @sps settings.SettingsStore.setProjectConcurrency
   * @what Persist per-project concurrency ceilings (clamped) and save.
   * @params {string} project - Project key (workspace basename).
   * @params {ProjectConcurrency} patch - Ceilings to merge.
   * @sideEffects Writes the settings file.
   * @returns {ResolvedConcurrency} The stored ceilings.
   */
  setProjectConcurrency(project: string, patch: ProjectConcurrency): ResolvedConcurrency {
    const cur = this.doc.projects?.[project] ?? {};
    this.doc.projects = {
      ...this.doc.projects,
      [project]: {
        maxOperations: patch.maxOperations === undefined ? cur.maxOperations : clampCeiling(patch.maxOperations, cur.maxOperations ?? 2, 1, 8),
        maxSubagents: patch.maxSubagents === undefined ? cur.maxSubagents : clampCeiling(patch.maxSubagents, cur.maxSubagents ?? 1, 0, 8),
        sessionTimeoutMinutes: patch.sessionTimeoutMinutes === undefined
          ? cur.sessionTimeoutMinutes
          : resolveTimeoutMinutes(patch.sessionTimeoutMinutes, cur.sessionTimeoutMinutes ?? 30),
        // G9: the runtime disable list survives ceiling patches untouched.
        disabledRuntimes: cur.disabledRuntimes,
      },
    };
    this.save();
    return this.getProjectConcurrency(project);
  }

  /**
   * @sps settings.SettingsStore.getLoopMaxPasses
   * @what Read the owner-configured loop pass ceiling.
   * @params {number} fallback - Ceiling to return when unset or invalid.
   * @sideEffects none
   * @returns {number} The configured integer ceiling within [1, LOOP_ABS_MAX], else fallback.
   */
  getLoopMaxPasses(fallback: number): number {
    const v = this.doc.loop?.maxPasses;
    if (typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= LOOP_ABS_MAX) return v;
    return fallback;
  }

  /**
   * @sps settings.SettingsStore.setLoopMaxPasses
   * @what Persist the owner-configured loop pass ceiling.
   * @params {number} value - Owner-chosen ceiling; clamped to [1, LOOP_ABS_MAX].
   * @sideEffects Writes the settings file.
   * @returns {number} The clamped value actually stored.
   */
  setLoopMaxPasses(value: number): number {
    const clamped = Math.min(LOOP_ABS_MAX, Math.max(1, Math.floor(Number.isFinite(value) ? value : 1)));
    this.doc.loop = { ...this.doc.loop, maxPasses: clamped };
    this.save();
    return clamped;
  }

  /**
   * @sps settings.SettingsStore.getLoopSetup
   * @what Read how loops were last set up: the tools their sessions may use (text only until the owner picks more), whether each node keeps its own runtime, and whether a loop may pause to ask the owner.
   * @params none
   * @sideEffects none
   * @returns {{tools: ToolAccess, ownRuntimes: boolean, pause: boolean}} The setup.
   */
  getLoopSetup(): { tools: ToolAccess; ownRuntimes: boolean; pause: boolean } {
    const loop = this.doc.loop;
    return { tools: normalizeToolAccess(loop?.tools), ownRuntimes: loop?.ownRuntimes === true, pause: loop?.pause === true };
  }

  /**
   * @sps settings.SettingsStore.setLoopSetup
   * @what Remember the owner's loop setup.
   * @params {{tools?: unknown, ownRuntimes?: unknown, pause?: unknown}} patch - Changed values (an unknown tools value means text only).
   * @sideEffects Writes the settings file.
   * @returns {{tools: ToolAccess, ownRuntimes: boolean, pause: boolean}} The stored setup.
   */
  setLoopSetup(patch: { tools?: unknown; ownRuntimes?: unknown; pause?: unknown }): { tools: ToolAccess; ownRuntimes: boolean; pause: boolean } {
    const cur = this.getLoopSetup();
    this.doc.loop = {
      ...this.doc.loop,
      tools: patch.tools === undefined ? cur.tools : normalizeToolAccess(patch.tools),
      ownRuntimes: patch.ownRuntimes === undefined ? cur.ownRuntimes : patch.ownRuntimes === true,
      pause: patch.pause === undefined ? cur.pause : patch.pause === true,
    };
    this.save();
    return this.getLoopSetup();
  }

  /**
   * @sps settings.SettingsStore.getTreeMaxSessions
   * @what Read the tree-wide active-session ceiling (owner Q4: a configurable
   *       maximum across the entire agent tree). Default 16, clamped 1..64.
   * @params none
   * @sideEffects none
   * @returns {number} The effective ceiling.
   */
  getTreeMaxSessions(): number {
    const v = this.doc.tree?.maxActiveSessions;
    if (typeof v === 'number' && Number.isFinite(v)) return clampCeiling(Math.floor(v), 16, 1, 64);
    return 16;
  }

  /**
   * @sps settings.SettingsStore.setTreeMaxSessions
   * @what Persist the tree-wide active-session ceiling (clamped 1..64).
   * @params {number} value - Owner-chosen ceiling.
   * @sideEffects Writes the settings file.
   * @returns {number} The clamped value actually stored.
   */
  setTreeMaxSessions(value: number): number {
    const clamped = clampCeiling(Math.floor(Number.isFinite(value) ? value : 16), 16, 1, 64);
    this.doc.tree = { ...this.doc.tree, maxActiveSessions: clamped };
    this.save();
    return clamped;
  }

  /**
   * @sps settings.SettingsStore.getNegotiationMaxRounds
   * @what Read the negotiation round cap (owner 2026-12-09: changeable
   *       setting): how many draft/critique rounds a negotiate= pair may run
   *       before the relay stops without agreement. Default 4, clamped 1..20.
   * @params none
   * @sideEffects none
   * @returns {number} The effective round cap.
   */
  getNegotiationMaxRounds(): number {
    const v = this.doc.relay?.negotiationMaxRounds;
    if (typeof v === 'number' && Number.isFinite(v)) return Math.min(NEGOTIATION_ABS_MAX, Math.max(1, Math.floor(v)));
    return NEGOTIATION_DEFAULT_ROUNDS;
  }

  /**
   * @sps settings.SettingsStore.setNegotiationMaxRounds
   * @what Persist the negotiation round cap: values outside 1..20 are clamped
   *       to the nearest bound; a non-number stores the default (4).
   * @params {number} value - Owner-chosen round cap.
   * @sideEffects Writes the settings file.
   * @returns {number} The clamped value actually stored.
   */
  setNegotiationMaxRounds(value: number): number {
    const clamped = Number.isFinite(value) ? Math.min(NEGOTIATION_ABS_MAX, Math.max(1, Math.floor(value))) : NEGOTIATION_DEFAULT_ROUNDS;
    this.doc.relay = { ...this.doc.relay, negotiationMaxRounds: clamped };
    this.save();
    return clamped;
  }

  /**
   * @sps settings.SettingsStore.getRelayLimits
   * @what Resolve the effective relay limit set: the built-in RELAY_LIMITS
   *       defaults with the user's stored overrides merged and clamped.
   * @params none
   * @sideEffects none
   * @returns {RelayLimits} The resolved limits.
   */
  getRelayLimits(): RelayLimits {
    return mergeRelayLimits(this.doc.relay?.limits);
  }

  /**
   * @sps settings.SettingsStore.setRelayLimits
   * @what Persist user overrides for relay limits (unknown keys ignored, bad
   *       values fall back to the built-in defaults) and save.
   * @params {Record<string, unknown>} patch - Key -> candidate value.
   * @sideEffects Writes the settings file.
   * @returns {RelayLimits} The resolved limits after the patch.
   */
  setRelayLimits(patch: Record<string, unknown>): RelayLimits {
    const cur: Record<string, number> = { ...(this.doc.relay?.limits ?? {}) };
    if (patch && typeof patch === 'object') {
      for (const key of RELAY_LIMIT_KEYS) {
        if (Object.prototype.hasOwnProperty.call(patch, key)) cur[key] = clampRelayLimit(key, (patch as Record<string, unknown>)[key]);
      }
    }
    this.doc.relay = { ...this.doc.relay, limits: cur };
    this.save();
    return this.getRelayLimits();
  }

  /**
   * @sps settings.SettingsStore.getPipelineCaps
   * @what Resolve the effective pipeline cap set (contract sections + relay
   *       package) from the built-in defaults and the user's stored overrides.
   * @params none
   * @sideEffects none
   * @returns {PipelineCaps} The resolved caps.
   */
  getPipelineCaps(): PipelineCaps {
    return mergePipelineCaps(this.doc.pipeline?.caps);
  }

  /**
   * @sps settings.SettingsStore.setPipelineCaps
   * @what Persist user overrides for pipeline caps (sections and/or relay
   *       package keys; unknown keys ignored, bad values keep the defaults)
   *       and save.
   * @params {{ sections?: Record<string, unknown>; relay?: Record<string, unknown> }} patch - Candidate values.
   * @sideEffects Writes the settings file.
   * @returns {PipelineCaps} The resolved caps after the patch.
   */
  setPipelineCaps(patch: { sections?: Record<string, unknown>; relay?: Record<string, unknown> }): PipelineCaps {
    const cur = this.doc.pipeline?.caps;
    const sections: Record<string, number> = { ...(cur?.sections ?? {}) };
    const relay: Record<string, number> = { ...(cur?.relay ?? {}) };
    if (patch?.sections && typeof patch.sections === 'object') {
      for (const key of PIPELINE_SECTION_KEYS) {
        if (Object.prototype.hasOwnProperty.call(patch.sections, key)) sections[key] = clampCap(patch.sections[key], SECTION_CAPS[key]);
      }
    }
    if (patch?.relay && typeof patch.relay === 'object') {
      for (const key of PIPELINE_RELAY_KEYS) {
        if (Object.prototype.hasOwnProperty.call(patch.relay, key)) relay[key] = clampCap(patch.relay[key], RELAY_CAPS[key]);
      }
    }
    this.doc.pipeline = { caps: { sections, relay } };
    this.save();
    return this.getPipelineCaps();
  }

  /**
   * @sps settings.SettingsStore.getDefaultRuntime
   * @what Read the machine-level preferred runtime (owner 2026-12-09); empty
   *       string means "no preference".
   * @params none
   * @sideEffects none
   * @returns {string} The preferred runtime id, or ''.
   */
  getDefaultRuntime(): string {
    const v = this.doc.defaultRuntime;
    return typeof v === 'string' ? v.trim() : '';
  }

  /**
   * @sps settings.SettingsStore.setDefaultRuntime
   * @what Persist the machine-level preferred runtime; an empty string clears
   *       the preference. The `.nexus` token 'default' is not a runtime id
   *       and is refused (it would resolve to itself).
   * @params {string} value - Runtime id, or '' for none.
   * @sideEffects Writes the settings file.
   * @returns {string} The stored value.
   * @throws {Error} When value is the 'default' token.
   */
  setDefaultRuntime(value: string): string {
    const v = (value ?? '').trim();
    if (v === 'default') throw new Error("'default' is the .nexus token for the machine default, not a runtime id");
    this.doc.defaultRuntime = v;
    this.save();
    return v;
  }

  /**
   * @sps settings.SettingsStore.save
   * @params none
   * @what Write the settings document atomically (G11: tmp + rename).
   * @sideEffects Writes the settings file via storeIo.saveJsonAtomic.
   * @returns {void}
   */
  save(): void {
    try {
      saveJsonAtomic(this.filePath, this.doc);
    } catch { /* best-effort: settings loss must never crash the app */ }
  }
}