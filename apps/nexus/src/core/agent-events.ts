/**
 * agent-events.ts — Turn the event streams of tool-using CLI agents into the
 * one small shape the loop timeline and loop record use. Formats captured from
 * Claude Code 2.1.337 (`-p --output-format stream-json`) and Codex 0.179.0
 * (`codex app-server`) on 2026-12-24. Unknown events are ignored, so a newer
 * CLI that adds event types keeps working.
 */
import { TokenUsage } from './openai-client';

/** Where a tool call stands; 'denied' = the runtime's own permissions refused it. */
export type ToolState = 'running' | 'ok' | 'failed' | 'denied';

/** One tool call of an agent, as reported back to ODC. */
export interface ToolEvent {
  id: string;
  /** The runtime's name for the tool (Bash, Edit, command, read_file, …). */
  tool: string;
  /** What it acted on: the command line or a workspace-relative file. */
  detail: string;
  state: ToolState;
}

/** Longest tool detail kept (characters). */
export const TOOL_DETAIL_CAP = 300;

/**
 * @sps agentEvents.relativizeRoot
 * @what Rewrite every spelling of the workspace root in a text (back or
 *       forward slashes, doubled backslashes, file URL, Git Bash drive form)
 *       to a workspace-relative one.
 * @params {string} text - Text that may contain absolute workspace paths.
 * @params {string} root - Absolute workspace root ('' = leave the text alone).
 * @sideEffects none
 * @returns {string} The text with the root removed ('.' where the root stood alone).
 */
