/**
 * workspace-tools.ts — The file and command tools ODC runs for an API runtime
 * (local Strata, or another OpenAI-compatible endpoint) when a loop allows
 * tools. CLI agents bring their own tools and sandboxes; an API model has
 * none. Paths stay inside the workspace, .git and key files are off limits,
 * commands come from a short list, and every result is made safe for the
 * egress filter before it goes back to the model.
 *
 * This is a guard rail, not a sandbox: `npm test` or `node script.js` runs
 * workspace code with the user's own rights, and an agent that can edit files
 * can change what that code does. The UI and SECURITY.md say so.
 */
import * as fs from 'fs';
import * as path from 'path';
import { spawn, ChildProcess } from 'child_process';
import { scanPayload } from './egress';
import { relativizeRoot } from './agent-events';
import { resolveSpawnTarget } from './runtime-registry';
import { scopedChildEnv } from './child-env';

/** Caps that keep one result readable for a small local model. */
export const WORKSPACE_TOOL_LIMITS = {
  READ_LINES: 400,
  READ_CHARS: 40000,
  FILE_BYTES: 2 * 1024 * 1024,
  LIST_ENTRIES: 500,
  SEARCH_MATCHES: 100,
  SEARCH_FILES: 20000,
  COMMAND_CHARS: 12000,
  COMMAND_MS: 5 * 60 * 1000,
};

/** Stands in for an absolute local path in text a model sees; edits containing it are refused. */
export const HIDDEN_PATH = '[local path hidden by ODC]';

/** Folders never listed or searched. */
const SKIP_DIRS = new Set(['.git', 'node_modules']);
/** Files that usually hold credentials (templates such as .env.example are fine). */
const SECRET_FILE = /^(?:\.env(?:\..+)?|.+\.(?:pem|key|pfx|p12|keystore)|id_(?:rsa|dsa|ecdsa|ed25519)|credentials(?:\.json)?|\.npmrc|\.netrc|\.pypirc)$/i;
const SECRET_FILE_OK = /\.(?:example|sample|template)$/i;
const TAIL = '[^\\s"\'`<>|*?,;()[\\]{}]*';
/** Absolute local paths, matched to their end (lib/egress.cjs decides what counts; these only remove it). */
const PATH_MASKS = [
  new RegExp(`()\\b[A-Za-z]:(?:\\\\|/(?!/))${TAIL}`, 'g'),
  new RegExp(`(^|[\\s'"\`(=,[])\\\\{2,4}[A-Za-z0-9._$-]{2,}\\\\{1,2}${TAIL}`, 'g'),
  new RegExp(`(^|[\\s'"\`(=,[])/(?:home|Users|root|Volumes)/${TAIL}`, 'g'),
  new RegExp(`(^|[\\s'"\`(=,[])/(?:mnt/[A-Za-z]/|[A-Za-z]/(?:Users|home|Documents|Windows|ProgramData|Program Files)\\b)${TAIL}`, 'g'),
];

/** A tool call ODC will not carry out; the message goes back to the model. */
export class ToolRefusal extends Error { }

/** What a tool call runs against. */
export interface WorkspaceToolContext {
  /** Absolute workspace root. */
  root: string;
  access: 'read' | 'write';
  /** Files this session created: the only ones it may delete (absent = none). */
  made?: Set<string>;
  /** Told about a running command so Stop can end it. */
  onChild?: (child: ChildProcess | null) => void;
  /** Ends a command that runs too long (whole process tree). */
  kill?: (child: ChildProcess) => void;
}

/** A finished tool call. */
export interface WorkspaceToolResult {
  state: 'ok' | 'failed' | 'denied';
  /** Text for the model, safe for the egress filter. */
  text: string;
}

/**
 * @sps workspaceTools.safeForModel
 * @what Make text safe to send to a model: workspace paths become relative,
 *       other absolute local paths become HIDDEN_PATH, and a text that still
 *       trips the egress filter (a secret) is withheld as a whole.
 * @params {string} text - Raw text.
 * @params {string} root - Absolute workspace root.
 * @sideEffects none
 * @returns {string} Text the egress filter accepts.
 */
