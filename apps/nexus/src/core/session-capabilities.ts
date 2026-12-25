/**
 * session-capabilities.ts — Per-runtime CLI session capabilities (FOUNDATION.MD
 * §5 "rich CLI interaction modes"). Describes which allow-listed runtimes can
 * resume a prior session and how, plus their native slash commands, so the
 * session layer can offer resumption where the CLI supports it and degrade
 * gracefully where it does not. Claude Code has the richest native session
 * model (--continue / --resume <id>) and carries the full experience; the
 * registry is the shared abstraction future adapters plug into. No network I/O,
 * no process spawns — pure data + resolution.
 */

/** How a runtime resumes a prior CLI session. */
export interface ResumeSupport {
  /** Launch args that continue the most recent session; null when unsupported. */
  continueLast: string[] | null;
  /** Launch-args template that resumes one specific session; '{id}' is replaced. Null when unsupported. */
  resumeById: string[] | null;
}

/** What a runtime supports for rich CLI session modes. */
export interface SessionCapabilities {
  /** Runtime id these capabilities describe. */
  runtime: string;
  /** Session resumption support. */
  resume: ResumeSupport;
  /** Native slash commands the CLI understands (informational; surfaced by /help). */
  nativeCommands: string[];
  /** True when the CLI can hold a persistent interactive stdin session. */
  interactive: boolean;
}

/** Claude Code: the strongest native session model — continue-last and resume-by-id. */
const CLAUDE: SessionCapabilities = {
  runtime: 'claude',
  resume: { continueLast: ['--continue'], resumeById: ['--resume', '{id}'] },
  nativeCommands: ['/help', '/clear', '/model', '/compact', '/resume', '/review', '/cost', '/status', '/init', '/memory', '/bug', '/login', '/logout'],
  interactive: true,
};

/** Codex CLI: continue-last resumption only (codex resume); no documented resume-by-id flag. */
const CODEX: SessionCapabilities = {
  runtime: 'codex',
  resume: { continueLast: ['resume'], resumeById: null },
  nativeCommands: ['/help', '/status', '/diff', '/model', '/approvals'],
  interactive: true,
};

/**
 * @sps sessionCapabilities.unsupported
 * @params {string} runtime - Runtime identifier.
 * @what Build the default capabilities for a runtime with no resumable-session support.
 * @sideEffects none
 * @returns {SessionCapabilities} No resume args, no native commands, not interactive.
 */
function unsupported(runtime: string): SessionCapabilities {
  return { runtime, resume: { continueLast: null, resumeById: null }, nativeCommands: [], interactive: false };
}

/** The shared capability registry (id -> capabilities). Runtimes absent here are unsupported. */
export const CAPABILITIES: Record<string, SessionCapabilities> = {
  claude: CLAUDE,
  codex: CODEX,
};

/**
 * @sps sessionCapabilities.capabilitiesFor
 * @what Resolve a runtime id to its session capabilities, or an unsupported default.
 * @params {string} runtime - Runtime identifier (e.g. 'claude').
 * @sideEffects none
 * @returns {SessionCapabilities} The runtime's capabilities; unsupported runtimes get no resume and no commands.
 */
export function capabilitiesFor(runtime: string): SessionCapabilities {
  return CAPABILITIES[runtime] ?? unsupported(runtime);
}

/**
 * @sps sessionCapabilities.buildResumeArgs
 * @what Build the CLI launch args that resume a session for a runtime.
 * @params {SessionCapabilities} caps - The runtime's capabilities.
 * @params {'continue' | 'by-id'} mode - Continue the most recent session, or resume one by id.
 * @params {string} [sessionId] - Session id required for 'by-id' mode.
 * @sideEffects none
 * @returns {string[] | null} The resume args (with '{id}' substituted), or null when the runtime/mode cannot resume.
 */
export function buildResumeArgs(caps: SessionCapabilities, mode: 'continue' | 'by-id', sessionId?: string): string[] | null {
  if (mode === 'continue') {
    return caps.resume.continueLast ? [...caps.resume.continueLast] : null;
  }
  const id = (sessionId ?? '').trim();
  if (!id || !caps.resume.resumeById) return null;
  return caps.resume.resumeById.map((a) => a.split('{id}').join(id));
}
