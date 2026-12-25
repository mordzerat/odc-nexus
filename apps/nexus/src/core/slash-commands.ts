/**
 * slash-commands.ts — Slash-command parsing for rich CLI session modes
 * (FOUNDATION.MD §5). Input lines beginning with '/' are commands: a fixed set
 * of app-level commands is handled by Nexus itself (help, clear, new session,
 * resume, continue, stop, status); any other '/command' is treated as a native
 * command and forwarded to the agent. Lines without a leading slash are plain
 * messages. Pure parsing — no I/O — so it is fully unit-testable and shared by
 * the renderer and any future adapter.
 */

/** App-level commands Nexus handles itself (beyond forwarding to the CLI). */
export const APP_COMMANDS = ['help', 'clear', 'new', 'resume', 'continue', 'stop', 'status'] as const;

/** The union of app-level command names. */
export type AppCommand = (typeof APP_COMMANDS)[number];

/** The result of parsing one input line. */
export interface ParsedInput {
  /** 'app' = handled by Nexus, 'native' = forwarded to the agent, 'plain' = ordinary message. */
  kind: 'app' | 'native' | 'plain';
  /** Lower-cased command name without the leading slash ('' for plain input). */
  name: string;
  /** Remaining text after the command name (trimmed; '' when none). */
  args: string;
  /** The original, unmodified input line. */
  raw: string;
}

/**
 * @sps slashCommands.isAppCommand
 * @what Tell whether a command name is one Nexus handles itself.
 * @params {string} name - Lower-cased command name (no leading slash).
 * @sideEffects none
 * @returns {boolean} True for app-level commands.
 */
export function isAppCommand(name: string): boolean {
  return (APP_COMMANDS as readonly string[]).includes(name);
}

/**
 * @sps slashCommands.parseInput
 * @what Classify one input line as an app command, a native command, or a plain message.
 * @params {string} line - The raw input line.
 * @sideEffects none
 * @returns {ParsedInput} kind/name/args plus the original line; a lone '/' or empty name is plain.
 */
export function parseInput(line: string): ParsedInput {
  const trimmed = (line ?? '').trim();
  if (!trimmed.startsWith('/')) {
    return { kind: 'plain', name: '', args: trimmed, raw: line };
  }
  const body = trimmed.slice(1);
  const space = body.indexOf(' ');
  const name = (space === -1 ? body : body.slice(0, space)).toLowerCase();
  const args = space === -1 ? '' : body.slice(space + 1).trim();
  if (!name) {
    return { kind: 'plain', name: '', args: trimmed, raw: line };
  }
  return { kind: isAppCommand(name) ? 'app' : 'native', name, args, raw: line };
}