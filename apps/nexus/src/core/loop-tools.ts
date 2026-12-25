/**
 * loop-tools.ts — Which tools a loop's sessions may use (owner request
 * 2026-12-24: loops send work to Claude Code, Codex, and local Strata, which
 * use their tools and report back; 2026-12-25: Strata with its own agent, so
 * also on the web). Pure rules only: the loop's Tools setting,
 * the nodes' Permissions, and the step decide ONE access level; each runtime
 * then gets its own native mode for that level (owner Q1: CLIs manage their
 * own permissions), never a bypass or full-access mode.
 */
import { NexusNode } from './nexus-tree';
import { EffectiveRuntime, DEFAULT_RUNTIME_TOKEN } from './runtime-registry';
import { childrenOf, planSteps, relayKind } from './relay';

/** What a session may do in the workspace: text only, read files, or edit files and run commands. */
export type ToolAccess = 'off' | 'read' | 'write';

/**
 * The steps of a loop pass that access depends on. 'lead' plans for its
 * sub-agents; 'solo' has none and does the work itself.
 */
export type LoopStep = 'lead' | 'solo' | 'task' | 'review' | 'negotiate' | 'synthesize';

/** How ODC runs a tool-using turn on a runtime. */
export type ToolDriver = 'claude' | 'codex' | 'strata' | 'api';

/** Permission modes from strictest to most permissive (chat options). */
const PERMISSION_ORDER = ['chat', 'ask', 'read', 'auto'];

/**
 * @sps loopTools.normalizeToolAccess
 * @what Coerce a stored or received Tools setting to a known level; anything unknown is 'off'.
 * @params {unknown} value - Candidate value.
 * @sideEffects none
 * @returns {ToolAccess} The level.
 */
export function normalizeToolAccess(value: unknown): ToolAccess {
  return value === 'read' || value === 'write' ? value : 'off';
}

/**
 * @sps loopTools.strictestPermission
 * @what The stricter of two permission modes (an unknown mode counts as the strictest), so neither the loop node's nor the working node's restriction can be widened by the other.
 * @params {string} a - First mode.
 * @params {string} b - Second mode.
 * @sideEffects none
 * @returns {string} The stricter mode (chat, ask, read, or auto).
 */
export function strictestPermission(a: string, b: string): string {
  return PERMISSION_ORDER[Math.max(0, Math.min(PERMISSION_ORDER.indexOf(a), PERMISSION_ORDER.indexOf(b)))];
}

/**
 * @sps loopTools.toolAccessFor
 * @what Decide one session's tool access. Only a task hop, or a loop node
 *       working without sub-agents, may edit; planning, reviewing,
 *       negotiating, and synthesizing read at most. 'Read only' caps at read;
 *       'Chat only' and 'Ask first' mean no tools, because a loop session has
 *       nobody to ask.
 * @params {ToolAccess} mode - The loop's Tools setting.
 * @params {string} permission - The permission mode that applies (strictestPermission).
 * @params {LoopStep} step - What the session does in the pass.
 * @sideEffects none
 * @returns {ToolAccess} The session's access level.
 */
export function toolAccessFor(mode: ToolAccess, permission: string, step: LoopStep): ToolAccess {
  if (mode === 'off' || (permission !== 'auto' && permission !== 'read')) return 'off';
  const works = step === 'task' || step === 'solo';
  return mode === 'write' && permission === 'auto' && works ? 'write' : 'read';
}

/**
 * @sps loopTools.toolDriverFor
 * @what Tell how ODC can run a tool-using turn on a runtime: Claude Code,
 *       Codex, and the Strata app bring their own tools; any other
 *       OpenAI-compatible endpoint uses the tools ODC runs for it.
 * @params {{id: string, api?: boolean, provider?: string, agentTools?: string[]}} rt - The runtime.
 * @sideEffects none
 * @returns {ToolDriver | null} The driver, or null when the runtime is text-only in loops.
 */
export function toolDriverFor(rt: Pick<EffectiveRuntime, 'id' | 'api' | 'provider' | 'agentTools'>): ToolDriver | null {
  if (rt.api) return rt.provider === 'anthropic' ? null : rt.agentTools ? 'strata' : 'api';
  return rt.id === 'claude' || rt.id === 'codex' ? rt.id : null;
}

