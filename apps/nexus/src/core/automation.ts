/**
 * automation.ts — Automation layer: connectors, workflows, and triggers
 * (FOUNDATION.MD §4.4 "Automation", §5 Phase 3 item 1). Connectors are
 * explicit app-originated endpoint configurations (D6: such traffic passes
 * the egress chokepoint). Workflows are ordered step lists; triggers bind
 * events to workflows. State persists as JSON per project inside the app's
 * own data directory. This module performs no I/O beyond its own state
 * file — execution lives in the main process (main/ipc.ts).
 */
import * as path from 'path';
import { saveJsonAtomic, loadJsonSafe } from './store-io';
import { randomUUID } from 'crypto';

/** Connector kinds the app can originate traffic through. */
export type ConnectorKind = 'openai-compat' | 'anthropic';

/** One explicit connector configuration (per project). */
export interface ConnectorConfig {
  id: string;
  kind: ConnectorKind;
  baseUrl: string;
  model: string;
  /** Explicit per-project enable flag (routing requires it, §5 Phase 3). */
  enabled: boolean;
  note: string;
}

/** Actions a workflow step may perform (local, in-app effects). */
export type StepAction = 'notify' | 'create-card' | 'append-note' | 'start-agent';

/** One workflow step: an action plus string parameters. */
export interface WorkflowStep {
  action: StepAction;
  params: Record<string, string>;
}

/** A named, ordered workflow. */
export interface Workflow {
  id: string;
  name: string;
  steps: WorkflowStep[];
  createdAt: string;
  updatedAt: string;
}

/** Events a trigger can listen for. */
export type TriggerEvent = 'session-exit';

/** One trigger: event → workflow binding. */
export interface Trigger {
  id: string;
  event: TriggerEvent;
  workflowId: string;
  enabled: boolean;
}

/** Per-project automation state. */
export interface ProjectAutomation {
  connectors: ConnectorConfig[];
  workflows: Workflow[];
  triggers: Trigger[];
}

/** Per-project automation map. */
export type AutomationMap = Record<string, ProjectAutomation>;

/**
 * @sps automation.nowIso
 * @params none
 * @what Produce the current timestamp in ISO form.
 * @sideEffects none
 * @returns {string} ISO-8601 timestamp.
 */
function nowIso(): string {
  return new Date().toISOString();
}

/** The parameters a step can have. Only these end the value before them, so that a text may contain "x = 1". */
const STEP_KEY = /(?:^|\s)(text|title|notes|board|boardId|column|columnId|card|cardId|connection|connectorId|prompt)=/g;

/**
 * @sps automation.pickNamed
 * @what Find what a workflow step names: by id, or by its name in any case.
 * @params {T[]} list - Boards, columns or cards.
 * @params {string | undefined} want - Id or name; without one the first entry is meant.
 * @params {(x: T) => string} nameOf - Reads an entry's name.
 * @sideEffects none
 * @returns {T | undefined} The entry, or undefined when there is none.
 */
export function pickNamed<T extends { id: string }>(list: T[], want: string | undefined, nameOf: (x: T) => string): T | undefined {
  if (!want) return list[0];
  const name = want.trim().toLowerCase();
  return list.find((x) => x.id === want) ?? list.find((x) => nameOf(x).trim().toLowerCase() === name);
}

/**
 * @sps automation.parseWorkflowSteps
 * @what Parse workflow step lines of the form "action key=value key=value"
 * into structured steps. A value may contain spaces and runs to the next known
 * key. Unknown actions and malformed lines are skipped.
 * @params {string} text - Raw step lines (newline separated).
 * @sideEffects none
 * @returns {WorkflowStep[]} The parsed steps.
 */
