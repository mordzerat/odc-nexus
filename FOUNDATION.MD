# FOUNDATION.MD — ODC NEXUS DESKTOP

**Portable AI Workspace · Multi-Agent Orchestration · Local-First Development Environment**

| | |
|---|---|
| **Status** | Requirements approved (Phase 0); implementation underway — Phase 1–3 checklists (§5) are complete and the executable self-improvement loop is implemented. The decision log (§2) is authoritative for scope changes (see D12). |
| **Approver** | Project owner (explicit approval, requirements-refinement session) |
| **Scope of this document** | Product requirements, architecture, phasing, constraints, decision log, risks |
| **Companion documents** | `SPS_STANDARD.md` (code specs), `SECURITY.md` (repo policy), `AGENTS.md` (agent rules), `REPO_MAP.md` (inventory) |

---

## 1. Vision

ODC NEXUS DESKTOP is a portable, local-first AI workspace that turns real project folders into
managed multi-agent work: CLI coding agents (Strata, Claude, Codex) run as nodes in a persistent
agent tree, delegate to and review each other, operate on real workspaces with Git as a
first-class module, and produce work items, documents, and cost-tracked deliverables — all from
an application that requires no installation and can run from a USB stick or external SSD.

**Built around:** Node.js + Electron + TypeScript, modular backend, portable runtime directory.
**Housed at:** `apps/nexus/` with its own sub-policy (see D2).

## 2. Approved Decisions (Decision Log)

