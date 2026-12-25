/**
 * nexus-tree.ts — Parser and serializer for the declarative `.nexus` agent-tree
 * format (FOUNDATION.MD decision D9). Line-based, git-diffable, deterministic.
 *
 * Format:
 *   # comment
 *   project: <name>
 *   workspace: <relative path>
 *   [node Name] parent=<Name> runtime=<id> role=<role> worktree=<branch> negotiate=<Sibling> prompt="<text>"
 *
 *   runtime=default: run on this machine's default runtime (Settings →
 *   Default runtime); with none set, the first installed runtime (owner Q9,
 *   2026-12-11; resolution in runtime-registry resolveNodeRuntime).
 *
 *   negotiate=<Sibling>: this node drafts and <Sibling> critiques, round by
 *   round, until the critic ends a reply with `VERDICT: AGREE` (or the
 *   owner-configurable round cap is reached); only then do later siblings run.
 *
 *   Comments survive a save: header lines (`# gate: npm test`, `# about: …`,
 *   see tree-library.ts) stay at the top, and a comment above a node stays
 *   with that node. Inside quotes, \" is a quote, \n a line break, and \\ a
 *   backslash.
 */
import { isValidBranch } from './worktree';

/** The first line of every saved tree file. */
const FIRST_LINE = '# ODC NEXUS agent tree (declarative — FOUNDATION.MD D9)';

/** A single agent node declaration. */
export interface NexusNode {
  name: string;
  parent?: string;
  runtime: string;
  role?: string;
  prompt?: string;
  /** Worktree branch the node's sessions run in (per-node worktrees, Stage B). */
  worktree?: string;
  /** Sibling that critiques this node's drafts until it agrees (app-run negotiation). */
  negotiate?: string;
  /** Comment lines written above the node. */
  comments?: string[];
}

/** A parsed `.nexus` document. */
export interface NexusDoc {
  project?: string;
  workspace?: string;
  nodes: NexusNode[];
  /** The file's comment lines outside the nodes: gates, description, notes. */
  header?: string[];
}

/** Result of parsing: the document plus any structural errors found. */
export interface ParseResult {
  doc: NexusDoc;
  errors: string[];
}

const NODE_RE = /^\[\s*node\s+([A-Za-z_$][\w$-]*)\s*\]\s*(.*)$/;
const HEADER_RE = /^(project|workspace)\s*:\s*(.*)$/;
const ATTR_RE = /([A-Za-z]+)=(?:"((?:[^"\\]|\\[\s\S])*)"|(\S+))/g;
const KNOWN_ATTRS = new Set(['parent', 'runtime', 'role', 'prompt', 'worktree', 'negotiate']);

/**
 * @sps nexusTree.quote
 * @what Write text as a quoted attribute value on one line.
 * @params {string} text - The text.
 * @sideEffects none
 * @returns {string} The quoted value.
 */
function quote(text: string): string {
  return '"' + text.replace(/\r/g, '').replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n') + '"';
}

/**
 * @sps nexusTree.unquote
 * @what Undo quote(); a backslash before any other character stays as it is, so a hand-written file reads as written.
 * @params {string} text - The text between the quotes.
 * @sideEffects none
 * @returns {string} The plain text.
 */
