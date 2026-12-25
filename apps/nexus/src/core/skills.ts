/**
 * skills.ts — Skills & plugins system (FOUNDATION.MD §4.4, §5 Phase 3).
 *
 * Skills are reusable instruction sets (name + description + body) that
 * can be composed into an agent's context. Plugins are declarative
 * manifests (JSON) installed into the app's own data directory: a plugin
 * may ship skills, but plugins never contain executable code — this
 * keeps the portable, security-first posture (SECURITY sub-policy).
 * State persists as JSON / files inside the app data directory.
 */
import * as path from 'path';
import * as fs from 'fs';
import { saveJsonAtomic, loadJsonSafe } from './store-io';
import { randomUUID } from 'crypto';

/** One reusable skill. */
export interface Skill {
  id: string;
  name: string;
  description: string;
  body: string;
  /** Built-in skills ship with the app and cannot be edited. */
  builtin: boolean;
  createdAt: string;
  updatedAt: string;
}

/** A plugin manifest (declarative; no executable code). */
export interface PluginManifest {
  id: string;
  name: string;
  version: string;
  description: string;
  /** Skills shipped by the plugin (installed as builtin skill copies). */
  skills?: Array<{ name: string; description?: string; body?: string }>;
}

/** An installed plugin: manifest plus its install path (runtime only). */
export interface InstalledPlugin {
  manifest: PluginManifest;
  /** Repository-relative-ish location under the app data dir. */
  location: string;
}

/**
 * @sps skills.builtinSkills
 * @what Build the built-in starter skills (always present, read-only).
 * @params none
 * @sideEffects none
 * @returns {Skill[]} The built-in skills.
 */
export function builtinSkills(): Skill[] {
  const now = new Date().toISOString();
  // @sps skills.builtinSkills.mk
  // @what Build one built-in skill record.
  // @params {string} name - Skill name.
  // @params {string} description - Short description.
  // @params {string} body - Instruction body.
  // @sideEffects none
  // @returns {Skill} The built-in skill.
  const mk = (name: string, description: string, body: string): Skill => ({
    id: 'builtin-' + name.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
    name, description, body, builtin: true, createdAt: now, updatedAt: now,
  });
  return [
    mk('Code Review', 'Read-only review discipline for reviewer agents.',
      'Review the workspace changes read-only. Report findings with file and line references, ordered by severity. Do not modify files.'),
    mk('Plan First', 'Require a written plan before implementation work.',
      'Before making changes, write a short plan: goal, steps, risks. Wait for the plan to be sane before implementing.'),
    mk('Test Gate', 'Verify with the repository gates before claiming done.',
      'Run the verification gates (build, tests, repo-map, SPS, policy) and report actual results. Never claim a test passed unless it ran.'),
  ];
}

/**
 * @sps skills.composeSkillContext
 * @what Compose enabled skills into one context block for an agent prompt.
 * @params {Skill[]} skills - The enabled skills (order preserved).
 * @sideEffects none
 * @returns {string} Context block ('' when no skills), bounded in length.
 */
export function composeSkillContext(skills: Skill[]): string {
  const list = (skills ?? []).filter((s) => s && s.body);
  if (!list.length) return '';
  const parts = list.map((s) => `### Skill: ${s.name}\n${s.description ? s.description + '\n' : ''}${s.body}`);
  return 'The following skills are enabled for this session. Follow them.\n\n' + parts.join('\n\n');
}

/**
 * @sps skills.validateManifest
 * @what Validate a plugin manifest object: required fields and shapes.
 * @params {unknown} obj - Parsed JSON value.
 * @sideEffects none
 * @returns {PluginManifest} The validated manifest.
 * @throws {Error} When required fields are missing or malformed.
 */
