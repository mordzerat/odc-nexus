/**
 * credentials.ts — Encrypted credential storage for API keys
 * (apps/nexus/SECURITY.md §4: never plaintext). Encryption is injected so
 * tests run without Electron; production uses Electron safeStorage.
 */
import * as path from 'path';
import { saveJsonAtomic, loadJsonSafe } from '../core/store-io';

/** Injectable encrypt/decrypt pair (identity in tests, safeStorage in prod). */
export interface CryptoPair {
  encrypt: (plain: string) => Buffer;
  decrypt: (blob: Buffer) => string;
}

/**
 * @sps credentials.CredentialStore
 * @what Store and retrieve per-id API keys encrypted at rest in the app data dir.
 */
export class CredentialStore {
  private blobs: Record<string, string> = {};
  private quarantinedPath: string | null = null;

  /**
   * @sps credentials.CredentialStore.constructor
   * @what Load the credential blob file and adopt the given crypto pair. G11:
   *       a corrupt blob file is quarantined (moved aside) instead of being
   *       silently reset — the keys inside it survive for manual recovery.
   * @params {CryptoPair} crypto - Encrypt/decrypt implementation.
   * @params {string} [filePath] - Blob path (defaults to <app>/data/credentials.enc).
   * @sideEffects Reads the blob file when it exists; may rename a corrupt file aside.
   */
  constructor(private crypto: CryptoPair, private filePath: string = path.resolve(__dirname, '..', '..', 'data', 'credentials.enc')) {
    const loaded = loadJsonSafe<Record<string, string>>(this.filePath);
    this.blobs = loaded.doc ?? {};
    this.quarantinedPath = loaded.quarantined;
    if (loaded.quarantined) console.error(`credentials: corrupt blob file quarantined to ${loaded.quarantined}`);
  }

  /**
   * @sps credentials.CredentialStore.getQuarantined
   * @what Report where a corrupt blob file was moved at load time (G11).
   * @params none
   * @sideEffects none
   * @returns {string | null} The quarantine path, or null when the file was clean.
   */
  getQuarantined(): string | null {
    return this.quarantinedPath;
  }

  /**
   * @sps credentials.CredentialStore.setKey
   * @what Encrypt and store a key for an id, then persist the blob file
   *       atomically (G11: tmp + rename).
   * @params {string} id - Credential id (e.g. 'anthropic').
   * @params {string} key - Plaintext key (never persisted unencrypted, never logged).
   * @sideEffects Writes the blob file via storeIo.saveJsonAtomic; on a failed write restores the previous in-memory value.
   * @returns {void}
   * @throws {Error} When the blob file cannot be written (the stored key is unchanged).
   */
  setKey(id: string, key: string): void {
    const had = Object.prototype.hasOwnProperty.call(this.blobs, id);
    const previous = this.blobs[id];
    this.blobs[id] = this.crypto.encrypt(key).toString('base64');
    try {
      saveJsonAtomic(this.filePath, this.blobs);
    } catch (e) {
      // A key that is not on disk would vanish at restart: roll the memory
      // copy back and let the caller report the failure.
      if (had) this.blobs[id] = previous; else delete this.blobs[id];
      throw e;
    }
  }

  /**
   * @sps credentials.CredentialStore.getKey
   * @what Decrypt and return a stored key.
   * @params {string} id - Credential id.
   * @sideEffects none
   * @returns {string} The plaintext key ('' when unset).
   */
  getKey(id: string): string {
    const blob = this.blobs[id];
    if (!blob) return '';
    try {
      return this.crypto.decrypt(Buffer.from(blob, 'base64'));
    } catch {
      return '';
    }
  }

  /**
   * @sps credentials.CredentialStore.hasKey
   * @what Tell whether a key is stored for an id.
   * @params {string} id - Credential id.
   * @sideEffects none
   * @returns {boolean} True when a decryptable key exists.
   */
  hasKey(id: string): boolean {
    return this.getKey(id) !== '';
  }
}