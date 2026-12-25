/**
 * notes.ts — Lightweight rich-notes parsing for work-item notes
 * (FOUNDATION.MD §5 Phase 2: "rich notes") and agent replies in the chat.
 * Pure parsing into blocks and inline tokens — deliberately minimal
 * markdown-lite: ATX headings, bullet/ordered lists, fenced code blocks,
 * tables, rules, paragraphs, and inline **bold**, *italic*, `code`, and links
 * to web pages. The
 * renderer turns tokens into DOM nodes (never innerHTML), so the text cannot
 * inject markup.
 */

/** One inline token: plain text, bold, italic, code, or a link to a web page. */
export interface InlineTok {
  t: 'text' | 'b' | 'i' | 'c' | 'a';
  x: string;
  /** Address of a link (kind 'a'). */
  href?: string;
}

/** One parsed notes block. */
export interface NoteBlock {
  kind: 'h' | 'p' | 'ul' | 'ol' | 'code' | 'table' | 'hr';
  /** Heading level 1–6 (only for kind 'h'). */
  level?: number;
  /** Per-line inline tokens (kinds 'h' and 'p'). */
  lines?: InlineTok[][];
  /** List items, each a line of inline tokens (kinds 'ul' and 'ol'). */
  items?: InlineTok[][];
  /** Nesting level per list item; only present when an item is indented. */
  depth?: number[];
  /** First number of an ordered list; only present when it is not 1. */
  start?: number;
  /** Cells per row, the header row first (kind 'table'). */
  rows?: InlineTok[][][];
  /** Raw code text (kind 'code'). */
  text?: string;
}

/** A web address; brackets inside it come in pairs. */
const ADDRESS = 'https?:\\/\\/(?:[^\\s<>()\\[\\]"`|*]|\\([^\\s<>()]*\\))+';
/** Inline marker pattern: **bold**, *italic*, `code`, [name](address), or a bare address (first match wins). A lone star in a sum or a file pattern (2 * 3, src/*.ts) is not a marker. */
const INLINE = new RegExp('(\\*\\*[^*\\n]+\\*\\*)|((?<![\\w*/])\\*(?![\\s*/]|\\.\\w)[^*\\n]+(?<![\\s/])\\*(?![\\w*/]|\\.\\w))|(`[^`\\n]+`)'
  + '|\\[(?<name>[^\\[\\]\\n]+)\\]\\(<?(?<to>' + ADDRESS + ')>?(?:\\s+"[^"\\n]*")?\\)|(?<bare>' + ADDRESS + ')', 'g');

/** A list item line: indentation, marker, text. */
const BULLET = /^(\s*)[-*]\s+(.*)$/;
const NUMBER = /^(\s*)(\d+)[.)]\s+(.*)$/;
/** A rule, and the line under a table's header. */
const RULE = /^\s*(-{3,}|\*{3,}|_{3,})\s*$/;
const TABLE_LINE = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;

/**
 * @sps notes.parseInline
 * @what Tokenize one line of notes text into bold/italic/code/link/text tokens.
 * Unclosed markers stay literal text. A link inside bold or italic text stays a link.
 * @params {string} line - One line of text.
 * @sideEffects none
 * @returns {InlineTok[]} The token list (never empty for non-empty input).
 */