export function validateManifest(obj: unknown): PluginManifest {
  if (!obj || typeof obj !== 'object') throw new Error('manifest must be a JSON object');
  const m = obj as Record<string, unknown>;
  const id = typeof m.id === 'string' ? m.id.trim() : '';
  const name = typeof m.name === 'string' ? m.name.trim() : '';
  const version = typeof m.version === 'string' ? m.version.trim() : '';
  if (!id || !name || !version) throw new Error('manifest needs id, name, and version');
  if (!/^[A-Za-z0-9._-]+$/.test(id)) throw new Error('manifest id must be [A-Za-z0-9._-]');
  const skillsIn = Array.isArray(m.skills) ? m.skills : [];
  const skills = skillsIn.map((s) => {
    if (!s || typeof s !== 'object') throw new Error('plugin skill entries must be objects');
    const sk = s as Record<string, unknown>;
    const sname = typeof sk.name === 'string' ? sk.name.trim() : '';
    if (!sname) throw new Error('plugin skill needs a name');
    return {
      name: sname,
      description: typeof sk.description === 'string' ? sk.description : '',
      body: typeof sk.body === 'string' ? sk.body : '',
    };
  });
  return {
    id, name, version,
    description: typeof m.description === 'string' ? m.description : '',
    skills,
  };
}

/**
 * @sps skills.SkillStore
 * @what Manage skills (global, JSON-persisted) with built-in starters.
 */
export class SkillStore {
  private doc: Skill[] = [];
  private quarantinedPath: string | null = null;

  /**
   * @sps skills.SkillStore.constructor
   * @what Load persisted skills, merging built-in starters (always present).
   *       G11: a corrupt file is quarantined (moved aside) instead of being
   *       silently reset.
   * @params {string} [filePath] - JSON state path (defaults to <app>/data/skills.json).
   * @sideEffects Reads the state file when it exists; may rename a corrupt file aside.
   */
  constructor(private filePath: string = path.resolve(__dirname, '..', '..', 'data', 'skills.json')) {
    const loaded = loadJsonSafe<Skill[]>(this.filePath);
    this.doc = Array.isArray(loaded.doc) ? loaded.doc : [];
    this.quarantinedPath = loaded.quarantined;
    if (loaded.quarantined) console.error(`skills: corrupt state file quarantined to ${loaded.quarantined}`);
    // Built-ins are always available and win on id collision.
    const custom = this.doc.filter((s) => !s.builtin);
    this.doc = [...builtinSkills(), ...custom];
  }

  /**
   * @sps skills.SkillStore.getQuarantined
   * @what Report where a corrupt state file was moved at load time (G11).
   * @params none
   * @sideEffects none
   * @returns {string | null} The quarantine path, or null when the file was clean.
   */
  getQuarantined(): string | null {
    return this.quarantinedPath;
  }

  /**
   * @sps skills.SkillStore.save
   * @params none
   * @what Write custom skills to the state file atomically (G11: tmp + rename;
   *       built-ins are not persisted).
   * @sideEffects Writes the JSON state file via storeIo.saveJsonAtomic.
   * @returns {void}
   */
  save(): void {
    try {
      saveJsonAtomic(this.filePath, this.doc.filter((s) => !s.builtin));
    } catch { /* best-effort: skill loss must never break the app */ }
  }

  /**
   * @sps skills.SkillStore.list
   * @params none
   * @what Read a snapshot of all skills (built-ins first).
   * @sideEffects none
   * @returns {Skill[]} Deep copy of the skills.
   */
  list(): Skill[] {
    return JSON.parse(JSON.stringify(this.doc)) as Skill[];
  }

  /**
   * @sps skills.SkillStore.create
   * @what Add a custom skill.
   * @params {string} name - Skill name.
   * @params {string} description - Short description.
   * @params {string} body - Instruction body.
   * @sideEffects Persists the skill.
   * @returns {Skill} The created skill.
   * @throws {Error} When the name is empty or collides with another skill.
   */
  create(name: string, description: string, body: string): Skill {
    const n = name.trim();
    if (!n) throw new Error('skill name must not be empty');
    if (this.doc.some((s) => s.name.toLowerCase() === n.toLowerCase())) throw new Error(`skill '${n}' already exists`);
    const now = new Date().toISOString();
    const skill: Skill = {
      id: randomUUID(), name: n, description: description.trim(), body: body ?? '',
      builtin: false, createdAt: now, updatedAt: now,
    };
    this.doc.push(skill);
    this.save();
    return { ...skill };
  }