export function safeForModel(text: string, root: string): string {
  let t = relativizeRoot(text, root);
  for (const re of PATH_MASKS) t = t.replace(re, (_m, lead: string) => lead + HIDDEN_PATH);
  const found = scanPayload([t]);
  const rules = [...found.secrets, ...found.localPaths];
  return rules.length ? `[withheld by ODC's egress filter: this text contains a ${rules.join(' and a ')}]` : t;
}

/**
 * @sps workspaceTools.resolveInside
 * @what Resolve a model-supplied path and prove it stays in the workspace:
 *       relative only, no escape through "..", links, or Windows short names
 *       and streams, and not inside .git.
 * @params {string} root - Absolute workspace root.
 * @params {unknown} given - The path the model asked for ('' or missing = the root).
 * @sideEffects Reads link targets from the filesystem.
 * @returns {{abs: string, rel: string}} Absolute path plus its workspace-relative form (forward slashes).
 * @throws {ToolRefusal} When the path leaves the workspace or is off limits.
 */
export function resolveInside(root: string, given: unknown): { abs: string; rel: string } {
  const raw = typeof given === 'string' && given.trim() ? given.trim() : '.';
  if (path.isAbsolute(raw) || /^[A-Za-z]:/.test(raw)) throw new ToolRefusal('use a path relative to the workspace root, for example src/index.js');
  const abs = path.resolve(root, raw);
  // Follow links from the deepest part that exists: a link inside the
  // workspace must not lead a read or write out of it.
  let probe = abs;
  let rest = '';
  while (!fs.existsSync(probe) && path.dirname(probe) !== probe) {
    // A dangling link does not "exist" but would still be followed by a write.
    try { if (fs.lstatSync(probe).isSymbolicLink()) throw new ToolRefusal(`'${raw}' is a broken link`); } catch (e) { if (e instanceof ToolRefusal) throw e; }
    rest = path.join(path.basename(probe), rest);
    probe = path.dirname(probe);
  }
  const real = path.join(fs.realpathSync.native(probe), rest);
  const rel = path.relative(fs.realpathSync.native(root), real);
  if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) throw new ToolRefusal(`'${raw}' is outside the workspace`);
  const parts = rel.split(path.sep).filter(Boolean);
  if (parts.some((p) => p.toLowerCase() === '.git')) throw new ToolRefusal('.git is off limits; use run_command with git status, git diff, or git log');
  if (parts.some((p) => p.includes(':') || p.includes('\0') || /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(p))) throw new ToolRefusal(`'${raw}' is not a usable file name`);
  return { abs: real, rel: parts.join('/') || '.' };
}

/**
 * @sps workspaceTools.commandProblem
 * @what Tell why an agent command may not run. Allowed: npm test, npm run
 *       <script>, node --test, node <workspace script>, and read-only git.
 *       Shell syntax, quotes, and paths outside the workspace are refused.
 *       No command on the list installs, publishes, commits, or pushes by
 *       itself; a script it runs can do whatever the user can.
 * @params {string} command - The command line.
 * @sideEffects none
 * @returns {string | null} The reason, or null when it may run.
 */
