/**
 * usage.ts — Usage tracking (FOUNDATION.MD §5 Phase 1: tokens/requests per
 * session, project, and preset — estimates only, per R4). State persists as
 * JSON inside the app's own data directory (apps/nexus/SECURITY.md §4).
 *
 * Token figures are rough estimates (output bytes / 4), never billing truth.
 * G14: when an API provider reports real token counts they are recorded
 * alongside the estimate (`real`); CLI sessions keep estimates only (R4).
 */
import * as path from 'path';
import { saveJsonAtomic, loadJsonSafe, debounceSave } from './store-io';

/** Counters for one project. */
export interface UsageEntry {
  sessions: number;
  requests: number;
  outputBytes: number;
  estTokens: number;
  /** G14: real token counts reported by the API providers (absent for CLI
   *  sessions, which keep the bytes/4 estimate per R4). */
  real?: { prompt: number; completion: number; total: number };
}

/** Per-project usage map. */
export type UsageTotals = Record<string, UsageEntry>;

const BYTES_PER_TOKEN = 4;

/**
 * @sps usage.UsageTracker
 * @what Accumulate per-project session/request/byte counters and persist them as JSON.
 */
export class UsageTracker {
  private totals: UsageTotals = {};
  private quarantinedPath: string | null = null;
  // G12: busy agents produce many output chunks per second; coalesce the disk
  // writes into one per second (plus a flush on quit) instead of a whole-file
  // synchronous rewrite per chunk.
  private saver = debounceSave(() => this.save());

  /**
   * @sps usage.UsageTracker.constructor
   * @what Load persisted totals from the given file if present. G11: a corrupt
   *       file is quarantined (moved to usage.json.corrupt-<ms>) instead of
   *       being silently reset, so the evidence survives.
   * @params {string} [filePath] - JSON state path (defaults to <app>/data/usage.json).
   * @sideEffects Reads the state file when it exists; may rename a corrupt file aside.
   */
  constructor(private filePath: string = path.resolve(__dirname, '..', '..', 'data', 'usage.json')) {
    const loaded = loadJsonSafe<UsageTotals>(this.filePath);
    this.totals = loaded.doc ?? {};
    this.quarantinedPath = loaded.quarantined;
    if (loaded.quarantined) {
      console.error(`usage: corrupt state file quarantined to ${loaded.quarantined}`);
    }
  }

  /**
   * @sps usage.UsageTracker.getQuarantined
   * @what Report where a corrupt state file was moved at load time (G11).
   * @params none
   * @sideEffects none
   * @returns {string | null} The quarantine path, or null when the file was clean.
   */
  getQuarantined(): string | null {
    return this.quarantinedPath;
  }

  /**
   * @sps usage.UsageTracker.flush
   * @what Cancel any debounced save and write the totals now (G12: called on
   *       quit and by tests that verify persistence immediately).
   * @params none
   * @sideEffects Writes the state file.
   * @returns {void}
   */
  flush(): void {
    this.saver.flush();
  }

  /**
   * @sps usage.UsageTracker.entry
   * @what Get or create the counter entry for a project.
   * @params {string} project - Project key.
   * @sideEffects Creates a zeroed entry when missing.
   * @returns {UsageEntry} The project's counters.
   */
  private entry(project: string): UsageEntry {
    if (!this.totals[project]) {
      this.totals[project] = { sessions: 0, requests: 0, outputBytes: 0, estTokens: 0 };
    }
    return this.totals[project];
  }

  /**
   * @sps usage.UsageTracker.recordSession
   * @what Count one agent session start for a project.
   * @params {string} project - Project key.
   * @sideEffects Updates the in-memory totals and schedules a debounced save (G12).
   * @returns {void}
   */
  recordSession(project: string): void {
    this.entry(project).sessions++;
    this.saver.schedule();
  }

  /**
   * @sps usage.UsageTracker.recordRequest
   * @what Count one outbound request (prompt or delegated instruction) for a project.
   * @params {string} project - Project key.
   * @sideEffects Updates the in-memory totals and schedules a debounced save (G12).
   * @returns {void}
   */
  recordRequest(project: string): void {
    this.entry(project).requests++;
    this.saver.schedule();
  }

  /**
   * @sps usage.UsageTracker.recordOutput
   * @what Count received output bytes and refresh the token estimate.
   * @params {string} project - Project key.
   * @params {number} bytes - Byte length of the output chunk.
   * @sideEffects Updates the in-memory totals and schedules a debounced save (G12).
   * @returns {void}
   */
  recordOutput(project: string, bytes: number): void {
    const e = this.entry(project);
    e.outputBytes += bytes;
    e.estTokens = Math.ceil(e.outputBytes / BYTES_PER_TOKEN);
    this.saver.schedule();
  }

  /**
   * @sps usage.UsageTracker.recordTokens
   * @what Accumulate real token counts reported by an API provider (G14).
   *       CLI sessions never call this — they keep estimates (R4).
   * @params {string} project - Project key.
   * @params {{prompt: number, completion: number, total: number}} counts - Provider-reported counts.
   * @sideEffects Updates the in-memory totals and schedules a debounced save (G12).
   * @returns {void}
   */
  recordTokens(project: string, counts: { prompt: number; completion: number; total: number }): void {
    const e = this.entry(project);
    const cur = e.real ?? { prompt: 0, completion: 0, total: 0 };
    e.real = {
      prompt: cur.prompt + (Number(counts.prompt) || 0),
      completion: cur.completion + (Number(counts.completion) || 0),
      total: cur.total + (Number(counts.total) || 0),
    };
    this.saver.schedule();
  }

  /**
   * @sps usage.UsageTracker.save
   * @params none
   * @what Write the totals to the state file atomically (G11: tmp + rename),
   *       creating the data directory if needed.
   * @sideEffects Writes the JSON state file via storeIo.saveJsonAtomic.
   * @returns {void}
   */
  save(): void {
    try {
      saveJsonAtomic(this.filePath, this.totals);
    } catch { /* best-effort: usage loss must never break the app */ }
  }

  /**
   * @sps usage.UsageTracker.totals
   * @params none
   * @what Read a snapshot of all per-project totals.
   * @sideEffects none
   * @returns {UsageTotals} Shallow copy of the counters.
   */
  totalsSnapshot(): UsageTotals {
    return JSON.parse(JSON.stringify(this.totals)) as UsageTotals;
  }
}