/**
 * @sps loopTools.agentAbilities
 * @what Say in words what Strata's agent can do with the tools that are switched on in Strata.
 * @params {string[]} groups - Its tool groups (EffectiveRuntime.agentTools).
 * @sideEffects none
 * @returns {string} For example "look things up on the web, change files and run commands".
 */
export function agentAbilities(groups: string[]): string {
  const words = [groups.includes('search') ? 'look things up on the web' : groups.includes('fetch') ? 'open web pages' : '', groups.includes('files') ? 'change files' : '', groups.includes('shell') ? 'run commands' : ''].filter(Boolean);
  return words.length > 1 ? words.slice(0, -1).join(', ') + ' and ' + words[words.length - 1] : words[0] ?? 'read files';
}

/**
 * @sps loopTools.webAccess
 * @what Tell whether an agent on this runtime can look things up on the web with the given access: Claude Code only with its full tools, Strata's agent always (looking changes nothing), Codex when its own settings allow it.
 * @params {{id: string, api?: boolean, provider?: string, agentTools?: string[]}} rt - The runtime.
 * @params {ToolAccess} access - The session's access level.
 * @sideEffects none
 * @returns {'yes' | 'maybe' | 'no'} 'maybe' when it depends on settings Nexus does not see.
 */
export function webAccess(rt: Pick<EffectiveRuntime, 'id' | 'api' | 'provider' | 'agentTools'>, access: ToolAccess): 'yes' | 'maybe' | 'no' {
  const driver = toolDriverFor(rt);
  if (driver === 'strata') return access !== 'off' && rt.agentTools!.includes('search') ? 'yes' : 'no';
  if (access !== 'write') return 'no';
  return driver === 'claude' ? 'yes' : driver === 'codex' ? 'maybe' : 'no';
}

/**
 * @sps loopTools.flagValue
 * @what Read the value of one command-line flag from an argument list ("--flag value" or "--flag=value").
 * @params {string[]} args - Arguments.
 * @params {string} flag - Flag name including dashes.
 * @sideEffects none
 * @returns {string | undefined} The value, or undefined when absent.
 */
function flagValue(args: string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  if (i >= 0 && args[i + 1] && !args[i + 1].startsWith('-')) return args[i + 1];
  return args.find((a) => a.startsWith(flag + '='))?.slice(flag.length + 1);
}

/**
 * @sps loopTools.claudeToolArgs
 * @what Arguments for one tool-using Claude Code turn: print mode with a JSON
 *       event stream, the prompt on stdin. Write access uses Claude Code's own
 *       'auto' permission mode (its safety checks decide each action; where
 *       auto is unavailable Claude Code falls back to refusing what needs
 *       approval), or the --permission-mode the owner put in the runtime's
 *       launch args. Read access offers only Read, Grep, and Glob, no MCP
 *       servers, and denies the rest. A --model in the launch args is kept.
 *       (Verified against Claude Code 2.1.337, 2026-12-24.)
 * @params {'read' | 'write'} access - Access level.
 * @params {string[]} [launchArgs] - The runtime's configured launch args.
 * @sideEffects none
 * @returns {string[]} The arguments.
 */
export function claudeToolArgs(access: 'read' | 'write', launchArgs: string[] = []): string[] {
  const model = flagValue(launchArgs, '--model');
  const base = ['-p', '--output-format', 'stream-json', '--verbose', ...(model ? ['--model', model] : [])];
  return access === 'read'
    ? [...base, '--tools', 'Read,Grep,Glob', '--strict-mcp-config', '--permission-mode', 'dontAsk']
    : [...base, '--permission-mode', flagValue(launchArgs, '--permission-mode') ?? 'auto'];
}

/**
 * @sps loopTools.codexSandbox
 * @what Codex's own sandbox mode for an access level (never full access).
 * @params {'read' | 'write'} access - Access level.
 * @sideEffects none
 * @returns {'read-only' | 'workspace-write'} The sandbox mode.
 */
export function codexSandbox(access: 'read' | 'write'): 'read-only' | 'workspace-write' {
  return access === 'write' ? 'workspace-write' : 'read-only';
}

