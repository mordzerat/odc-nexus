/**
 * workitems.ts — Convert AI (agent) output into kanban work items
 * (FOUNDATION.MD §5 Phase 2: "AI-output → work items … follow-up
 * checklists"). Pure parsing: extracts a title, keeps the full text as
 * notes, and pulls markdown-style follow-up checklist lines
 * (`- [ ] task` / `- [x] task`) into structured tasks. No side effects,
 * no I/O — the caller decides where the work item goes.
 */

/** One follow-up checklist task parsed from output text. */
export interface ParsedTask {
  text: string;
  done: boolean;
}

/** A work item parsed from AI output. */
export interface ParsedWorkItem {
  title: string;
  notes: string;
  tasks: ParsedTask[];
}

/** Maximum title length before truncation (keeps cards readable). */
export const TITLE_MAX = 80;

/** Matches markdown task lines: leading -, *, or digit., then [ ] or [x]. */
const TASK_LINE = /^\s*(?:[-*]|\d+[.)])\s*\[( |x|X)\]\s*(.+?)\s*$/;

/**
 * @sps workitems.parseWorkItem
 * @what Parse agent output into a work item: title from the first plain
 * line (or first task), full text as notes, and follow-up checklist tasks
 * from markdown task lines.
 * @params {string} text - Raw agent output text.
 * @sideEffects none
 * @returns {ParsedWorkItem} The parsed work item (title truncated to TITLE_MAX).
 */
export function parseWorkItem(text: string): ParsedWorkItem {
  const lines = (text ?? '').split(/\r?\n/);
  const tasks: ParsedTask[] = [];
  let titleLine = '';
  for (const line of lines) {
    const m = TASK_LINE.exec(line);
    if (m) {
      const t = m[2].trim();
      if (t) tasks.push({ text: t, done: m[1].toLowerCase() === 'x' });
      continue;
    }
    const plain = line.trim();
    if (!titleLine && plain) titleLine = plain;
  }
  let title = titleLine;
  if (!title && tasks.length) title = tasks[0].text;
  if (!title) title = 'Work item';
  if (title.length > TITLE_MAX) title = title.slice(0, TITLE_MAX - 1) + '…';
  return { title, notes: text ?? '', tasks };
}