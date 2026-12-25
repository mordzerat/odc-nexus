/**
 * trackers.ts — Full usage trackers (FOUNDATION.MD §4.4 "Usage & Trackers",
 * §5 Phase 3 item 3). Extends the Phase 1 per-project usage counters with
 * dimensioned trackers: six built-ins (client, product, internal project,
 * chat project, build preset, build session) plus user-defined custom
 * trackers. All figures remain estimates (R4) — bytes/4 token guesses,
 * never billing truth. State persists as JSON inside the app's own data
 * directory. No network I/O.
 */
import * as path from 'path';
import { saveJsonAtomic, loadJsonSafe, debounceSave } from './store-io';

/** One tracker definition. */
export interface TrackerDef {
  id: string;
  name: string;
  /** Dimension names this tracker aggregates by. */
  dims: string[];
  /** Built-in trackers ship with the app and cannot be removed. */
  builtin: boolean;
}

/** Aggregated totals for one dimension tuple of one tracker. */
export interface TrackerTotals {
  /** Dimension values joined for display. */
  key: string;
  dims: Record<string, string>;
  sessions: number;
  requests: number;
  outputBytes: number;
  estTokens: number;
}

/** Per-project tracker context (labels applied to that project's usage). */
export interface TrackerContext {
  client: string;
  product: string;
}

/** Persisted tracker state. */
interface TrackerDoc {
  customs: TrackerDef[];
  contexts: Record<string, TrackerContext>;
  entries: Record<string, Record<string, TrackerTotals>>;
}

const BYTES_PER_TOKEN = 4;

/** The six built-in trackers (FOUNDATION.MD §5 Phase 3 item 3). */
export const BUILTIN_TRACKERS: TrackerDef[] = [
  { id: 'client', name: 'Client', dims: ['client'], builtin: true },
  { id: 'product', name: 'Product', dims: ['product'], builtin: true },
  { id: 'internal-project', name: 'Internal project', dims: ['internalProject'], builtin: true },
  { id: 'chat-project', name: 'Chat project', dims: ['chatProject'], builtin: true },
  { id: 'build-preset', name: 'Build preset', dims: ['buildPreset'], builtin: true },
  { id: 'build-session', name: 'Build session', dims: ['buildSession'], builtin: true },
];

/**
 * @sps trackers.trackerKey
 * @what Build the storage key for a dimension tuple (order follows dims).
 * @params {string[]} dims - Dimension names.
 * @params {Record<string, string>} values - Dimension values ('' → '(unset)').
 * @sideEffects none
 * @returns {string} The tuple key.
 */
export function trackerKey(dims: string[], values: Record<string, string>): string {
  return dims.map((d) => (values[d] && values[d].trim()) ? values[d].trim() : '(unset)').join('\u0001');
}

/**
 * @sps trackers.TrackerStore
 * @what Manage dimensioned usage trackers (built-in + custom) with
 * per-project label contexts and JSON persistence.
 */
export class TrackerStore {
  private doc: TrackerDoc = { customs: [], contexts: {}, entries: {} };
  private quarantinedPath: string | null = null;
  // G12: per-chunk aggregation coalesces into one debounced write per second
  // (plus a flush on quit) instead of a whole-file rewrite per output chunk.
  private saver = debounceSave(() => this.save());

  /**
   * @sps trackers.TrackerStore.constructor
   * @what Load persisted tracker state from the given file if present. G11: a
   *       corrupt file is quarantined instead of being silently reset.
   * @params {string} [filePath] - JSON state path (defaults to <app>/data/trackers.json).
   * @sideEffects Reads the state file when it exists; may rename a corrupt file aside.
   */
  constructor(private filePath: string = path.resolve(__dirname, '..', '..', 'data', 'trackers.json')) {
    const loaded = loadJsonSafe<Partial<TrackerDoc>>(this.filePath);
    const parsed = loaded.doc ?? {};
    this.doc = {
      customs: Array.isArray(parsed.customs) ? parsed.customs : [],
      contexts: parsed.contexts && typeof parsed.contexts === 'object' ? parsed.contexts : {},
      entries: parsed.entries && typeof parsed.entries === 'object' ? parsed.entries : {},
    };
    this.quarantinedPath = loaded.quarantined;
    if (loaded.quarantined) {
      console.error(`trackers: corrupt state file quarantined to ${loaded.quarantined}`);
    }
  }

  /**
   * @sps trackers.TrackerStore.getQuarantined
   * @what Report where a corrupt state file was moved at load time (G11).
   * @params none
   * @sideEffects none
   * @returns {string | null} The quarantine path, or null when the file was clean.
   */
  getQuarantined(): string | null {
    return this.quarantinedPath;
  }

  /**
   * @sps trackers.TrackerStore.flush
   * @what Cancel any debounced save and write the state now (G12: called on
   *       quit and by tests that verify persistence immediately).
   * @params none
   * @sideEffects Writes the state file.
   * @returns {void}
   */
  flush(): void {
    this.saver.flush();
  }

  /**
   * @sps trackers.TrackerStore.save
   * @params none
   * @what Write the tracker state to the file atomically (G11: tmp + rename),
   *       creating the data directory if needed.
   * @sideEffects Writes the JSON state file via storeIo.saveJsonAtomic.
   * @returns {void}
   */
  save(): void {
    try {
      saveJsonAtomic(this.filePath, this.doc);
    } catch { /* best-effort: tracker loss must never break the app */ }
  }

  /**
   * @sps trackers.TrackerStore.listTrackers
   * @params none
   * @what Read all tracker definitions (built-ins first, then customs).
   * @sideEffects none
   * @returns {TrackerDef[]} Deep copy of the definitions.
   */
  listTrackers(): TrackerDef[] {
    return JSON.parse(JSON.stringify([...BUILTIN_TRACKERS, ...this.doc.customs])) as TrackerDef[];
  }