  /**
   * @sps skills.SkillStore.update
   * @what Edit a custom skill's fields (built-ins are read-only).
   * @params {string} id - Skill identifier.
   * @params {{name?: string, description?: string, body?: string}} patch - Fields to change.
   * @sideEffects Persists the change.
   * @returns {Skill} The updated skill.
   * @throws {Error} When the skill is missing or built-in.
   */
  update(id: string, patch: { name?: string; description?: string; body?: string }): Skill {
    const s = this.doc.find((x) => x.id === id);
    if (!s) throw new Error(`skill '${id}' not found`);
    if (s.builtin) throw new Error('built-in skills are read-only');
    if (patch.name !== undefined) {
      const n = patch.name.trim();
      if (!n) throw new Error('skill name must not be empty');
      if (this.doc.some((x) => x.id !== id && x.name.toLowerCase() === n.toLowerCase())) throw new Error(`skill '${n}' already exists`);
      s.name = n;
    }
    if (patch.description !== undefined) s.description = patch.description.trim();
    if (patch.body !== undefined) s.body = patch.body;
    s.updatedAt = new Date().toISOString();
    this.save();
    return { ...s };
  }

  /**
   * @sps skills.SkillStore.remove
   * @what Delete a custom skill (built-ins are read-only).
   * @params {string} id - Skill identifier.
   * @sideEffects Persists the removal.
   * @returns {boolean} True when a skill was removed.
   * @throws {Error} When the skill is built-in.
   */
  remove(id: string): boolean {
    const s = this.doc.find((x) => x.id === id);
    if (!s) return false;
    if (s.builtin) throw new Error('built-in skills are read-only');
    const i = this.doc.indexOf(s);
    this.doc.splice(i, 1);
    this.save();
    return true;
  }
}

/**
 * @sps skills.PluginStore
 * @what Manage declarative plugin manifests installed in the app data
 * directory (plugins/<id>/plugin.json). No executable code is ever run.
 */
export class PluginStore {
  /**
   * @sps skills.PluginStore.constructor
   * @params {string} [rootDir] - Plugins root (defaults to <app>/data/plugins).
   * @sideEffects none
   * @what Point the store at a root directory.
   */
  constructor(private rootDir: string = path.resolve(__dirname, '..', '..', 'data', 'plugins')) {}

  /**
   * @sps skills.PluginStore.list
   * @params none
   * @what List installed plugins by reading every plugin.json under the root.
   * @sideEffects none
   * @returns {InstalledPlugin[]} Installed plugins (invalid manifests skipped).
   */
  list(): InstalledPlugin[] {
    const out: InstalledPlugin[] = [];
    let ids: string[];
    try { ids = fs.readdirSync(this.rootDir); } catch { return out; }
    for (const id of ids) {
      const file = path.join(this.rootDir, id, 'plugin.json');
      try {
        const manifest = validateManifest(JSON.parse(fs.readFileSync(file, 'utf8')));
        out.push({ manifest, location: path.posix.join('data', 'plugins', id, 'plugin.json') });
      } catch { /* skip invalid manifests */ }
    }
    return out.sort((a, b) => a.manifest.id.localeCompare(b.manifest.id));
  }

  /**
   * @sps skills.PluginStore.install
   * @what Validate and install a plugin manifest from a JSON string.
   * @params {string} json - Raw manifest JSON.
   * @sideEffects Writes plugin.json under the plugins root.
   * @returns {InstalledPlugin} The installed plugin.
   * @throws {Error} When the JSON or manifest is invalid, or the id is unsafe.
   */
  install(json: string): InstalledPlugin {
    const manifest = validateManifest(JSON.parse(json));
    const dir = path.join(this.rootDir, manifest.id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'plugin.json'), JSON.stringify(manifest, null, 2), 'utf8');
    return { manifest, location: path.posix.join('data', 'plugins', manifest.id, 'plugin.json') };
  }

  /**
   * @sps skills.PluginStore.remove
   * @what Uninstall a plugin (delete its manifest directory).
   * @params {string} id - Plugin identifier.
   * @sideEffects Deletes the plugin directory.
   * @returns {boolean} True when a plugin was removed.
   */
  remove(id: string): boolean {
    if (!/^[A-Za-z0-9._-]+$/.test(id)) return false;
    const dir = path.join(this.rootDir, id);
    if (!fs.existsSync(dir)) return false;
    fs.rmSync(dir, { recursive: true, force: true });
    return true;
  }
}