function unquote(text: string): string {
  return text.replace(/\\(["\\n])/g, (_m, c: string) => (c === 'n' ? '\n' : c));
}

/**
 * @sps nexusTree.applyAttrs
 * @what Apply key=value attributes to a node, reporting unknown keys as errors.
 * @params {NexusNode} node - Node receiving attributes.
 * @params {string} text - Attribute text following the node header (or continuation line).
 * @params {string[]} errors - Accumulator for error messages.
 * @params {number} lineNo - 1-based source line number for error messages.
 * @sideEffects Mutates node and errors.
 * @returns {void}
 */
function applyAttrs(node: NexusNode, text: string, errors: string[], lineNo: number): void {
  ATTR_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  let matched = 0;
  while ((m = ATTR_RE.exec(text)) !== null) {
    matched++;
    const key = m[1];
    const value = m[2] !== undefined ? unquote(m[2]) : m[3];
    if (!KNOWN_ATTRS.has(key)) {
      errors.push(`line ${lineNo}: unknown attribute '${key}' on node '${node.name}'`);
      continue;
    }
    if (key === 'parent') node.parent = value;
    else if (key === 'runtime') node.runtime = value;
    else if (key === 'role') node.role = value;
    else if (key === 'prompt') node.prompt = value;
    else if (key === 'worktree') node.worktree = value;
    else if (key === 'negotiate') node.negotiate = value;
  }
  const leftover = text.replace(ATTR_RE, '').trim();
  if (matched === 0 && leftover) errors.push(`line ${lineNo}: cannot parse attribute text '${leftover}'`);
}

/**
 * @sps nexusTree.parseNexus
 * @what Parse `.nexus` text into a document, collecting structural and validation errors.
 * @params {string} text - File contents of a `.nexus` agent-tree file.
 * @sideEffects none
 * @returns {ParseResult} Parsed document plus all errors (empty array when valid).
 */
export function parseNexus(text: string): ParseResult {
  const doc: NexusDoc = { nodes: [] };
  const errors: string[] = [];
  let current: NexusNode | null = null;
  let comments: string[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line || line === FIRST_LINE) continue;
    if (line.startsWith('#')) { comments.push(line); continue; }
    const header = HEADER_RE.exec(line);
    if (header) {
      if (header[1] === 'project') doc.project = header[2].trim();
      else doc.workspace = header[2].trim();
      continue;
    }
    const nodeM = NODE_RE.exec(line);
    if (nodeM) {
      current = { name: nodeM[1], runtime: '' };
      if (comments.length) {
        if (doc.nodes.length) current.comments = comments;
        else doc.header = comments;
        comments = [];
      }
      doc.nodes.push(current);
      if (nodeM[2]) applyAttrs(current, nodeM[2], errors, i + 1);
      continue;
    }
    if (current) applyAttrs(current, line, errors, i + 1);
    else errors.push(`line ${i + 1}: content outside any node: '${line}'`);
  }
  if (comments.length) doc.header = [...(doc.header ?? []), ...comments];
  for (const n of doc.nodes) {
    if (!n.runtime) errors.push(`node '${n.name}': missing runtime`);
  }
  errors.push(...validateNexus(doc));
  return { doc, errors };
}

/**
 * @sps nexusTree.validateNexus
 * @what Check structural validity: unique names, existing parents, no parent
 *       cycles, valid worktree branches, and negotiation pairs (the partner
 *       must be another existing sibling, and no node may be in two pairs).
 * @params {NexusDoc} doc - Document to validate.
 * @sideEffects none
 * @returns {string[]} Error messages (empty when valid).
 */
export function validateNexus(doc: NexusDoc): string[] {
  const errors: string[] = [];
  const byName = new Map<string, NexusNode>();
  for (const n of doc.nodes) {
    if (byName.has(n.name)) errors.push(`duplicate node name '${n.name}'`);
    byName.set(n.name, n);
  }
  for (const n of doc.nodes) {
    if (n.parent !== undefined && !byName.has(n.parent)) {
      errors.push(`node '${n.name}': parent '${n.parent}' does not exist`);
    }
  }
  for (const n of doc.nodes) {
    const seen = new Set<string>([n.name]);
    let cur: NexusNode | undefined = n;
    while (cur && cur.parent !== undefined) {
      if (seen.has(cur.parent)) { errors.push(`node '${n.name}': parent cycle at '${cur.parent}'`); break; }
      seen.add(cur.parent);
      cur = byName.get(cur.parent);
    }
  }
  for (const n of doc.nodes) {
    if (n.worktree !== undefined && !isValidBranch(n.worktree)) {
      errors.push(`node '${n.name}': invalid worktree branch '${n.worktree}'`);
    }
  }
  const paired = new Map<string, string>();
  for (const n of doc.nodes) {
    if (n.negotiate === undefined) continue;
    const peer = byName.get(n.negotiate);
    if (n.negotiate === n.name) { errors.push(`node '${n.name}': cannot negotiate with itself`); continue; }
    if (!peer) { errors.push(`node '${n.name}': negotiate partner '${n.negotiate}' does not exist`); continue; }
    if ((peer.parent ?? '') !== (n.parent ?? '')) { errors.push(`node '${n.name}': negotiate partner '${n.negotiate}' must be a sibling (same parent)`); continue; }
    for (const who of [n.name, peer.name]) {
      if (paired.has(who)) errors.push(`node '${who}': already in a negotiation with '${paired.get(who)}'`);
    }
    paired.set(n.name, peer.name);
    paired.set(peer.name, n.name);
  }
  return errors;
}

/**
 * @sps nexusTree.serializeNexus
 * @what Render a document back to deterministic `.nexus` text (round-trip stable, comments included).
 * @params {NexusDoc} doc - Document to serialize.
 * @sideEffects none
 * @returns {string} `.nexus` file contents.
 */
export function serializeNexus(doc: NexusDoc): string {
  const out: string[] = [FIRST_LINE, ...(doc.header ?? [])];
  if (doc.project) out.push(`project: ${doc.project}`);
  if (doc.workspace) out.push(`workspace: ${doc.workspace}`);
  out.push('');
  for (const n of doc.nodes) {
    out.push(...(n.comments ?? []));
    const parts = [`[node ${n.name}]`];
    if (n.parent) parts.push(`parent=${n.parent}`);
    parts.push(`runtime=${n.runtime}`);
    if (n.role) parts.push(`role=${n.role}`);
    if (n.worktree) parts.push(`worktree=${n.worktree}`);
    if (n.negotiate) parts.push(`negotiate=${n.negotiate}`);
    if (n.prompt) parts.push(`prompt=${quote(n.prompt)}`);
    out.push(parts.join(' '));
  }
  return out.join('\n') + '\n';
}