export function relativizeRoot(text: string, root: string): string {
  const base = root.replace(/[\\/]+$/, '');
  if (!base || !text) return text;
  const fwd = base.replace(/\\/g, '/');
  const drive = /^([A-Za-z]):\//.exec(fwd);
  // Agents spell a Windows path their own way, however the root itself is written.
  const native = drive ? fwd.replace(/\//g, '\\') : base;
  const forms = [native.replace(/\\/g, '\\\\'), native, fwd, ...(drive ? [`/${drive[1]}${fwd.slice(2)}`] : [])];
  const alt = [...new Set(forms)].map((f) => f.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  const re = new RegExp(`(?:file:/{2,3})?(?:${alt})([\\\\/]+|(?![\\w.-]))`, drive ? 'gi' : 'g');
  return text.replace(re, (_m, sep: string) => (sep ? '' : '.'));
}

/**
 * @sps agentEvents.unwrapShell
 * @what Drop the shell wrapper Codex puts around a command (`pwsh.exe -Command '…'`, `bash -lc '…'`) so the timeline shows the command itself.
 * @params {string} command - Full command line.
 * @sideEffects none
 * @returns {string} The inner command, or the input when no wrapper is found.
 */
export function unwrapShell(command: string): string {
  const m = /^(?:"[^"]*[\\/])?(?:[^\s"]*[\\/])?(?:pwsh|powershell|bash|zsh|sh|cmd)(?:\.exe)?"?\s+(?:-(?:NoProfile|NonInteractive|NoLogo|l)\s+)*(?:-Command|-lc|-c|\/c)\s+([\s\S]+)$/i.exec(command.trim());
  if (!m) return command;
  const inner = m[1].trim();
  const q = inner[0];
  return (q === '"' || q === "'") && inner.length > 1 && inner.endsWith(q) ? inner.slice(1, -1) : inner;
}

/**
 * @sps agentEvents.tidyDetail
 * @what Shorten a tool detail for one timeline row: workspace-relative, no leading "cd into the workspace", one line, capped.
 * @params {string} text - Raw detail.
 * @params {string} root - Absolute workspace root.
 * @sideEffects none
 * @returns {string} The display text.
 */
export function tidyDetail(text: string, root: string): string {
  const t = relativizeRoot(text, root)
    .replace(/^\s*(?:cd|Set-Location)\s+(?:"\."|'\.'|\.)\s*(?:&&|;)\s*/i, '')
    .replace(/\s+/g, ' ').trim();
  return t.length > TOOL_DETAIL_CAP ? t.slice(0, TOOL_DETAIL_CAP - 1) + '…' : t;
}

/**
 * @sps agentEvents.claudeToolDetail
 * @what Pick the telling part of a Claude Code tool input (command, file, pattern, URL, …).
 * @params {Record<string, unknown>} input - The tool_use input.
 * @sideEffects none
 * @returns {string} The detail ('' when the input is empty).
 */
export function claudeToolDetail(input: Record<string, unknown>): string {
  for (const k of ['command', 'file_path', 'notebook_path', 'pattern', 'url', 'query', 'description', 'skill']) {
    if (typeof input[k] === 'string' && input[k]) return input[k] as string;
  }
  return Object.keys(input).length ? JSON.stringify(input) : '';
}

/** How a finished agent turn ended. */
export interface AgentResult {
  /** The agent's final message: its report. */
  text: string;
  ok: boolean;
  /** Why the turn failed ('' when it did not). */
  error: string;
  usage: TokenUsage | null;
}

/** Callbacks for a stream reader. */
export interface AgentSinks {
  onTool: (e: ToolEvent) => void;
  /** Text the agent writes along the way (the final message included). */
  onText: (text: string) => void;
  /** Something the owner should know about how the runtime started. */
  onNote: (text: string) => void;
}

/**
 * @sps agentEvents.ClaudeStream
 * @what Read a Claude Code stream-json output incrementally: tool calls and their results, text, and the final result.
 */
export class ClaudeStream {
  /** Set by the stream's `result` event; null when the process ended without one. */
  result: AgentResult | null = null;
  private buf = '';
  private open = new Map<string, { tool: string; detail: string }>();
  private denied = new Set<string>();

  /**
   * @sps agentEvents.ClaudeStream.constructor
   * @what Bind the reader to its callbacks.
   * @params {AgentSinks} sinks - Where events go.
   * @params {string} root - Absolute workspace root (details are shown relative to it).
   * @params {string} wantedMode - The permission mode that was requested.
   * @sideEffects none
   */
  constructor(private sinks: AgentSinks, private root: string, private wantedMode: string) { }

  /**
   * @sps agentEvents.ClaudeStream.push
   * @what Consume one stdout chunk; complete lines are handled, a partial last line waits for more.
   * @params {string} chunk - Raw text.
   * @sideEffects Calls the sinks; may set result.
   * @returns {void}
   */
  push(chunk: string): void {
    this.buf += chunk;
    const lines = this.buf.split('\n');
    this.buf = lines.pop() ?? '';
    for (const l of lines) this.line(l);
  }

  /**
   * @sps agentEvents.ClaudeStream.end
   * @params none
   * @what Handle a last line without a newline once the process has ended.
   * @sideEffects Calls the sinks; may set result.
   * @returns {void}
   */
  end(): void {
    const last = this.buf;
    this.buf = '';
    this.line(last);
  }

  /**
   * @sps agentEvents.ClaudeStream.line
   * @what Handle one JSON line; anything that is not a known event is ignored.
   * @params {string} raw - The line.
   * @sideEffects Calls the sinks; mutates the open-call map; may set result.
   * @returns {void}
   */
  private line(raw: string): void {
    let e: any;
    try { e = JSON.parse(raw); } catch { return; }
    if (!e || typeof e !== 'object') return;
    if (e.type === 'system') {
      if (e.subtype === 'permission_denied' && e.tool_use_id) this.denied.add(String(e.tool_use_id));
      if (e.subtype === 'init' && e.permissionMode && e.permissionMode !== this.wantedMode) {
        this.sinks.onNote(`Claude Code started in '${e.permissionMode}' permission mode instead of '${this.wantedMode}', so it will refuse actions that need approval`);
      }
      return;
    }
    if (e.type === 'result') {
      const u = e.usage ?? {};
      const prompt = (Number(u.input_tokens) || 0) + (Number(u.cache_read_input_tokens) || 0) + (Number(u.cache_creation_input_tokens) || 0);
      const completion = Number(u.output_tokens) || 0;
      const text = typeof e.result === 'string' ? e.result : '';
      const ok = !e.is_error && e.subtype === 'success';
      this.result = { text, ok, error: ok ? '' : (text || String(e.subtype ?? 'failed')), usage: prompt || completion ? { prompt, completion, total: prompt + completion } : null };
      return;
    }
    const content = e.message?.content;
    if (!Array.isArray(content)) return;
    for (const b of content) {
      if (e.type === 'assistant' && b.type === 'tool_use') {
        const call = { tool: String(b.name ?? 'tool'), detail: tidyDetail(claudeToolDetail(b.input ?? {}), this.root) };
        this.open.set(String(b.id), call);
        this.sinks.onTool({ id: String(b.id), ...call, state: 'running' });
      } else if (e.type === 'assistant' && b.type === 'text' && b.text && !e.parent_tool_use_id) {
        this.sinks.onText(String(b.text));
      } else if (e.type === 'user' && b.type === 'tool_result') {
        const id = String(b.tool_use_id);
        const call = this.open.get(id);
        if (!call) continue;
        this.open.delete(id);
        this.sinks.onTool({ id, ...call, state: this.denied.has(id) ? 'denied' : (b.is_error ? 'failed' : 'ok') });
      }
    }
  }
}

/**
 * @sps agentEvents.codexToolEvent
 * @what Map one Codex app-server item notification to a tool event (commands, file changes, MCP calls, web searches).
 * @params {string} method - 'item/started' or 'item/completed'.
 * @params {any} item - The notification's item.
 * @params {string} root - Absolute workspace root.
 * @sideEffects none
 * @returns {ToolEvent | null} The event, or null for items that are not tool calls.
 */
export function codexToolEvent(method: string, item: any, root: string): ToolEvent | null {
  if (!item || (method !== 'item/started' && method !== 'item/completed')) return null;
  let tool = '';
  let detail = '';
  if (item.type === 'commandExecution') {
    tool = 'command';
    // Codex also lists the command without its shell wrapper; `command` is the quoted full line.
    const inner = (Array.isArray(item.commandActions) ? item.commandActions : []).map((a: any) => String(a?.command ?? '')).filter(Boolean);
    detail = inner.join('; ') || unwrapShell(String(item.command ?? ''));
  }
  else if (item.type === 'fileChange') { tool = 'edit'; detail = (Array.isArray(item.changes) ? item.changes : []).map((c: any) => String(c?.path ?? '')).join(', '); }
  else if (item.type === 'mcpToolCall') { tool = `${item.server ?? 'mcp'}.${item.tool ?? 'tool'}`; }
  else if (item.type === 'webSearch') { tool = 'web search'; detail = String(item.query ?? ''); }
  else return null;
  const failed = item.status === 'failed' || (typeof item.exitCode === 'number' && item.exitCode !== 0);
  const state: ToolState = method === 'item/started' ? 'running' : item.status === 'declined' ? 'denied' : failed ? 'failed' : 'ok';
  return { id: String(item.id ?? ''), tool, detail: tidyDetail(detail, root), state };
}

/** Running totals of a session's tool calls (kept in the loop record). */
export interface ToolTally { calls: number; failed: number; denied: number }

/**
 * @sps agentEvents.countTool
 * @what Add one event to a tally (a call counts when it starts, its outcome when it ends).
 * @params {ToolTally} t - The tally.
 * @params {ToolEvent} e - The event.
 * @sideEffects Mutates t.
 * @returns {void}
 */
export function countTool(t: ToolTally, e: ToolEvent): void {
  if (e.state === 'running') t.calls += 1;
  else if (e.state === 'failed') t.failed += 1;
  else if (e.state === 'denied') t.denied += 1;
}
