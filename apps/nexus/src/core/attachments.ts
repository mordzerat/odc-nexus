/**
 * attachments.ts — Chat attachments (owner Q10e, 2026-12-11; FOUNDATION §4.2
 * Quick Chat). The owner picks a file in a native dialog; Nexus attaches it to
 * the next Send as a fenced text block. Rules:
 *   - text files only (no NUL bytes, valid UTF-8), at most FILE_BYTES each;
 *   - at most MAX_FILES per message and TOTAL_CHARS of attachment text (CLI
 *     turns pass the prompt as one process argument, so the total stays well
 *     under the Windows command-line limit);
 *   - refused when the egress scanner finds a secret or an absolute local
 *     path in it — checked for every runtime, because CLI agents send what
 *     they receive directly to their providers (D6) and API payloads with
 *     those patterns would be blocked at send time anyway;
 *   - the label is the workspace-relative path when the file is inside the
 *     workspace, else the bare file name — never an absolute local path.
 * Pure functions; the IPC layer owns the dialog and the file read.
 */
import * as path from 'path';

/** Attachment caps (bytes per file, characters in total, files per message). */
export const ATTACH_LIMITS = {
  FILE_BYTES: 16384,
  TOTAL_CHARS: 24000,
  MAX_FILES: 3,
} as const;

/** Result of inspecting one picked file. */
export interface AttachmentCheck {
  ok: boolean;
  text?: string;
  error?: string;
}

/**
 * @sps attachments.inspectAttachment
 * @what Decide whether file bytes can be attached: within FILE_BYTES, no NUL
 *       byte (binary), and decodable as UTF-8 without replacement characters.
 * @params {Buffer} bytes - The file content (the caller reads at most FILE_BYTES + 1).
 * @params {number} size - The file's size on disk in bytes.
 * @sideEffects none
 * @returns {AttachmentCheck} ok with the text, or the refusal reason.
 */
export function inspectAttachment(bytes: Buffer, size: number): AttachmentCheck {
  if (size > ATTACH_LIMITS.FILE_BYTES) {
    return { ok: false, error: `file is ${Math.ceil(size / 1024)} KB — attachments are limited to ${ATTACH_LIMITS.FILE_BYTES / 1024} KB of text` };
  }
  if (bytes.includes(0)) return { ok: false, error: 'binary file — only text files can be attached' };
  const text = bytes.toString('utf8');
  if (text.includes('�')) return { ok: false, error: 'not UTF-8 text — only text files can be attached' };
  if (!text.trim()) return { ok: false, error: 'file is empty' };
  return { ok: true, text };
}

/**
 * @sps attachments.attachmentLabel
 * @what Label an attachment without disclosing local paths: the
 *       workspace-relative path (forward slashes) when the file is inside the
 *       workspace, else the bare file name.
 * @params {string} filePath - Absolute path of the picked file.
 * @params {string | null} workspace - Current workspace folder, if any.
 * @sideEffects none
 * @returns {string} The label.
 */
export function attachmentLabel(filePath: string, workspace: string | null): string {
  if (workspace) {
    const rel = path.relative(workspace, filePath);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) return rel.split(path.sep).join('/');
  }
  return path.basename(filePath);
}

/**
 * @sps attachments.formatAttachment
 * @what Format one attachment as a labelled fenced block; the fence is longer
 *       than any backtick run inside the text so the block cannot be closed early.
 * @params {string} label - Attachment label (see attachmentLabel).
 * @params {string} text - File text.
 * @sideEffects none
 * @returns {string} The block appended to the message.
 */
export function formatAttachment(label: string, text: string): string {
  const longest = Math.max(0, ...((text.match(/`+/g) ?? []).map((m) => m.length)));
  const fence = '`'.repeat(Math.max(3, longest + 1));
  return `[ATTACHMENT ${label}]\n${fence}\n${text.replace(/\s+$/, '')}\n${fence}`;
}

/**
 * @sps attachments.composeMessage
 * @what Append attachment blocks to the owner's message, refusing more than
 *       MAX_FILES blocks or more than TOTAL_CHARS of attachment text.
 * @params {string} message - The owner's typed message.
 * @params {string[]} blocks - Formatted attachment blocks, in pick order.
 * @sideEffects none
 * @returns {{ok: boolean, text?: string, error?: string}} The message to send, or why not.
 */
export function composeMessage(message: string, blocks: string[]): { ok: boolean; text?: string; error?: string } {
  if (blocks.length > ATTACH_LIMITS.MAX_FILES) return { ok: false, error: `at most ${ATTACH_LIMITS.MAX_FILES} attachments per message` };
  const total = blocks.reduce((n, b) => n + b.length, 0);
  if (total > ATTACH_LIMITS.TOTAL_CHARS) return { ok: false, error: `attachments total ${total} characters — the limit is ${ATTACH_LIMITS.TOTAL_CHARS}` };
  const msg = (message ?? '').trim();
  if (!blocks.length) return { ok: !!msg, text: msg, error: msg ? undefined : 'empty message' };
  return { ok: true, text: [msg || 'See the attached file(s).', ...blocks].join('\n\n') };
}