export function commandProblem(command: string): string | null {
  const t = command.trim();
  if (!t) return 'the command is empty';
  if (/[;&|`$()<>"'\r\n]/.test(t)) return 'no quotes, pipes, redirects, or chaining; run one plain command at a time';
  const [exe, ...args] = t.split(/\s+/);
  if (args.some((a) => path.isAbsolute(a) || /[A-Za-z]:[\\/]/.test(a) || /(?:^|[\\/=])\.\.(?:[\\/]|$)/.test(a))) return 'arguments must stay inside the workspace';
  if (exe === 'npm' && (args[0] === 'test' || (args[0] === 'run' && /^[\w:.-]+$/.test(args[1] ?? '')))) return null;
  if (exe === 'node' && (args[0] === '--test' || /^[\w.][\w./\\-]*\.[cm]?js$/.test(args[0] ?? ''))) return null;
  if (exe === 'git' && ['status', 'diff', 'log', 'show'].includes(args[0])) {
    return args.some((a) => /^--(?:output|ext-diff|textconv|no-index)/.test(a)) ? 'that git option is not allowed' : null;
  }
  return 'allowed commands: npm test, npm run <script>, node --test, node <script.js>, git status, git diff, git log, git show';
}

/** Tool descriptions as sent to the model. */
const DEFS: Array<{ name: string; write?: boolean; description: string; properties: Record<string, { type: string; description: string }>; required: string[] }> = [
  { name: 'list_files', description: 'List files and folders in the workspace.', properties: { path: { type: 'string', description: 'Folder, relative to the workspace root (default: the root)' }, recursive: { type: 'boolean', description: 'Include subfolders' } }, required: [] },
  { name: 'read_file', description: `Read a text file (up to ${WORKSPACE_TOOL_LIMITS.READ_LINES} lines per call).`, properties: { path: { type: 'string', description: 'File, relative to the workspace root' }, start_line: { type: 'integer', description: 'First line to read (default 1)' } }, required: ['path'] },
  { name: 'search_text', description: 'Find a text in the workspace files (not case-sensitive, no wildcards).', properties: { query: { type: 'string', description: 'Text to find' }, path: { type: 'string', description: 'Folder or file to search (default: everything)' } }, required: ['query'] },
  { name: 'write_file', write: true, description: 'Create a file or replace its whole content.', properties: { path: { type: 'string', description: 'File, relative to the workspace root' }, content: { type: 'string', description: 'The complete new content' } }, required: ['path', 'content'] },
  { name: 'replace_in_file', write: true, description: 'Replace one exact piece of text in a file. Prefer this for small edits.', properties: { path: { type: 'string', description: 'File, relative to the workspace root' }, old_text: { type: 'string', description: 'Exact text to replace; it must occur once' }, new_text: { type: 'string', description: 'Replacement text' } }, required: ['path', 'old_text', 'new_text'] },
  { name: 'delete_file', write: true, description: 'Delete a file you created yourself in this session, such as a helper script you no longer need.', properties: { path: { type: 'string', description: 'File, relative to the workspace root' } }, required: ['path'] },
  { name: 'run_command', write: true, description: 'Run one command in the workspace root: npm test, npm run <script>, node --test, node <script.js>, git status, git diff, git log, or git show.', properties: { command: { type: 'string', description: 'The command, without quotes or shell syntax' } }, required: ['command'] },
];

/**
 * @sps workspaceTools.workspaceToolDefs
 * @what The tool definitions offered for an access level, in the OpenAI function format.
 * @params {'read' | 'write'} access - Access level (read leaves out editing and commands).
 * @sideEffects none
 * @returns {object[]} Tool definitions.
 */
export function workspaceToolDefs(access: 'read' | 'write'): object[] {
  return DEFS.filter((d) => access === 'write' || !d.write).map((d) => ({
    type: 'function',
    function: { name: d.name, description: d.description, parameters: { type: 'object', properties: d.properties, required: d.required } },
  }));
}

/**
 * @sps workspaceTools.holdsSecrets
 * @what Tell by a file's name whether it usually holds credentials. Templates do not.
 * @params {string} rel - Workspace-relative path.
 * @sideEffects none
 * @returns {boolean} True for .env, key files, and the like.
 */
export function holdsSecrets(rel: string): boolean {
  const name = path.posix.basename(rel);
  return SECRET_FILE.test(name) && !SECRET_FILE_OK.test(name);
}

/**
 * @sps workspaceTools.refuseSecretFile
 * @what Refuse a file whose name says it usually holds credentials.
 * @params {string} rel - Workspace-relative path.
 * @sideEffects none
 * @returns {void}
 * @throws {ToolRefusal} When the name is on the list and is not a template.
 */
function refuseSecretFile(rel: string): void {
  if (holdsSecrets(rel)) throw new ToolRefusal(`${rel} usually holds credentials, so ODC does not open it for agents`);
}

/**
 * @sps workspaceTools.refusePlaceholder
 * @what Refuse new text that carries one of ODC's placeholders: writing it would replace the real content with the placeholder.
 * @params {string} text - Text the model wants to write.
 * @sideEffects none
 * @returns {void}
 * @throws {ToolRefusal} When the text contains HIDDEN_PATH or a withheld-text notice.
 */
function refusePlaceholder(text: string): void {
  if (text.includes(HIDDEN_PATH) || text.includes('[withheld by ODC')) throw new ToolRefusal('the text contains a placeholder ODC put in place of hidden content; edit around that part with replace_in_file instead');
}

/**
 * @sps workspaceTools.readText
 * @what Read a workspace text file, refusing folders, large or binary files, and files that usually hold credentials.
 * @params {string} abs - Absolute path (already checked by resolveInside).
 * @params {string} rel - Relative path for messages.
 * @sideEffects Reads the file.
 * @returns {Promise<string>} The content.
 * @throws {ToolRefusal} When ODC does not open the file (credentials, too large, binary).
 * @throws {Error} When there is no such file, or it is a folder.
 */
async function readText(abs: string, rel: string): Promise<string> {
  refuseSecretFile(rel);
  const st = await fs.promises.stat(abs).catch(() => null);
  if (!st) throw new Error(`${rel} does not exist`);
  if (!st.isFile()) throw new Error(`${rel} is a folder; use list_files`);
  if (st.size > WORKSPACE_TOOL_LIMITS.FILE_BYTES) throw new ToolRefusal(`${rel} is too large to read (${st.size} bytes)`);
  const buf = await fs.promises.readFile(abs);
  if (buf.subarray(0, 8000).includes(0)) throw new ToolRefusal(`${rel} is a binary file`);
  return buf.toString('utf8');
}

/**
 * @sps workspaceTools.walk
 * @what List files below a folder, depth first in name order, without following links or entering skipped folders.
 * @params {string} dir - Absolute folder.
 * @params {string} rel - Its relative path ('.' for the root).
 * @params {boolean} deep - Whether to enter subfolders.
 * @params {number} cap - Stop after this many entries.
 * @sideEffects Reads directories.
 * @returns {Promise<Array<{rel: string, dir: boolean}>>} Entries found.
 */
async function walk(dir: string, rel: string, deep: boolean, cap: number): Promise<Array<{ rel: string; dir: boolean }>> {
  const out: Array<{ rel: string; dir: boolean }> = [];
  const entries = await fs.promises.readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (out.length >= cap) break;
    if (e.isSymbolicLink() || (e.isDirectory() && SKIP_DIRS.has(e.name.toLowerCase()))) continue;
    const r = rel === '.' ? e.name : `${rel}/${e.name}`;
    out.push({ rel: r, dir: e.isDirectory() });
    if (deep && e.isDirectory()) out.push(...await walk(path.join(dir, e.name), r, true, cap - out.length));
  }
  return out;
}

/**
 * @sps workspaceTools.saveText
 * @what Write a text file, with CRLF line endings when the file had them before.
 * @params {string} abs - Absolute path (already checked by resolveInside).
 * @params {string} text - New content with LF line endings.
 * @params {boolean} crlf - Whether to store CRLF line endings.
 * @sideEffects Creates parent folders; writes the file.
 * @returns {Promise<void>} Resolves when written.
 */
async function saveText(abs: string, text: string, crlf: boolean): Promise<void> {
  await fs.promises.mkdir(path.dirname(abs), { recursive: true });
  const lf = text.replace(/\r\n/g, '\n');
  await fs.promises.writeFile(abs, crlf ? lf.replace(/\n/g, '\r\n') : lf, 'utf8');
}

/**
 * @sps workspaceTools.runCommand
 * @what Run one allowed command in the workspace root without a shell; it is stopped after COMMAND_MS.
 * @params {WorkspaceToolContext} ctx - Root plus child tracking.
 * @params {string} command - The command line.
 * @sideEffects Spawns the command.
 * @returns {Promise<WorkspaceToolResult>} Exit code and the tail of its output; failed when it exits non-zero.
 * @throws {ToolRefusal} When the command is not allowed.
 */
function runCommand(ctx: WorkspaceToolContext, command: string): Promise<WorkspaceToolResult> {
  const problem = commandProblem(command);
  if (problem) throw new ToolRefusal(problem);
  const [exe, ...args] = command.trim().split(/\s+/);
  const target = resolveSpawnTarget(exe);
  return new Promise((resolve) => {
    let out = '';
    let late = false;
    const child = spawn(target.cmd, [...target.argsPrefix, ...args], { cwd: ctx.root, shell: false, windowsHide: true, env: scopedChildEnv() });
    ctx.onChild?.(child);
    const timer = setTimeout(() => { late = true; if (ctx.kill) ctx.kill(child); else child.kill(); }, WORKSPACE_TOOL_LIMITS.COMMAND_MS);
    // @sps workspaceTools.runCommand.keep
    // @what Keep the tail of the command's combined output.
    // @params {Buffer} d - Output chunk.
    // @sideEffects Mutates out.
    // @returns {void}
    const keep = (d: Buffer): void => { out = (out + d.toString()).slice(-WORKSPACE_TOOL_LIMITS.COMMAND_CHARS); };
    // @sps workspaceTools.runCommand.done
    // @what Settle once: stop the timer, release the child, and report.
    // @params {boolean} ok - Whether the command succeeded.
    // @params {string} head - First line of the report.
    // @sideEffects Clears the timer; resolves the promise.
    // @returns {void}
    const done = (ok: boolean, head: string): void => {
      clearTimeout(timer);
      ctx.onChild?.(null);
      resolve({ state: ok ? 'ok' : 'failed', text: `${head}\n${out.trim()}`.trim() });
    };
    child.stdout?.on('data', keep);
    child.stderr?.on('data', keep);
    child.on('error', (e: Error) => done(false, `could not start: ${e.message}`));
    child.on('close', (code) => done(code === 0 && !late, late ? 'stopped: it ran longer than 5 minutes' : `exit code ${code}`));
  });
}

/**
 * @sps workspaceTools.call
 * @what Carry out one tool call with parsed arguments.
 * @params {WorkspaceToolContext} ctx - Root and access.
 * @params {string} name - Tool name.
 * @params {Record<string, unknown>} a - Arguments.
 * @sideEffects Reads or writes workspace files, or runs a command.
 * @returns {Promise<WorkspaceToolResult>} The raw result.
 * @throws {ToolRefusal} When the call is unknown or not allowed.
 * @throws {Error} When the line or text it names, or the file to edit, is not there.
 */
async function call(ctx: WorkspaceToolContext, name: string, a: Record<string, unknown>): Promise<WorkspaceToolResult> {
  const def = DEFS.find((d) => d.name === name);
  if (!def) throw new ToolRefusal(`there is no tool named '${name}'`);
  if (def.write && ctx.access !== 'write') throw new ToolRefusal(`${name} is not available: this step may only read`);
  for (const k of def.required) if (typeof a[k] !== 'string') throw new ToolRefusal(`${name} needs '${k}'`);
  if (name === 'run_command') return runCommand(ctx, String(a.command));
  const { abs, rel } = resolveInside(ctx.root, a.path);
  // Looking for something that is not there is an answer, not a mistake: a first pass always does it.
  if (!def.write && !fs.existsSync(abs)) return { state: 'ok', text: `${rel} does not exist` };
  if (name === 'list_files') {
    const cap = WORKSPACE_TOOL_LIMITS.LIST_ENTRIES;
    const found = await walk(abs, rel, a.recursive === true, cap);
    return { state: 'ok', text: (found.map((e) => e.rel + (e.dir ? '/' : '')).join('\n') || '(empty)') + (found.length >= cap ? `\n(first ${cap} entries)` : '') };
  }
  if (name === 'read_file') {
    const lines = (await readText(abs, rel)).replace(/\r\n/g, '\n').split('\n');
    const from = Math.max(1, Math.trunc(Number(a.start_line)) || 1);
    if (from > lines.length) throw new Error(`${rel} has only ${lines.length} lines`);
    const part = lines.slice(from - 1, from - 1 + WORKSPACE_TOOL_LIMITS.READ_LINES).join('\n').slice(0, WORKSPACE_TOOL_LIMITS.READ_CHARS);
    const last = from - 1 + part.split('\n').length;
    return { state: 'ok', text: `${rel}, lines ${from}-${last} of ${lines.length}:\n${part}` };
  }
  if (name === 'search_text') {
    const q = String(a.query).toLowerCase();
    if (!q) throw new ToolRefusal("search_text needs a non-empty 'query'");
    const files = fs.existsSync(abs) && fs.statSync(abs).isFile() ? [{ rel, dir: false }] : await walk(abs, rel, true, WORKSPACE_TOOL_LIMITS.SEARCH_FILES);
    const hits: string[] = [];
    for (const f of files) {
      if (f.dir || hits.length >= WORKSPACE_TOOL_LIMITS.SEARCH_MATCHES) continue;
      const text = await readText(path.join(ctx.root, f.rel), f.rel).catch(() => '');
      text.split(/\r?\n/).forEach((l, i) => { if (hits.length < WORKSPACE_TOOL_LIMITS.SEARCH_MATCHES && l.toLowerCase().includes(q)) hits.push(`${f.rel}:${i + 1}: ${l.trim().slice(0, 200)}`); });
    }
    return { state: 'ok', text: hits.join('\n') || 'no matches' };
  }
  if (rel === '.') throw new ToolRefusal(`${name} needs a file path`);
  if (name === 'delete_file') {
    if (!ctx.made?.has(rel)) throw new ToolRefusal('only files you created in this session can be deleted; name any other file in your report instead');
    await fs.promises.unlink(abs);
    ctx.made.delete(rel);
    return { state: 'ok', text: `deleted ${rel}` };
  }
  refuseSecretFile(rel);
  refusePlaceholder(String(name === 'write_file' ? a.content : a.new_text));
  const exists = fs.existsSync(abs);
  if (name === 'write_file') {
    const old = exists ? await readText(abs, rel) : '';
    await saveText(abs, String(a.content), old.includes('\r\n'));
    if (!exists) ctx.made?.add(rel);
    return { state: 'ok', text: `${exists ? 'replaced' : 'created'} ${rel}` };
  }
  const old = await readText(abs, rel);
  const text = old.replace(/\r\n/g, '\n');
  const find = String(a.old_text).replace(/\r\n/g, '\n');
  const count = find ? text.split(find).length - 1 : 0;
  if (count !== 1) throw new Error(count ? `old_text occurs ${count} times in ${rel}; include more of the surrounding text` : `old_text was not found in ${rel}; read the file again and copy it exactly`);
  const at = text.indexOf(find);
  await saveText(abs, text.slice(0, at) + String(a.new_text) + text.slice(at + find.length), old.includes('\r\n'));
  return { state: 'ok', text: `edited ${rel}` };
}

/**
 * @sps workspaceTools.runWorkspaceTool
 * @what Run one tool call from a model. Never throws: refusals and errors come
 *       back as text the model can act on, and every text is safe for the
 *       egress filter.
 * @params {WorkspaceToolContext} ctx - Root, access, and child tracking.
 * @params {string} name - Tool name.
 * @params {string} rawArgs - Arguments as the model sent them (JSON).
 * @sideEffects Reads or writes workspace files, or runs a command.
 * @returns {Promise<WorkspaceToolResult>} The result.
 */
export async function runWorkspaceTool(ctx: WorkspaceToolContext, name: string, rawArgs: string): Promise<WorkspaceToolResult> {
  let args: unknown;
  try { args = JSON.parse(rawArgs || '{}'); } catch { return { state: 'failed', text: 'the arguments were not valid JSON (possibly cut off); send the call again' }; }
  if (!args || typeof args !== 'object' || Array.isArray(args)) return { state: 'failed', text: 'the arguments must be a JSON object' };
  try {
    const r = await call(ctx, name, args as Record<string, unknown>);
    return { state: r.state, text: safeForModel(r.text, ctx.root) };
  } catch (e) {
    return { state: e instanceof ToolRefusal ? 'denied' : 'failed', text: safeForModel(`${e instanceof ToolRefusal ? 'not done' : 'error'}: ${(e as Error).message}`, ctx.root) };
  }
}