export function parseInline(line: string): InlineTok[] {
  const toks: InlineTok[] = [];
  const src = line ?? '';
  let at = 0;
  for (const m of src.matchAll(INLINE)) {
    if (m.index > at) toks.push({ t: 'text', x: src.slice(at, m.index) });
    // A full stop or comma after a bare address belongs to the sentence.
    const hit = m.groups?.bare ? m[0].replace(/[.,;:!?']+$/, '') : m[0];
    if (m.groups?.name) toks.push({ t: 'a', x: m.groups.name.replace(/\*\*|`/g, ''), href: m.groups.to });
    else if (m.groups?.bare) toks.push({ t: 'a', x: hit, href: hit });
    else if (hit.startsWith('`')) toks.push({ t: 'c', x: hit.slice(1, -1) });
    else {
      const bold = hit.startsWith('**');
      const kind = bold ? 'b' : 'i';
      const inner = parseInline(bold ? hit.slice(2, -2) : hit.slice(1, -1));
      if (inner.some((t) => t.t === 'a')) toks.push(...inner.map((t): InlineTok => (t.t === 'text' ? { t: kind, x: t.x } : t)));
      else toks.push({ t: kind, x: bold ? hit.slice(2, -2) : hit.slice(1, -1) });
    }
    at = m.index + hit.length;
  }
  if (at < src.length) toks.push({ t: 'text', x: src.slice(at) });
  return toks;
}

/**
 * @sps notes.levels
 * @what Turn the indentation of list items into nesting levels (0 = outermost). A list that starts indented belongs to the item before it, so it starts at 1.
 * @params {number[]} indents - Leading spaces per item.
 * @sideEffects none
 * @returns {number[]} One level per item.
 */
function levels(indents: number[]): number[] {
  const steps = [...new Set(indents)].sort((a, b) => a - b);
  const base = steps[0] >= 2 ? 1 : 0;
  return indents.map((i) => base + steps.indexOf(i));
}

/**
 * @sps notes.tableCells
 * @what Split one table line into its cells.
 * @params {string} line - The line.
 * @sideEffects none
 * @returns {InlineTok[][]} The cells.
 */
function tableCells(line: string): InlineTok[][] {
  return line.trim().replace(/^\|/, '').replace(/\|$/, '').split(/(?<!\\)\|/).map((c) => parseInline(c.replace(/\\\|/g, '|').trim()));
}

/**
 * @sps notes.parseNotes
 * @what Parse notes text into blocks: fenced code, ATX headings, bullet
 * and ordered lists, tables, rules, and paragraphs (consecutive plain
 * lines, line breaks preserved).
 * @params {string} text - Raw notes text.
 * @sideEffects none
 * @returns {NoteBlock[]} The block list (empty for empty input).
 */
export function parseNotes(text: string): NoteBlock[] {
  const blocks: NoteBlock[] = [];
  const lines = (text ?? '').split(/\r?\n/);
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }
    // Fenced code block.
    if (line.trimStart().startsWith('```')) {
      const code: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trimStart().startsWith('```')) { code.push(lines[i]); i++; }
      i++; // closing fence (or EOF)
      blocks.push({ kind: 'code', text: code.join('\n') });
      continue;
    }
    // ATX heading.
    const h = /^(#{1,6})\s+(.*)$/.exec(line);
    if (h) {
      blocks.push({ kind: 'h', level: h[1].length, lines: [parseInline(h[2].trim())] });
      i++;
      continue;
    }
    if (RULE.test(line)) { blocks.push({ kind: 'hr' }); i++; continue; }
    // Table: a header line, the line under it, and the rows.
    if (line.includes('|') && TABLE_LINE.test(lines[i + 1] ?? '') && lines[i + 1].includes('|')) {
      const rows = [tableCells(line)];
      for (i += 2; i < lines.length && lines[i].trim() && lines[i].includes('|'); i++) rows.push(tableCells(lines[i]));
      blocks.push({ kind: 'table', rows });
      continue;
    }
    // Bullet list (including literal task lines like "- [ ] do thing") or ordered list.
    const pattern = BULLET.test(line) ? BULLET : NUMBER.test(line) ? NUMBER : null;
    if (pattern) {
      const items: InlineTok[][] = [];
      const indents: number[] = [];
      const start = pattern === NUMBER ? Number(NUMBER.exec(line)![2]) : 1;
      for (; i < lines.length && !RULE.test(lines[i]); i++) {
        const m = pattern.exec(lines[i]);
        if (!m) break;
        indents.push(m[1].replace(/\t/g, '    ').length);
        items.push(parseInline(m[m.length - 1]));
      }
      const block: NoteBlock = { kind: pattern === BULLET ? 'ul' : 'ol', items };
      const depth = levels(indents);
      if (depth.some((d) => d > 0)) block.depth = depth;
      if (start !== 1) block.start = start;
      blocks.push(block);
      continue;
    }
    // Paragraph: consecutive plain lines.
    const para: InlineTok[][] = [];
    while (i < lines.length && lines[i].trim()
      && !lines[i].trimStart().startsWith('```')
      && !/^#{1,6}\s/.test(lines[i])
      && !BULLET.test(lines[i])
      && !NUMBER.test(lines[i])
      && !RULE.test(lines[i])
      && !(para.length && lines[i].includes('|') && TABLE_LINE.test(lines[i + 1] ?? '') && lines[i + 1].includes('|'))) {
      para.push(parseInline(lines[i].trim()));
      i++;
    }
    blocks.push({ kind: 'p', lines: para });
  }
  return blocks;
}