/**
 * @sps loopTools.loopRuntimeFor
 * @what Resolve the runtime a loop runs a node on. By default the machine's
 *       default runtime outranks saved values (owner 2026-12-09); a loop
 *       started with "each node's own runtime" keeps what the node says, so
 *       one loop can mix Claude Code, Codex, and Strata. A node saved as
 *       'default' always follows the machine default.
 * @params {string} saved - The node's saved runtime id.
 * @params {boolean} own - Whether the loop keeps each node's own runtime.
 * @params {(saved: string) => string} preferred - The machine-default-first rule.
 * @sideEffects none
 * @returns {string} The runtime id to use.
 */
export function loopRuntimeFor(saved: string, own: boolean, preferred: (saved: string) => string): string {
  return own && saved !== DEFAULT_RUNTIME_TOKEN ? saved : preferred(saved);
}

/**
 * @sps loopTools.readNote
 * @what The sentence added to a negotiation or synthesis prompt when that session can read the workspace.
 * @params {LoopStep} step - The step.
 * @params {ToolAccess} access - Its access level.
 * @sideEffects none
 * @returns {string} The note ('' without tools or for other steps).
 */
export function readNote(step: LoopStep, access: ToolAccess): string {
  if (access === 'off') return '';
  if (step === 'negotiate') return '\n\nYou can read the files in this workspace to check facts, but not change them or run commands.';
  if (step === 'synthesize') return '\n\nYou can read the files in this workspace, but not change them or run commands: check the reports against the real files before you decide.';
  return '';
}

/** One line of the loop preview: who runs, on what, with which tools. */
export interface LoopPreviewRow {
  node: string;
  step: LoopStep;
  runtime: string;
  access: ToolAccess;
  /** True when tools were asked for but this runtime is text-only in loops. */
  textOnly: boolean;
}

/**
 * @sps loopTools.loopPreview
 * @what List what one pass will run, in order, before anything starts: the
 *       loop node, then its sub-agents in tree order (paused ones left out),
 *       each with its runtime and tool access.
 * @params {NexusNode} root - The loop node.
 * @params {NexusNode[]} nodes - All tree nodes.
 * @params {{mode: ToolAccess, paused: string[], permissionOf: (node: string) => string, runtimeOf: (node: NexusNode) => string, driverOf: (runtime: string) => ToolDriver | null}} o - Loop settings and lookups.
 * @sideEffects none
 * @returns {LoopPreviewRow[]} The rows.
 */
export function loopPreview(root: NexusNode, nodes: NexusNode[], o: {
  mode: ToolAccess;
  paused: string[];
  permissionOf: (node: string) => string;
  runtimeOf: (node: NexusNode) => string;
  driverOf: (runtime: string) => ToolDriver | null;
}): LoopPreviewRow[] {
  const rows: LoopPreviewRow[] = [];
  const seen = new Set<string>();
  // @sps loopTools.loopPreview.add
  // @what Append one node's row.
  // @params {NexusNode} node - The node.
  // @params {LoopStep} step - Its step.
  // @sideEffects Appends to rows; mutates seen.
  // @returns {void}
  const add = (node: NexusNode, step: LoopStep): void => {
    seen.add(node.name);
    const runtime = o.runtimeOf(node);
    const wanted = toolAccessFor(o.mode, strictestPermission(o.permissionOf(root.name), o.permissionOf(node.name)), step);
    const able = o.driverOf(runtime) !== null;
    rows.push({ node: node.name, step, runtime, access: able ? wanted : 'off', textOnly: !able && wanted !== 'off' });
  };
  // @sps loopTools.loopPreview.down
  // @what Append a node's sub-agents, depth first in tree order.
  // @params {string} parent - The parent node name.
  // @sideEffects Appends to rows.
  // @returns {void}
  const down = (parent: string): void => {
    for (const s of planSteps(childrenOf(nodes, parent))) {
      if (s.type === 'negotiate') {
        if (![s.drafter.name, s.critic.name].some((n) => o.paused.includes(n))) { add(s.drafter, 'negotiate'); add(s.critic, 'negotiate'); }
      } else if (!o.paused.includes(s.node.name) && !seen.has(s.node.name)) {
        add(s.node, relayKind(s.node));
        down(s.node.name);
      }
    }
  };
  add(root, childrenOf(nodes, root.name).length ? 'lead' : 'solo');
  down(root.name);
  return rows;
}