  /**
   * @sps trackers.TrackerStore.createTracker
   * @what Define a custom tracker.
   * @params {string} name - Tracker name.
   * @params {string[]} dims - Dimension names (non-empty, unique).
   * @sideEffects Persists the definition.
   * @returns {TrackerDef} The created tracker.
   * @throws {Error} When the name is empty, dims are invalid, or the id collides.
   */
  createTracker(name: string, dims: string[]): TrackerDef {
    const n = name.trim();
    if (!n) throw new Error('tracker name must not be empty');
    const clean = (dims ?? []).map((d) => d.trim()).filter(Boolean);
    if (!clean.length) throw new Error('tracker needs at least one dimension');
    if (new Set(clean).size !== clean.length) throw new Error('duplicate dimensions');
    const id = 'custom-' + n.toLowerCase().replace(/[^a-z0-9]+/g, '-');
    if ([...BUILTIN_TRACKERS, ...this.doc.customs].some((t) => t.id === id)) throw new Error(`tracker '${n}' already exists`);
    const def: TrackerDef = { id, name: n, dims: clean, builtin: false };
    this.doc.customs.push(def);
    this.save();
    return { ...def };
  }

  /**
   * @sps trackers.TrackerStore.removeTracker
   * @what Delete a custom tracker and its entries (built-ins are fixed).
   * @params {string} id - Tracker identifier.
   * @sideEffects Persists the removal.
   * @returns {boolean} True when a tracker was removed.
   * @throws {Error} When the tracker is built-in.
   */
  removeTracker(id: string): boolean {
    if (BUILTIN_TRACKERS.some((t) => t.id === id)) throw new Error('built-in trackers cannot be removed');
    const i = this.doc.customs.findIndex((t) => t.id === id);
    if (i === -1) return false;
    this.doc.customs.splice(i, 1);
    delete this.doc.entries[id];
    this.save();
    return true;
  }

  /**
   * @sps trackers.TrackerStore.record
   * @what Record one usage event against a tracker's dimension tuple.
   * @params {string} trackerId - Tracker identifier.
   * @params {Record<string, string>} values - Dimension values.
   * @params {{session?: boolean, request?: boolean, bytes?: number}} ev - Event counters.
   * @sideEffects Updates the in-memory aggregation and schedules a debounced save (G12).
   * @returns {void}
   * @throws {Error} When the tracker is unknown.
   */
  record(trackerId: string, values: Record<string, string>, ev: { session?: boolean; request?: boolean; bytes?: number }): void {
    const def = [...BUILTIN_TRACKERS, ...this.doc.customs].find((t) => t.id === trackerId);
    if (!def) throw new Error(`tracker '${trackerId}' not found`);
    const byTracker = this.doc.entries[trackerId] ?? (this.doc.entries[trackerId] = {});
    const key = trackerKey(def.dims, values);
    const entry = byTracker[key] ?? (byTracker[key] = {
      key: def.dims.map((d) => (values[d] && values[d].trim()) ? values[d].trim() : '(unset)').join(' / '),
      dims: Object.fromEntries(def.dims.map((d) => [d, (values[d] ?? '').trim()])),
      sessions: 0, requests: 0, outputBytes: 0, estTokens: 0,
    });
    if (ev.session) entry.sessions++;
    if (ev.request) entry.requests++;
    if (ev.bytes) {
      entry.outputBytes += ev.bytes;
      entry.estTokens = Math.ceil(entry.outputBytes / BYTES_PER_TOKEN);
    }
    this.saver.schedule();
  }

  /**
   * @sps trackers.TrackerStore.totals
   * @what Read aggregated totals for a tracker, sorted by sessions desc.
   * @params {string} trackerId - Tracker identifier.
   * @sideEffects none
   * @returns {TrackerTotals[]} Deep copy of the totals rows.
   * @throws {Error} When the tracker is unknown.
   */
  totals(trackerId: string): TrackerTotals[] {
    if (![...BUILTIN_TRACKERS, ...this.doc.customs].some((t) => t.id === trackerId)) {
      throw new Error(`tracker '${trackerId}' not found`);
    }
    const rows = Object.values(this.doc.entries[trackerId] ?? {});
    return JSON.parse(JSON.stringify(rows)).sort((a: TrackerTotals, b: TrackerTotals) => b.sessions - a.sessions) as TrackerTotals[];
  }

  /**
   * @sps trackers.TrackerStore.setContext
   * @what Store the client/product labels applied to a project's usage.
   * @params {string} project - Project key.
   * @params {TrackerContext} ctx - The labels.
   * @sideEffects Persists the context.
   * @returns {void}
   */
  setContext(project: string, ctx: TrackerContext): void {
    this.doc.contexts[project] = { client: (ctx.client ?? '').trim(), product: (ctx.product ?? '').trim() };
    this.save();
  }

  /**
   * @sps trackers.TrackerStore.getContext
   * @what Read a project's tracker context.
   * @params {string} project - Project key.
   * @sideEffects none
   * @returns {TrackerContext} The labels (empty strings when unset).
   */
  getContext(project: string): TrackerContext {
    return { ...(this.doc.contexts[project] ?? { client: '', product: '' }) };
  }

  /**
   * @sps trackers.TrackerStore.snapshot
   * @params none
   * @what Read a deep-copy snapshot of the whole tracker state.
   * @sideEffects none
   * @returns {TrackerDoc} Deep copy.
   */
  snapshot(): TrackerDoc {
    return JSON.parse(JSON.stringify(this.doc)) as TrackerDoc;
  }
}