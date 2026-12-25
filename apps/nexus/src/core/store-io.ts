/**
 * store-io.ts — Shared JSON store I/O (G11/G12, apps/nexus/SECURITY.md §4).
 * G11: every store writes atomically (tmp + rename) so a crash mid-write can
 * never truncate a live store, and a corrupt file is quarantined instead of
 * being silently reset and overwritten. G12: busy counters can debounce their
 * saves instead of rewriting whole files per output chunk.
 */
import * as fs from 'fs';
import * as path from 'path';

/**
 * @sps storeIo.renameOver
 * @what Put a finished temp file in place of the old one. On Windows a virus
 *       scanner or indexer can hold the old file open for a moment and the
 *       rename then fails; it is tried again for up to about a second, so a
 *       running loop is not lost to one unlucky save.
 * @params {string} tmp - The finished temp file.
 * @params {string} filePath - The file to replace.
 * @sideEffects Renames the file; may block briefly between tries.
 * @returns {void}
 * @throws {Error} When the rename keeps failing, or fails for another reason.
 */
function renameOver(tmp: string, filePath: string): void {
  for (let i = 1; ; i++) {
    try { fs.renameSync(tmp, filePath); return; } catch (e) {
      if (i > 10 || !['EPERM', 'EACCES', 'EBUSY'].includes((e as NodeJS.ErrnoException).code ?? '')) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, i * 15);
    }
  }
}

/**
 * @sps storeIo.writeFileAtomic
 * @what Write text atomically (tmp + rename) — for non-JSON store files
 *       (tree documents, build reports) where a crash mid-write must not
 *       truncate the live file (G11, same guarantee as saveJsonAtomic).
 * @params {string} filePath - Target file path.
 * @params {string} text - Content to write.
 * @sideEffects Creates the directory when needed; writes <file>.tmp and renames it onto filePath.
 * @returns {void}
 */
export function writeFileAtomic(filePath: string, text: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = filePath + '.tmp';
  fs.writeFileSync(tmp, text, 'utf8');
  renameOver(tmp, filePath);
}

/** Outcome of a safe JSON load. */
export interface JsonLoadResult<T> {
  /** True when a parsable document was loaded or the file is absent. */
  ok: boolean;
  /** The document; null when absent or quarantined. */
  doc: T | null;
  /** Where a corrupt file was moved aside (evidence preserved). */
  quarantined: string | null;
}

/**
 * @sps storeIo.saveJsonAtomic
 * @what Persist a JSON document atomically: write to <file>.tmp, then rename
 *       over the live file. A crash mid-write leaves either the old file or
 *       the new one — never a truncated half-write.
 * @params {string} filePath - Target JSON file path.
 * @params {unknown} doc - Document to serialise.
 * @sideEffects Creates the directory when needed; writes <file>.tmp and renames it onto filePath.
 * @returns {void}
 */
export function saveJsonAtomic(filePath: string, doc: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = filePath + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(doc, null, 2), 'utf8');
  renameOver(tmp, filePath);
}

/**
 * @sps storeIo.loadJsonSafe
 * @what Load a JSON document without risking silent data loss: a missing file
 *       loads as null (ok); a corrupt file is moved aside to
 *       <file>.corrupt-<ms> so the evidence survives and the next save cannot
 *       overwrite what was left.
 * @params {string} filePath - Source JSON file path.
 * @sideEffects none
 * @returns {JsonLoadResult<T>} Load outcome (doc null when absent or quarantined).
 */
export function loadJsonSafe<T>(filePath: string): JsonLoadResult<T> {
  let text: string;
  try {
    text = fs.readFileSync(filePath, 'utf8');
  } catch {
    return { ok: true, doc: null, quarantined: null };
  }
  try {
    return { ok: true, doc: JSON.parse(text) as T, quarantined: null };
  } catch {
    const corrupt = filePath + '.corrupt-' + Date.now();
    try {
      fs.renameSync(filePath, corrupt);
      return { ok: false, doc: null, quarantined: corrupt };
    } catch {
      return { ok: false, doc: null, quarantined: null };
    }
  }
}

/** A debounced save handle (G12): bursts of writes coalesce into one. */
export interface DebouncedSave {
  /** Queue a save (coalescing anything already queued). */
  schedule(): void;
  /** Cancel any queued save and write now. */
  flush(): void;
  /** True when a save is queued but not yet written. */
  pending(): boolean;
}

/**
 * @sps storeIo.debounceSave
 * @what Build a debounced saver: schedule() queues a write coalescing bursts;
 *       flush() writes immediately (used on quit and by tests); the timer never
 *       keeps a test process alive after flush.
 * @params {() => void} write - The synchronous write operation.
 * @params {number} [delayMs=1000] - Coalescing window in milliseconds.
 * @sideEffects The write callback runs on a timer or when flush is called.
 * @returns {DebouncedSave} schedule/flush/pending handle.
 */
export function debounceSave(write: () => void, delayMs = 1000): DebouncedSave {
  let timer: NodeJS.Timeout | null = null;
  // @sps storeIo.debounceSave.schedule
  // @what Queue a coalesced save delayMs from now.
  // @params none
  // @sideEffects May set a timer.
  // @returns {void}
  // @invariants At most one timer is ever pending.
  const schedule = (): void => {
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      try { write(); } catch { /* best-effort: store writes never crash the app */ }
    }, delayMs);
  };
  // @sps storeIo.debounceSave.flush
  // @what Cancel any queued save and write now.
  // @params none
  // @sideEffects Clears the timer; runs the write.
  // @returns {void}
  const flush = (): void => {
    if (timer) { clearTimeout(timer); timer = null; }
    try { write(); } catch { /* best-effort */ }
  };
  // @sps storeIo.debounceSave.pending
  // @what Report whether a save is queued.
  // @params none
  // @sideEffects none
  // @returns {boolean} True while a timer is pending.
  const pending = (): boolean => timer !== null;
  return { schedule, flush, pending };
}