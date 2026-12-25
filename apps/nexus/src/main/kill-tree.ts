/**
 * kill-tree.ts — End a child process together with everything it started
 * (G15). Shared by sessions, tool turns, and gate commands.
 */
import { execFile, ChildProcess } from 'child_process';

/**
 * @sps killTree.winTreeKillArgs
 * @what Build the Windows taskkill arguments that end a whole process tree
 *       (G15: CLIs that start their own tools or shells would otherwise leave
 *       those processes running after Stop).
 * @params {number} pid - The direct child's process id.
 * @sideEffects none
 * @returns {string[]} taskkill arguments (tree, force, pid).
 */
export function winTreeKillArgs(pid: number): string[] {
  return ['/T', '/F', '/PID', String(pid)];
}

/**
 * @sps killTree.killProcessTree
 * @what Stop a CLI child and everything it started: on Windows the whole
 *       process tree is killed via taskkill (G15), falling back to a plain
 *       kill when taskkill cannot run; elsewhere the direct child is killed
 *       as before.
 * @params {ChildProcess} proc - The session's child process.
 * @sideEffects Kills the child process (tree-wide on Windows); may spawn taskkill.
 * @returns {void}
 */
export function killProcessTree(proc: ChildProcess): void {
  const pid = proc.pid;
  if (process.platform === 'win32' && pid !== undefined) {
    try {
      execFile('taskkill', winTreeKillArgs(pid), { shell: false, windowsHide: true }, (err) => {
        if (err) { try { proc.kill(); } catch { /* already gone */ } }
      });
      return;
    } catch { /* fall through to the plain kill */ }
  }
  try { proc.kill(); } catch { /* already gone */ }
}
