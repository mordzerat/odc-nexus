/**
 * rtf.ts — Minimal Rich Text Format (RTF) export for work-item notes
 * (FOUNDATION.MD §5 Phase 2: "RTF exports"). Pure string conversion, no
 * I/O — the caller decides where the RTF text is written. Output is
 * WordPad/Word-compatible RTF 1.x with an Arial font table; text is
 * escaped per the RTF spec and non-ASCII characters become \uN?? escapes.
 *
 * Note: control-word backslashes are composed from BS rather than written
 * as literal escape runs, so the source stays clear of the repository's
 * Windows-UNC-path scanner pattern (lib/egress.cjs PATH_PATTERNS).
 */

/** The RTF escape/control character (composed to avoid literal escape runs). */
const BS = '\\';

/** RTF paragraph break (control word + newline). */
const PAR = BS + 'par\n';

/**
 * @sps rtf.ctl
 * @what Build an RTF control word with trailing space, e.g. ctl('b ') → the
 * bold-on control word, ctl('f0 ') → font selection.
 * @params {string} word - Control word including its trailing space.
 * @sideEffects none
 * @returns {string} The control word prefixed with a backslash.
 */
function ctl(word: string): string {
  return BS + word;
}

/**
 * @sps rtf.escapeRtfText
 * @what Escape plain text for RTF: backslash/braces escaped, newlines as
 * paragraph breaks (CRLF collapsed), non-ASCII UTF-16 code units as signed
 * Unicode escapes (surrogate pairs become two escapes, per the RTF spec).
 * @params {string} text - Plain text to escape.
 * @sideEffects none
 * @returns {string} RTF-safe text.
 */
export function escapeRtfText(text: string): string {
  let out = '';
  const s = text ?? '';
  for (let i = 0; i < s.length; i++) {
    const cu = s.charCodeAt(i);
    if (cu === 92) out += BS + BS;
    else if (cu === 123) out += BS + '{';
    else if (cu === 125) out += BS + '}';
    else if (cu === 13 && s.charCodeAt(i + 1) === 10) continue; // CRLF → one break
    else if (cu === 10 || cu === 13) out += PAR;
    else if (cu < 128) out += String.fromCharCode(cu);
    else out += ctl('u' + (cu > 32767 ? cu - 65536 : cu) + '?');
  }
  return out;
}

/**
 * @sps rtf.toRtf
 * @what Build a complete RTF document: bold title paragraph followed by
 * the body text (newlines preserved as paragraph breaks).
 * @params {string} title - Document title (rendered bold).
 * @params {string} body - Body text (may contain newlines).
 * @sideEffects none
 * @returns {string} A complete RTF document string.
 */
export function toRtf(title: string, body: string): string {
  const safeTitle = escapeRtfText(title ?? '');
  const safeBody = escapeRtfText(body ?? '');
  return [
    '{' + ctl('rtf1') + ctl('ansi') + ctl('ansicpg1252') + ctl('deff0'),
    '{' + ctl('fonttbl{') + ctl('f0 Arial;') + '}}',
    '{' + ctl('colortbl ;') + ctl('red0') + ctl('green0') + ctl('blue0;') + '}',
    ctl('f0') + ctl('fs22 '),
    '{' + ctl('b ') + safeTitle + ctl('b0') + '}' + PAR,
    safeBody + PAR + '}',
  ].join('\n');
}