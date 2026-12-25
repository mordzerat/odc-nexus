/**
 * file-open.ts — Open/Reveal safety rule for delivered files (G6).
 * Delivery cards are built from workspace changes after an agent exits, so an
 * agent that writes an executable gets an Open button unless this rule
 * refuses it: only paths inside known roots (workspace, app data) open, and
 * executable/script extensions are never opened — only revealed.
 */
import * as path from 'path';

/** Extensions that execute (or script) when opened; these are reveal-only. */
export const EXECUTABLE_EXTENSIONS: string[] = [
  '.exe', '.bat', '.cmd', '.ps1', '.psm1', '.lnk', '.js', '.mjs', '.cjs',
  '.vbs', '.vbe', '.jsj', '.wsf', '.wsh', '.msi', '.msp', '.sh', '.com',
  '.scr', '.pif', '.jar', '.app', '.command',
];

/** Result of the open-safety check. */
export interface OpenCheck {
  /** True when the file may be opened at all (not necessarily with Open). */
  ok: boolean;
  /** True for executable/script extensions: offer Reveal, never Open. */
  executable: boolean;
  /** Human-readable refusal reason when ok is false. */
  reason?: string;
}

/**
 * @sps fileOpen.checkOpenable
 * @what Decide whether a delivered file may be opened: the path must sit
 *       inside one of the allowed roots (or be a file the app itself wrote),
 *       and executable/script extensions are flagged reveal-only.
 * @params {string} filePath - Candidate path (as delivered).
 * @params {string[]} roots - Allowed directories (workspace, app data, …).
 * @params {string[]} [appProduced=[]] - Exact paths the app wrote itself.
 * @sideEffects none
 * @returns {OpenCheck} The verdict: ok/executable plus a refusal reason.
 */
export function checkOpenable(filePath: string, roots: string[], appProduced: string[] = []): OpenCheck {
  const resolved = path.resolve(filePath);
  const inRoots = roots.some((root) => {
    const rel = path.relative(path.resolve(root), resolved);
    return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
  });
  const produced = appProduced.some((p) => path.resolve(p) === resolved);
  if (!inRoots && !produced) {
    return { ok: false, executable: false, reason: 'file is outside the workspace and app data — it is not opened (use Reveal)' };
  }
  const ext = path.extname(resolved).toLowerCase();
  if (EXECUTABLE_EXTENSIONS.includes(ext)) {
    return { ok: true, executable: true, reason: 'executables and scripts are never opened — use Reveal' };
  }
  return { ok: true, executable: false };
}