| # | Decision point | Choice | Notes |
|---|---|---|---|
| D1 | Session deliverable | Requirements spec in `FOUNDATION.MD`; no app code yet | Scaffolding happens later against this approved spec |
| D2 | Dependency policy | **Separate sub-policy** at `apps/nexus/SECURITY.md` | Root tooling stays zero-dependency; app deps allowed under: lockfile-pinned, security-audited, fully bundled (no network fetch of deps at install or run), no runtime binaries downloaded on user machines |
| D3 | AI topology | **Hybrid with hot swap** | Cloud CLIs/APIs primary; local models (Ollama-style) optional per project. Strata, Claude, Codex CLI agents converse with each other and assign tasks (e.g., Strata does heavy code lifting → Claude/Codex review or act as references). Cloud-bound payloads **sent by the app itself** pass the filtered egress layer. **Third-party CLI agents (Strata, Claude, Codex) are separate programs that make their own network calls: their traffic does not pass through the egress layer and is not filtered by it** (see D6, §4.6, R3) |
| D4 | MVP scope | **Agent-core MVP, phased** | Tree + CLI sessions + delegation + workspaces + git + basic tracking first; other modules in later phases |
| D5 | Reference UIs | `agent-tree-UI.jpg`, `multi-agent-tree-UI.jpg` (repo root) | Codex-style agent canvas and Strata-style orchestration are the UI north stars for the Agents module |
| D6 | Egress scope | **App-originated traffic only** | The filtered chokepoint covers what the app sends (API calls, connectors). It cannot see or filter what third-party CLI agents send: they read the workspace and talk to their providers directly. The app states this plainly in the UI instead of implying coverage |
| D7 | Concurrency limits | **Per agent** | The limits in Constraint 8 apply to each agent node individually, not to the tree or the project as a whole |
| D8 | CLI bundling & packaging tiers | **Standard packages do not bundle third-party CLIs; one "portable full" package bundles everything** | Standard packages detect CLIs already installed on the system and, for anything missing, offer an in-app download option. Only the portable-full package ships all CLIs bundled (still subject to R2 licensing verification before distribution) |
| D9 | Node language & hot swap | **UI-driven selection + declarative `.nexus` tree format** | Every agent node binds to a runtime (Strata, Claude CLI, Codex CLI, local model) via click-a-node → pick-runtime, with bulk patterns ("all Strata", "all Claude", role patterns like implementer → reviewer → reference). Each tree is also expressible as a declarative `.nexus` agent-tree file (nodes, roles, runtime bindings, delegation edges): versionable, git-diffable, re-appliable as presets. Declarative only — a full scripting DSL is explicitly excluded. Swaps take effect at the agent's next task boundary, with an explicit force option (see §4.1.1) |
| D10 | Provider auth policy | **Official integrations only — no subscription-token reuse** | Claude: official Claude Code CLI (print mode) or Anthropic API key (encrypted at rest). OpenAI: official ChatGPT/Codex login via Codex CLI where terms permit, else API key. Extracting, replaying, spoofing, or repurposing subscription auth tokens is prohibited; a token-reuse implementation was removed on owner instruction and must not return (apps/nexus/SECURITY.md §3.5) |
| D11 | Universal runtime support | **All CLIs available; owner-configurable runtimes** | Built-ins: strata, claude, codex, ollama, opencode, strata-api, maya-api (URL configured in Settings). Settings can add custom runtimes of any kind (cli with exe + launch template; api openai/anthropic) and override/hide built-ins. Owner-entered config only (data/settings.json, gitignored); no shell, workspace-scoped; logins stay official per D10 (codex login / claude first-run / opencode auth login; service URLs for maya/strata) |
| D12 | Command Centre module | **Retired as a standalone module — covered by the tree canvas + left-rail project list** | Owner decision, 2026-12-07. The §4.4 intent ("live overview of all agents and projects") is satisfied by the shipped UI: the tree canvas shows every agent node's live status badge (idle/running/completed/blocked), activity count, runtime/role, prompt, and worktree branch, with a Flow view for topology and the delegation ledger for recent hand-offs; the left rail lists the current workspace plus recents with one-click switching. Agents only run inside the opened project (single-operator tool, A1), so there is no cross-project agent state to aggregate. This is a deliberate scope decision, not an unimplemented feature: no duplicate overview panel is to be added merely to satisfy the module name |
| D13 | Relay-cycle pipeline orchestration | **Tree-order engine chain with a universal node contract and budgeted relay** | Owner decision, 2026-12-08. A loop drives one node and its children in tree order as a relay pipeline: every engine returns SUMMARY / DATA / STATE_CHANGES / STATUS (every cap applied before persistence; malformed output stored truncated as incomplete — oversized raw output never bypasses storage limits); every engine receives only distilled, budgeted context — its instructions, the cycle plan, the current state, earlier engines' capped summaries, and a deterministic capped retrieval slice — never raw history. The driver's synthesis validates, synthesizes, and versions the pipeline state (cycle id + ACCEPT/MODIFY/REJECT decision ledger, bounded log); engine roles are re-snapshotted from the tree file at each cycle start, so tree edits apply from the next cycle, never mid-cycle. A failed engine never aborts a cycle: its STATUS is recorded, relayed downstream, and shown in the loop panel. Nodes stay fully modular (add/remove/reorder custom nodes via the tree and the inspector's Pipeline order); no example pipeline is hardcoded |
| D14 | Tree-wide session ceiling | **Per-agent limits (D7) plus one configurable tree-wide ceiling** | Owner decision 2026-12-08 (HANDOVER §5 Q4), recorded 2026-12-11 (HANDOVER §5 Q6): Settings "Tree-wide session ceiling", default 16, 1..64, checked at every spawn point before any process exists. Narrows D7 — per-agent limits still apply; the tree total is now bounded |
| D15 | One orchestration engine | **A relay round is the unit; a loop is relay rounds with D13 state between them** | Owner decision 2026-12-11 (HANDOVER §5 Q8). `core/relay-engine.ts` `runRound` walks a node's subtree in tree order (single children, negotiate= pairs, grandchildren, paused skips, stop/halt, depth cap). Chat Send runs one round after the node's turn, then the header gates and one report back. Run loop runs one round per pass after the plan session, with D13 relay packages and contract parsing, then the header gates, then synthesis (which receives the gate results). Negotiation, gates, and recursion therefore apply in both. Narrows D13's "driver's children" to "the driver's subtree" |

## 3. Hard Constraints

1. **No installation.** The application itself must run without an installer.
2. **Self-contained.** Runtimes, dependencies, settings, models (where practical), databases, and project configuration live inside the application's own directory.
3. **Removable media.** Must run from a USB stick or external SSD.
4. **No global dependencies.** Must not require globally installed Node.js, Python, Git, or other development runtimes — everything needed is bundled or detected-and-degraded (see R2).
5. **Cross-platform packaging.** Compilable and packageable for Windows, Linux, macOS. Windows is the primary delivery target; other OSes are goals, not Phase 1 guarantees.
6. **Accepted caveat.** Completely installation-free execution on every OS cannot be guaranteed: macOS security policies, Linux system libraries, Windows restrictions, and hardware drivers can impose external requirements. The app is self-contained to the greatest practical extent.
7. **Privacy.** No secrets committed or stored in plaintext inside the repo. Cloud-bound traffic **that the app itself sends** passes through the filtered egress chokepoint (repo `SECURITY.md` §2 semantics extend into the app sub-policy). **Traffic from third-party CLI agents does not:** each CLI is a separate process that reads the workspace and sends data to its provider directly, so the app cannot inspect, filter, or block what it sends. Local models are the fully-offline path for sensitive projects.
8. **Concurrency.** Limits apply **per agent** (each node in the agent tree): an agent runs at most 2 concurrent operations and at most 1 subagent at a time, and starts a subagent only when that subagent can run in parallel with it. A tree-wide session ceiling (D14, default 16) bounds the total across the tree. Defaults are configurable per project.
9. **Code standards.** All app code follows `SPS_STANDARD.md` (SPS blocks mandatory; validator is the compliance authority).

## 4. Architecture

**Layout guidance:** the two reference pictures of D5 were **inspiration, not pixel specs**; they left the repository on 2026-12-25 (owner decision). The layout zones below are binding; exact styling is decided during Phase 1 UI work:

- **Left rail:** projects, agent roster with status/avatars, add agent / add team actions.
- **Center stage:** the tree canvas *or* a per-agent chat, switchable.
- **Right rail:** files/changes/git context, sub-agents, worktree selector, session status bar (runtime, branch, session state).

### 4.1 Agent Tree (core differentiator)

- Every agent is a **node** in a persistent, inspectable tree: status (Running / Waiting / Blocked / Completed / Paused), progress, workspace, git branch, per-node prompt input.
- Parent agents orchestrate children; delegation is explicit and assignable between heterogeneous CLI agents (Strata ↔ Claude ↔ Codex), including review workflows and reference-only roles.
- Dependency & flow graph view shows orchestration topology.
- Quick actions: add child agent, create worktree, pause all, collapse all.
- Multi-agent conversation: agents in the tree can exchange messages and hand off tasks; the UI renders the conversation as a tree, not a flat thread.
- Hot swap: provider/model/CLI can be switched per node or per session without losing project context.

### 4.1.1 Node Language & Hot Swap (D9)

- **Runtime binding:** every node declares what runs it — Strata, Claude CLI, Codex CLI, or a local model. Selection is UI-first (click node → pick runtime); bulk actions re-swap a whole tree or subtree by pattern.
- **Declarative format:** each tree is expressible as a `.nexus` agent-tree file — nodes, roles, runtime bindings, and delegation edges as versionable text. Exportable, git-diffable, re-appliable as presets. The file reproduces the tree; it is not a scripting language.
- **Swap timing:** a swap on a running agent takes effect at its **next task boundary** — the current task finishes on its current runtime. An explicit **force** option aborts and restarts the task on the new runtime.
- **Context consequence (disclosed):** conversational session state is provider-specific — swapping a mid-conversation agent does not carry its chat context to the new provider. Workspace state, task records, and the declarative tree file do carry over.
- **Availability fallback:** a node whose runtime is missing follows the D8 tiers — detect installed → offer download → degrade with a visible notice; never fail silently.

### 4.2 AI Chat — three operating modes

1. **Quick Chat (fast):** Q&A, file analysis, content generation, model switching, attachments, streaming. No formal build session.
2. **Agent Terminal (interactive):** Claude-style terminal inside the chat window. Native CLI sessions, commands (`> claude`, `/compact`, `/clear`), streaming output, session resumption.
3. **Build Mode (long-running):** managed session lifecycle — task plan → delegate subtasks to agents → monitor execution → review file modifications → approve sensitive operations → capture outputs/deliverables → completion report.

### 4.3 Git Control Centre (first-class module, not a terminal command)

Guided desktop panel covering: branches, changes, commits, pushes, remotes, status, mismatch
recovery, and **worktree-aware** project isolation (each agent task can own a worktree).

### 4.4 Navigation (12 modules; Command Centre retired per D12)

| Module | Purpose | Phase |
|---|---|---|
| Command Centre | Live overview of all agents and projects | Retired (D12) — covered by the tree canvas + left-rail project list |
| AI Chat | Quick chat + multi-agent conversations (3 modes) | 1 (Quick+Terminal), 2 (Build depth) |
| Agent Terminal | Claude/Codex/Strata terminal-style interaction | 1 |
| Projects & Workspaces | Real folders and project context | 1 |
| Work Boards | Kanban, tasks, milestones, checklists | 2 |
| Git Control | Branches, changes, commits, recovery, worktrees | 1 (status/worktrees), 3 (full recovery) |
| Documents & Artifacts | Notes, drawings, documents, RTF exports | 2 |
| Automation | Workflows, tools, connectors, triggers | 3 |
| Agents & Subagents | Coordination, status, permissions, monitoring | 1 |
| Usage & Trackers | Cost, tokens, clients, project budgets | 1 (basic), 3 (full) |
| Skills & Plugins | Custom skills, integrations, extensions, help docs | 3 |
| System Settings | Providers, runtime, portability, security | 1 (basic) |

### 4.5 Data & state

- **Embedded SQLite** (bundled, file inside app directory) for all state: sessions, trees, tasks, usage, artifacts metadata. *(Owner note 2026-12-07: SQLite and JSON are equivalent provided the store behaves like a database and is fast; the shipped JSON stores in `data/` are ratified, so no migration is planned.)*
- Work artifacts (notes, drawings, documents, exports) stored per-project inside the workspace or app data dir — never in hidden OS locations.
- Settings portable: the whole app directory is the user profile (copy it, and everything follows).

### 4.6 Security model (app sub-policy)

- API keys/credentials stored in the OS credential store where available, else encrypted-at-rest inside the app directory; never in the repo, never in plaintext config.
- Egress **the app performs itself** passes the filtered chokepoint (secret + local-path scanning) defined in the root `SECURITY.md` semantics, adapted in `apps/nexus/SECURITY.md`.
- **CLI agent traffic is outside this boundary.** Strata, Claude, and Codex CLIs make their own network connections; nothing they send passes through the chokepoint. The UI must say so plainly wherever such an agent is started (e.g. "this agent sends workspace data directly to its provider; not filtered by Nexus"). What the app *can* control: which folder or worktree an agent is started in, which environment variables (and therefore credentials) it receives, and which CLI agents a project allows. For data that must not leave the machine, the only safe options are local models or not running cloud CLI agents on that workspace.
- Sensitive-operation approval gate in Build Mode; runtime permissions visible and revocable from the UI.
- Local models keep sensitive projects fully offline.

## 5. Phasing

### Phase 1 — Agent-core MVP
[x] Portable Electron shell (self-contained directory layout, Windows-first). — scaffold built, compiled, Electron binary verified; the GUI is exercised programmatically by the repeatable `--smoke` acceptance probe (`npm run smoke` in `apps/nexus`): DOM zones, tree canvas, prompt bar, and the boards / build-gate / automation / git-analysis / loop-cap / command-parsing / resume IPC lifecycles, plus renderer console-error collection; verdict `SMOKE {...}` with exit 0/1 (green 2026-12-07). No human visual pass is recorded; `npm test` and `npm run verify` remain runnable without the Electron binary.
[x] Projects & workspaces: open real folders, project context. — native workspace picker via IPC.
[x] Agent tree: nodes with status/progress/branch; Strata, Claude, Codex CLI session integration (detect + degrade gracefully). — live status (running/completed/blocked), activity counting from output events, and branch display on nodes; detection + graceful degradation smoke-verified. Progress is an honest activity counter, not a percentage estimate.
[x] Command Centre coverage (D12): no standalone module was built — the tree canvas (live per-node status badges, activity counts, runtime/role, prompt, worktree branch, Flow view, delegation ledger) and the left-rail project list (current workspace + recents, one-click switching) provide the live overview of agents and projects. Recorded as an owner scope decision (D12, 2026-12-07), not deferred or unimplemented work.
[x] Agent-to-agent delegation and review workflows; conversation tree UI per reference images. — delegation ledger, role-guardrailed prompts (review = read-only), IPC + delegate UI, smoke-verified end-to-end; the tree canvas is now a card-based layout per the reference images (centered root cards, child cards beneath with connector lines, status-colored badges, activity counts, per-node collapse, quick actions: add child / collapse all / expand all). Each node's designed prompt is shown on its card and can be loaded into the message box with one click ("Use prompt") — never sent automatically (owner rule: only Send talks to the provider). A "Flow" view toggle renders the tree as a dependencies & flow diagram (delegation arrows, status-colored nodes) plus the recent delegations from the ledger. Inline per-card prompt editing is not included; the chat panel remains the single send surface; conversation rendering stays per-agent chat panes.
[x] Git: status, branches, commits, worktree-per-task. — status/branches/commits panel plus worktree create/list/remove (task worktrees in the app data dir, sanitized names, tests).
[x] Usage tracking: tokens/requests per session, project, and preset (estimates). — per-project session/request/byte counters with ~bytes/4 token estimates, JSON persistence, UI panel. Labeled estimates per R4; per-preset breakdown deferred to Phase 3 full trackers.
[x] Deliverable: working app run from a USB stick on Windows. — verified by relocating the complete app (including Electron runtime) to a directory outside the repo on Windows: smoke test passed from the copy, correct non-repo degradation, and all writes stayed inside the app's own directory. Correction 2026-12-08: the 2026-12-07 review found this claim inaccurate — Electron still kept its profile (cache, local storage, preferences) in the OS per-user app-data folder. Fixed by pointing userData/sessionData/crashDumps/logs at data/electron/ inside the app directory, and the relocation test was re-run from a copy outside the repo: smoke passed, the profile was created inside the copy, and no new writes reached the app-data folder. A physical USB stick has not been tested; the relocation test proves the OS-level requirement (no install, no global state). Owner decision 2026-12-07: a physical-stick acceptance run is permanently out of scope — the relocation test is the accepted portability evidence; do not defer, reopen, or track as outstanding work.

### Phase 2 — Productivity layer
[x] Kanban work boards, milestones, checklists. — per-project boards (core/boards.ts, JSON persistence in the app data dir): columns, cards with notes and move/reorder, per-card checklists, board milestones with card attachment; BOARDS right-rail tab (Alt+B); unit tests + Electron smoke lifecycle verified. Drag-and-drop and AI-output conversion come with the next Phase 2 items.
[x] AI-output → work items, rich notes, drawings, documents, RTF exports, follow-up checklists. — AI-output → work items + follow-up checklists (core/workitems.ts; "→ card" on agent messages); rich notes (core/notes.ts markdown-lite parser, "▤" preview as safe DOM); RTF exports (core/rtf.ts, per-card "⤓" via native save dialog incl. checklist + milestone); drawings + documents (core/artifacts.ts per-card artifact store in the app data dir, "📎" modal with document editor and freehand PNG canvas). Sanitized names, PNG-only payloads with size cap; unit tests + smoke verified.
[x] Strata-style file delivery in chat. — files arrive in the transcript as file cards with Open/Reveal (OS shell via main process; existing files only): RTF exports deliver to the active chat on save; on agent exit in a git repo, working-tree changes (up to 8) are posted as delivery cards (core/git-status.ts changedPaths, rename/quote-aware).
[x] Build Mode depth: plans, approvals, completion reports. — core/builds.ts BuildStore: named builds with step plans (todo/running/done/failed lifecycle + timestamps), sensitive-step approval gate (A/D decisions logged with notes; completion blocked until every sensitive step is approved), markdown completion reports written to the app data dir and delivered to chat as file cards; BUILD right-rail tab (Alt+L); unit tests + smoke lifecycle (gate blocks unapproved completion) verified.

### Phase 3 — Extensibility & reach
[x] Automation: workflows, tools, connectors, triggers; connector-backed agent routing with explicit settings. — core/automation.ts + AUTOMATE tab (Alt+U): per-project connector configs with explicit enable flags (http(s)-validated; D6 chokepoint noted in UI), workflow editor ("action key=value" steps), session-exit triggers, and main-process execution of local actions (notify → chat, create-card / append-note → boards; best-effort, never breaks sessions). Connector-backed agent routing: the start-agent step routes an API session through an explicitly enabled connector only (missing/disabled connectors are skipped with a chat notice; automation-started sessions never recurse into triggers); usage tracking applies. Unit tests + smoke verified.
[x] Skills & plugins system + help docs. — core/skills.ts: global SkillStore (built-in starter skills, read-only; custom skill lifecycle) + declarative PluginStore (JSON manifests under data/plugins — plugins may ship skills but never contain executable code, preserving the portable security posture); enabled skills compose into agent context (API sessions: system message per turn; CLI: prepended to the prompt, advisory) via skills:context; SKILLS right-rail tab (Alt+K) with enable checkboxes and plugin install/remove; in-app HELP tab (Alt+H) with static docs incl. the D6/R3 disclosure. Unit tests + smoke verified.
[x] Full trackers: cost by client, product, internal project, Chat project, Build preset, Build session; custom trackers. — core/trackers.ts TrackerStore: six built-in dimensioned trackers (client, product, internal-project, chat-project, build-preset, build-session) + custom tracker CRUD; per-project client/product label contexts; every session/request/output event recorded across all trackers with per-session tags (chat-options build selector tags preset+session; selected agent = chat project; internalProject = workspace). TRACK right-rail tab (Alt+T) with totals tables and label editor; all figures labeled estimates per R4. Unit tests + smoke verified.
[x] Advanced git mismatch recovery. — core/git-recovery.ts: read-only analysis detects prunable worktrees (dir gone), broken worktree .git links, worktrees on deleted branches, detached HEAD, vanished upstreams, and diverged branches; each finding carries a guided fix. applyRecovery executes only safe local commands (worktree prune/repair, branch recreate with name/ref validation, unset-upstream); destructive and network operations (reset --hard, fetch/rebase/pull) are never auto-run — they surface as manual guidance. GIT panel "Check mismatches" with per-finding fix buttons; injectable-runner tests + smoke verified.
[x] Linux/macOS packaging; **portable-full package tier with bundled CLIs** and in-app download options for standard packages (D8, see R2). — packaging/tiers.json (standard: win32/linux/darwin x64+arm64 portable directories, no bundled CLIs; portable-full: license-gated bundling); scripts/package.cjs with hard R2 gate (refuses portable-full without --allow-bundled-cli + LICENSES.md record), unit-tested plan logic, npm package/package:full scripts. Verified: real artifact builds for win32/x64 and linux/x64 from this host (electron-packager ≥17 `opts.dir` fix); darwin bundles require a macOS/CI host (Windows skips them — .app symlinks need admin). In-app download options shipped: official download pages per runtime with Settings "Download" buttons for missing CLIs. Portable-full CLI bundling stays gated pending license verification (R2) — the gate enforces verification before any distribution.

## 6. Assumptions (identified, not confirmed by owner)

- **A1.** Single operator — a portable personal tool, not a multi-user server product.
- **A2.** Windows 10/11 x64 is the primary Phase 1 target OS.
- **A3.** Electron (vs alternatives) is acceptable given the sub-policy dependency rules.
- **A4.** CLI agents are already installed on machines where they are used in Phase 1 (detection-based).

## 7. Risks & Disclosed Limitations

| # | Risk | Mitigation / disclosure |
|---|---|---|
| R1 | Installation-free execution cannot be guaranteed on all OSes | Accepted caveat (Constraint 6); self-containment maximized, gaps documented per OS |
| R2 | **Bundling third-party CLIs (Claude, Codex) has licensing/redistribution constraints** | Bundling strategy decided (D8): only the portable-full package bundles CLIs; standard packages detect system installs and offer download options. Licensing verification is still required before distributing the portable-full package |
| R3 | Cloud egress filtering reduces but cannot eliminate disclosure risk — **and does not apply at all to third-party CLI agents**, which send data to their providers directly | Filtered chokepoint for app-originated traffic; explicit "not filtered" labeling for CLI agents in the UI; per-project allow-list of CLI agents; local-model path for sensitive work |
| R4 | Cost figures are estimates (token-based), not billing truth | Labeled as estimates everywhere in UI |
| R5 | Local model quality/VRAM constraints | Optional per-project feature, not a hard requirement |
| R6 | Root policy-check tooling must learn to scope `apps/nexus/` under its sub-policy | Implementation task when scaffolding begins; root rules unchanged for root tooling |
| R7 | Scope gravity: 12 modules is large | Phasing + agent-core-first MVP is the primary defense; revisit at each phase gate |
| R8 | Concurrency limits are per agent (D7), so a large tree can run many operations at once, multiplying cost and provider rate-limit pressure | Per-agent and per-tree usage tracking (Phase 1); tree-wide ceiling shipped (D14) |
| R9 | Hot swap loses in-flight conversational context (provider-specific sessions), and per-node runtime availability varies by machine | Next-task-boundary swaps + force option; context-consequence disclosure in UI (§4.1.1); D8 detect/download/degrade tiers for missing runtimes |

## 8. Explicit Exclusions (historical — applied to the Phase 0 requirements session only)

- No application code, no scaffolding, no dependency installation, no policy file edits.
- This document is the only deliverable authorized by the approval.

---

_Guiding principle: the agent tree is the product. Everything else supports agents doing real work on real projects, safely, portably._