/**
 * artifacts.ts — Work artifacts per card: text documents and PNG drawings
 * (FOUNDATION.MD §5 Phase 2: "drawings, documents"; §4.5: artifacts live
 * per-project inside the app's own data directory, never hidden OS
 * locations). Storage layout: <data>/artifacts/<project>/<card>/<name>.md
 * and .png. Names are sanitized to prevent path traversal; drawing
 * payloads are validated PNG data URLs with a size cap. No network I/O.
 */
import * as path from 'path';
import * as fs from 'fs';

/** Metadata for one stored artifact. */
export interface ArtifactMeta {
  /** Sanitized base name (without extension). */
  name: string;
  kind: 'doc' | 'drawing';
  sizeBytes: number;
  updatedAt: string;
}

/** PNG data-URL prefix accepted for drawings. */
const PNG_PREFIX = 'data:image/png;base64,';

/** Maximum decoded drawing size in bytes (8 MB base64 ≈ 6 MB binary). */
const MAX_DRAWING_BYTES = 8 * 1024 * 1024;

/**
 * @sps artifacts.safeName
 * @what Sanitize a file name segment: keep [A-Za-z0-9._-], strip leading/
 * trailing dots (so '..' can never survive), fallback 'untitled'.
 * @params {string} name - Raw name from the caller.
 * @sideEffects none
 * @returns {string} A safe single-segment base name.
 */