export function parseWorkflowSteps(text: string): WorkflowStep[] {
  const steps: WorkflowStep[] = [];
  const actions = new Set<StepAction>(['notify', 'create-card', 'append-note', 'start-agent']);
  for (const rawLine of (text ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const sp = line.indexOf(' ');
    const action = (sp === -1 ? line : line.slice(0, sp)) as StepAction;
    if (!actions.has(action)) continue;
    const params: Record<string, string> = {};
    const rest = sp === -1 ? '' : line.slice(sp + 1);
    const keys = [...rest.matchAll(STEP_KEY)];
    keys.forEach((m, i) => { params[m[1]] = rest.slice(m.index + m[0].length, keys[i + 1]?.index).trim(); });
    steps.push({ action, params });
  }
  return steps;
}

/**
 * @sps automation.matchTriggers
 * @what Select enabled triggers listening for a given event.
 * @params {Trigger[]} triggers - All triggers to test.
 * @params {TriggerEvent} event - The event that fired.
 * @sideEffects none
 * @returns {Trigger[]} Matching enabled triggers, in list order.
 */
export function matchTriggers(triggers: Trigger[], event: TriggerEvent): Trigger[] {
  return (triggers ?? []).filter((t) => t.enabled && t.event === event);
}

/**
 * @sps automation.AutomationStore
 * @what Manage per-project automation state: explicit connector
 * configurations, workflows, and event triggers (JSON persistence).
 */
export class AutomationStore {
  private doc: AutomationMap = {};
  private quarantinedPath: string | null = null;

  /**
   * @sps automation.AutomationStore.constructor
   * @what Load persisted automation state from the given file if present.
   *       G11: a corrupt file is quarantined (moved aside) instead of being
   *       silently reset.
   * @params {string} [filePath] - JSON state path (defaults to <app>/data/automation.json).
   * @sideEffects Reads the state file when it exists; may rename a corrupt file aside.
   */
  constructor(private filePath: string = path.resolve(__dirname, '..', '..', 'data', 'automation.json')) {
    const loaded = loadJsonSafe<AutomationMap>(this.filePath);
    this.doc = loaded.doc ?? {};
    this.quarantinedPath = loaded.quarantined;
    if (loaded.quarantined) console.error(`automation: corrupt state file quarantined to ${loaded.quarantined}`);
  }

  /**
   * @sps automation.AutomationStore.getQuarantined
   * @what Report where a corrupt state file was moved at load time (G11).
   * @params none
   * @sideEffects none
   * @returns {string | null} The quarantine path, or null when the file was clean.
   */
  getQuarantined(): string | null {
    return this.quarantinedPath;
  }

  /**
   * @sps automation.AutomationStore.save
   * @params none
   * @what Write the automation map to the state file atomically (G11: tmp + rename).
   * @sideEffects Writes the JSON state file via storeIo.saveJsonAtomic.
   * @returns {void}
   */
  save(): void {
    try {
      saveJsonAtomic(this.filePath, this.doc);
    } catch { /* best-effort: automation loss must never break the app */ }
  }

  /**
   * @sps automation.AutomationStore.project
   * @what Get or create a project's automation state.
   * @params {string} project - Project key.
   * @sideEffects Creates empty state when missing.
   * @returns {ProjectAutomation} The project's automation state (live reference).
   */
  private project(project: string): ProjectAutomation {
    if (!this.doc[project]) {
      this.doc[project] = { connectors: [], workflows: [], triggers: [] };
    }
    const p = this.doc[project];
    if (!p.connectors) p.connectors = [];
    if (!p.workflows) p.workflows = [];
    if (!p.triggers) p.triggers = [];
    return p;
  }

  /**
   * @sps automation.AutomationStore.listConnectors
   * @what Read a snapshot of a project's connector configurations.
   * @params {string} project - Project key.
   * @sideEffects none
   * @returns {ConnectorConfig[]} Deep copy of the connectors.
   */
  listConnectors(project: string): ConnectorConfig[] {
    return JSON.parse(JSON.stringify(this.project(project).connectors)) as ConnectorConfig[];
  }

  /**
   * @sps automation.AutomationStore.setConnector
   * @what Insert or update a connector configuration (explicit settings).
   * @params {string} project - Project key.
   * @params {ConnectorConfig} config - The configuration (id required).
   * @sideEffects Persists the change.
   * @returns {ConnectorConfig} The stored configuration.
   * @throws {Error} When id is empty, kind is invalid, or baseUrl is not http(s).
   */
  setConnector(project: string, config: ConnectorConfig): ConnectorConfig {
    const id = (config.id ?? '').trim();
    if (!id) throw new Error('connector id must not be empty');
    if (config.kind !== 'openai-compat' && config.kind !== 'anthropic') throw new Error('unknown connector kind');
    const base = (config.baseUrl ?? '').trim();
    if (!/^https?:\/\//i.test(base)) throw new Error('connector baseUrl must be an http(s) URL');
    const list = this.project(project).connectors;
    const clean: ConnectorConfig = {
      id, kind: config.kind, baseUrl: base,
      model: (config.model ?? '').trim(),
      enabled: !!config.enabled,
      note: (config.note ?? '').trim(),
    };
    const i = list.findIndex((c) => c.id === id);
    if (i === -1) list.push(clean);
    else list[i] = clean;
    this.save();
    return { ...clean };
  }

  /**
   * @sps automation.AutomationStore.removeConnector
   * @what Delete a connector configuration.
   * @params {string} project - Project key.
   * @params {string} id - Connector identifier.
   * @sideEffects Persists the removal.
   * @returns {boolean} True when a connector was removed.
   */
  removeConnector(project: string, id: string): boolean {
    const list = this.project(project).connectors;
    const i = list.findIndex((c) => c.id === id);
    if (i === -1) return false;
    list.splice(i, 1);
    this.save();
    return true;
  }

  /**
   * @sps automation.AutomationStore.listWorkflows
   * @what Read a snapshot of a project's workflows.
   * @params {string} project - Project key.
   * @sideEffects none
   * @returns {Workflow[]} Deep copy of the workflows.
   */
  listWorkflows(project: string): Workflow[] {
    return JSON.parse(JSON.stringify(this.project(project).workflows)) as Workflow[];
  }

  /**
   * @sps automation.AutomationStore.createWorkflow
   * @what Create a workflow with parsed steps.
   * @params {string} project - Project key.
   * @params {string} name - Workflow name.
   * @params {string} stepsText - Step lines ("action key=value …").
   * @sideEffects Persists the workflow.
   * @returns {Workflow} The created workflow.
   * @throws {Error} When the name is empty.
   */
  createWorkflow(project: string, name: string, stepsText: string): Workflow {
    const title = name.trim();
    if (!title) throw new Error('workflow name must not be empty');
    const wf: Workflow = {
      id: randomUUID(),
      name: title,
      steps: parseWorkflowSteps(stepsText),
      createdAt: nowIso(),
      updatedAt: nowIso(),
    };
    this.project(project).workflows.push(wf);
    this.save();
    return JSON.parse(JSON.stringify(wf)) as Workflow;
  }

  /**
   * @sps automation.AutomationStore.setWorkflowSteps
   * @what Replace a workflow's steps.
   * @params {string} project - Project key.
   * @params {string} workflowId - Workflow identifier.
   * @params {string} stepsText - Step lines ("action key=value …").
   * @sideEffects Persists the change.
   * @returns {Workflow} The updated workflow.
   * @throws {Error} When the workflow does not exist.
   */
  setWorkflowSteps(project: string, workflowId: string, stepsText: string): Workflow {
    const wf = this.project(project).workflows.find((w) => w.id === workflowId);
    if (!wf) throw new Error(`workflow '${workflowId}' not found`);
    wf.steps = parseWorkflowSteps(stepsText);
    wf.updatedAt = nowIso();
    this.save();
    return JSON.parse(JSON.stringify(wf)) as Workflow;
  }

  /**
   * @sps automation.AutomationStore.removeWorkflow
   * @what Delete a workflow and any triggers bound to it.
   * @params {string} project - Project key.
   * @params {string} workflowId - Workflow identifier.
   * @sideEffects Persists the removal.
   * @returns {boolean} True when a workflow was removed.
   */
  removeWorkflow(project: string, workflowId: string): boolean {
    const p = this.project(project);
    const i = p.workflows.findIndex((w) => w.id === workflowId);
    if (i === -1) return false;
    p.workflows.splice(i, 1);
    p.triggers = p.triggers.filter((t) => t.workflowId !== workflowId);
    this.save();
    return true;
  }

  /**
   * @sps automation.AutomationStore.listTriggers
   * @what Read a snapshot of a project's triggers.
   * @params {string} project - Project key.
   * @sideEffects none
   * @returns {Trigger[]} Deep copy of the triggers.
   */
  listTriggers(project: string): Trigger[] {
    return JSON.parse(JSON.stringify(this.project(project).triggers)) as Trigger[];
  }

  /**
   * @sps automation.AutomationStore.addTrigger
   * @what Bind an event to a workflow with an explicit enable flag.
   * @params {string} project - Project key.
   * @params {TriggerEvent} event - Event to listen for.
   * @params {string} workflowId - Target workflow.
   * @params {boolean} [enabled] - Initial enable state (default true).
   * @sideEffects Persists the trigger.
   * @returns {Trigger} The created trigger.
   * @throws {Error} When the event is unknown or the workflow does not exist.
   */
  addTrigger(project: string, event: TriggerEvent, workflowId: string, enabled = true): Trigger {
    if (event !== 'session-exit') throw new Error(`unknown trigger event '${event}'`);
    if (!this.project(project).workflows.some((w) => w.id === workflowId)) throw new Error('workflow not found');
    const t: Trigger = { id: randomUUID(), event, workflowId, enabled: !!enabled };
    this.project(project).triggers.push(t);
    this.save();
    return { ...t };
  }

  /**
   * @sps automation.AutomationStore.setTriggerEnabled
   * @what Flip a trigger's explicit enable flag.
   * @params {string} project - Project key.
   * @params {string} triggerId - Trigger identifier.
   * @params {boolean} enabled - New enable state.
   * @sideEffects Persists the change.
   * @returns {Trigger} The updated trigger.
   * @throws {Error} When the trigger does not exist.
   */
  setTriggerEnabled(project: string, triggerId: string, enabled: boolean): Trigger {
    const t = this.project(project).triggers.find((x) => x.id === triggerId);
    if (!t) throw new Error(`trigger '${triggerId}' not found`);
    t.enabled = !!enabled;
    this.save();
    return { ...t };
  }

  /**
   * @sps automation.AutomationStore.removeTrigger
   * @what Delete a trigger.
   * @params {string} project - Project key.
   * @params {string} triggerId - Trigger identifier.
   * @sideEffects Persists the removal.
   * @returns {boolean} True when a trigger was removed.
   */
  removeTrigger(project: string, triggerId: string): boolean {
    const list = this.project(project).triggers;
    const i = list.findIndex((x) => x.id === triggerId);
    if (i === -1) return false;
    list.splice(i, 1);
    this.save();
    return true;
  }

  /**
   * @sps automation.AutomationStore.snapshot
   * @params none
   * @what Read a deep-copy snapshot of the whole automation map.
   * @sideEffects none
   * @returns {AutomationMap} Deep copy of all projects' automation state.
   */
  snapshot(): AutomationMap {
    return JSON.parse(JSON.stringify(this.doc)) as AutomationMap;
  }
}