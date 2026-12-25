/**
 * tree-library.ts — What a tree file says about itself, so a person can choose
 * one from a list instead of typing a path, and can see before a loop starts
 * what the tree needs to do what it promises. A tree describes itself in its
 * header comments, all optional:
 *
 *   # title: Story & Novel Writing
 *   # about: Writes a story one chapter per pass.
 *   # example: A lighthouse keeper gets letters from the future.
 *   # files: story/                    (where the results go)
 *   # web: Research, FactCheck         (the agents that need web access)
 *   # you: answer the questions        (what the owner does between passes)
 *   # loop: tools=write pause=yes      (the suggested loop setup)
 *   # gate: npm test                   (a check the app runs after each pass)
 *
 * The loop setup is only a suggestion the owner can take with one click; a
 * file never turns tools on by itself.
 */
import { readdirSync, readFileSync } from 'fs';
import * as path from 'path';
import { parseNexus } from './nexus-tree';
import { ToolAccess, normalizeToolAccess } from './loop-tools';
import { headerGates } from './relay';

/** What a tree file says about itself. */
export interface TreeInfo {
  title: string;
  about: string;
  /** An objective to start from ('' when the file gives none). */
  example: string;
  /** Where the results go ('' = only in the replies). */
  files: string;
  /** The agents that need web access to do their part. */
  web: string[];
  /** What the owner does between passes ('' = nothing). */
  owner: string;
  /** The loop setup it was written for (null = it does not say). */
  loop: { tools: ToolAccess; pause: boolean } | null;
  gates: string[];
}

/** One tree file in the library. */
export interface TreeEntry extends TreeInfo {
  /** Path to load it with. */
  file: string;
  /** True for a file from the owner's project, false for one shipped with the app. */
  own: boolean;
  /** Names of the first agent's sub-agents, in the order they run. */
  stages: string[];
  /** Number of agents. */
  agents: number;
  /** Structural errors found when reading it. */
  errors: number;
}

/** Longest value kept from one header line. */
const LINE_MAX = 400;

/**
 * @sps treeLibrary.treeInfo
 * @what Read a tree file's description from its header comments. Without a title the project name or the file name is used; without an about line, the header's plain comment text.
 * @params {string} text - File contents.
 * @params {string} fileName - File name, for the fallback title.
 * @sideEffects none
 * @returns {TreeInfo} The description.
 */
export function treeInfo(text: string, fileName: string): TreeInfo {
  const said = new Map<string, string>();
  const plain: string[] = [];
  for (const raw of (text ?? '').split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('[')) break;
    if (!line.startsWith('#')) continue;
    const m = /^#\s*(title|about|example|files|web|you|loop|gate)\s*:\s*(.*)$/i.exec(line);
    if (m) said.set(m[1].toLowerCase(), m[2].trim().slice(0, LINE_MAX));
    else if (!line.startsWith('# ODC NEXUS agent tree')) plain.push(line.replace(/^#+\s*/, ''));
  }
  // @sps treeLibrary.treeInfo.get
  // @what One header value.
  // @params {string} key - Header name.
  // @sideEffects none
  // @returns {string} The value ('' when absent).
  const get = (key: string): string => said.get(key) ?? '';
  const project = /^\s*project\s*:\s*(.+)$/m.exec(text ?? '')?.[1].trim() ?? '';
  const words = (project || path.basename(fileName).replace(/\.nexus$/i, '')).replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[-_]+/g, ' ').trim();
  const loop = get('loop');
  return {
    title: get('title') || (words ? words[0].toUpperCase() + words.slice(1) : 'Untitled tree'),
    about: get('about') || plain.join(' ').trim().slice(0, LINE_MAX),
    example: get('example'), files: get('files'), owner: get('you'),
    web: get('web').split(',').map((n) => n.trim()).filter(Boolean),
    loop: loop ? { tools: normalizeToolAccess(/\btools=(\w+)/.exec(loop)?.[1]), pause: /\bpause=(yes|true|on)\b/.test(loop) } : null,
    gates: headerGates(text),
  };
}

/**
 * @sps treeLibrary.listTrees
 * @what List the `.nexus` files directly inside one folder with their descriptions, by title. A file that cannot be read is left out.
 * @params {string} dir - Absolute folder path.
 * @params {boolean} own - Whether the folder is the owner's project (false: shipped with the app).
 * @params {(name: string) => string} fileOf - Turns a file name into the path to load it with.
 * @sideEffects Reads the folder and its tree files.
 * @returns {TreeEntry[]} The entries (empty when the folder cannot be read).
 */
export function listTrees(dir: string, own: boolean, fileOf: (name: string) => string): TreeEntry[] {
  let names: string[] = [];
  try { names = readdirSync(dir).filter((n) => n.toLowerCase().endsWith('.nexus')); } catch { return []; }
  const out: TreeEntry[] = [];
  for (const name of names) {
    let text = '';
    try { text = readFileSync(path.join(dir, name), 'utf8'); } catch { continue; }
    const { doc, errors } = parseNexus(text);
    const root = doc.nodes.find((n) => !n.parent);
    out.push({
      ...treeInfo(text, name), file: fileOf(name), own, errors: errors.length, agents: doc.nodes.length,
      stages: root ? doc.nodes.filter((n) => n.parent === root.name).map((n) => n.name) : [],
    });
  }
  return out.sort((a, b) => a.title.localeCompare(b.title));
}