export function safeName(name: string): string {
  const s = (name ?? '')
    .replace(/[/\\:*?"<>|\s]+/g, '_')
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .replace(/^\.+/, '')
    .replace(/\.+$/, '');
  return s || 'untitled';
}

/**
 * @sps artifacts.ArtifactStore
 * @what Store and retrieve per-card text documents and PNG drawings inside
 * the app's own data directory.
 */
export class ArtifactStore {
  /**
   * @sps artifacts.ArtifactStore.constructor
   * @params {string} [rootDir] - Artifacts root (defaults to <app>/data/artifacts).
   * @sideEffects none
   * @what Point the store at a root directory.
   */
  constructor(private rootDir: string = path.resolve(__dirname, '..', '..', 'data', 'artifacts')) {}

  /**
   * @sps artifacts.ArtifactStore.dirFor
   * @what Resolve (and optionally create) the sanitized directory for a
   * project/card pair.
   * @params {string} project - Project key.
   * @params {string} cardId - Card identifier.
   * @params {boolean} [create] - Create the directory when missing.
   * @sideEffects May create directories.
   * @returns {string} The absolute directory path.
   * @throws {Error} When a path segment sanitizes to empty after traversal stripping.
   */
  private dirFor(project: string, cardId: string, create = false): string {
    const p = safeName(project);
    const c = safeName(cardId);
    if (!p || !c) throw new Error('invalid artifact path segment');
    const dir = path.join(this.rootDir, p, c);
    if (create) fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  /**
   * @sps artifacts.ArtifactStore.list
   * @what List stored artifacts (documents and drawings) for a card.
   * @params {string} project - Project key.
   * @params {string} cardId - Card identifier.
   * @sideEffects none
   * @returns {ArtifactMeta[]} Metadata for each artifact, sorted by name.
   */
  list(project: string, cardId: string): ArtifactMeta[] {
    const dir = this.dirFor(project, cardId);
    let entries: string[];
    try { entries = fs.readdirSync(dir); } catch { return []; }
    const out: ArtifactMeta[] = [];
    for (const e of entries) {
      const ext = path.extname(e);
      if (ext !== '.md' && ext !== '.png') continue;
      const st = fs.statSync(path.join(dir, e));
      out.push({
        name: path.basename(e, ext),
        kind: ext === '.md' ? 'doc' : 'drawing',
        sizeBytes: st.size,
        updatedAt: st.mtime.toISOString(),
      });
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * @sps artifacts.ArtifactStore.saveDoc
   * @what Save (or overwrite) a text document for a card.
   * @params {string} project - Project key.
   * @params {string} cardId - Card identifier.
   * @params {string} name - Document base name (sanitized).
   * @params {string} text - Document content.
   * @sideEffects Creates directories; writes the .md file.
   * @returns {ArtifactMeta} Metadata of the saved document.
   */
  saveDoc(project: string, cardId: string, name: string, text: string): ArtifactMeta {
    const dir = this.dirFor(project, cardId, true);
    const file = path.join(dir, safeName(name) + '.md');
    fs.writeFileSync(file, text ?? '', 'utf8');
    const st = fs.statSync(file);
    return { name: safeName(name), kind: 'doc', sizeBytes: st.size, updatedAt: st.mtime.toISOString() };
  }

  /**
   * @sps artifacts.ArtifactStore.loadDoc
   * @what Read a stored document's text.
   * @params {string} project - Project key.
   * @params {string} cardId - Card identifier.
   * @params {string} name - Document base name (sanitized).
   * @sideEffects none
   * @returns {string} The document content.
   * @throws {Error} When the document does not exist.
   */
  loadDoc(project: string, cardId: string, name: string): string {
    const file = path.join(this.dirFor(project, cardId), safeName(name) + '.md');
    if (!fs.existsSync(file)) throw new Error(`document '${name}' not found`);
    return fs.readFileSync(file, 'utf8');
  }

  /**
   * @sps artifacts.ArtifactStore.saveDrawing
   * @what Save (or overwrite) a PNG drawing from a data URL.
   * @params {string} project - Project key.
   * @params {string} cardId - Card identifier.
   * @params {string} name - Drawing base name (sanitized).
   * @params {string} dataUrl - PNG data URL (canvas.toDataURL output).
   * @sideEffects Creates directories; writes the .png file.
   * @returns {ArtifactMeta} Metadata of the saved drawing.
   * @throws {Error} When the payload is not a PNG data URL or exceeds the size cap.
   */
  saveDrawing(project: string, cardId: string, name: string, dataUrl: string): ArtifactMeta {
    if (!dataUrl || !dataUrl.startsWith(PNG_PREFIX)) throw new Error('drawings must be PNG data URLs');
    const b64 = dataUrl.slice(PNG_PREFIX.length);
    if (b64.length > MAX_DRAWING_BYTES) throw new Error('drawing exceeds size limit');
    const buf = Buffer.from(b64, 'base64');
    if (buf.length === 0) throw new Error('empty drawing payload');
    const dir = this.dirFor(project, cardId, true);
    const file = path.join(dir, safeName(name) + '.png');
    fs.writeFileSync(file, buf);
    const st = fs.statSync(file);
    return { name: safeName(name), kind: 'drawing', sizeBytes: st.size, updatedAt: st.mtime.toISOString() };
  }

  /**
   * @sps artifacts.ArtifactStore.loadDrawing
   * @what Read a stored drawing back as a PNG data URL.
   * @params {string} project - Project key.
   * @params {string} cardId - Card identifier.
   * @params {string} name - Drawing base name (sanitized).
   * @sideEffects none
   * @returns {string} The PNG data URL.
   * @throws {Error} When the drawing does not exist.
   */
  loadDrawing(project: string, cardId: string, name: string): string {
    const file = path.join(this.dirFor(project, cardId), safeName(name) + '.png');
    if (!fs.existsSync(file)) throw new Error(`drawing '${name}' not found`);
    return PNG_PREFIX + fs.readFileSync(file).toString('base64');
  }

  /**
   * @sps artifacts.ArtifactStore.remove
   * @what Delete one stored artifact.
   * @params {string} project - Project key.
   * @params {string} cardId - Card identifier.
   * @params {ArtifactMeta} meta - Artifact to remove (kind + name).
   * @sideEffects Deletes the file.
   * @returns {boolean} True when a file was removed.
   */
  remove(project: string, cardId: string, meta: ArtifactMeta): boolean {
    const ext = meta.kind === 'doc' ? '.md' : '.png';
    const file = path.join(this.dirFor(project, cardId), safeName(meta.name) + ext);
    if (!fs.existsSync(file)) return false;
    fs.unlinkSync(file);
    return true;
  }
}