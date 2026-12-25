# SECURITY Sub-Policy — ODC NEXUS DESKTOP (`apps/nexus/`)

**Scope:** every file under `apps/nexus/`. This sub-policy implements FOUNDATION.MD decision D2
(separate sub-policy) and risk R6 (root checker scoping). The root `SECURITY.md` still applies
in full for **global** rules; this document governs what differs for the app.

## 1. Global rules that still apply here (unchanged)

1. **No secrets** in source, tests, fixtures, or docs.
2. **No local file disclosure**: no absolute local paths in source or generated artifacts; all paths repository- or app-directory-relative.
3. **Portable & relocatable**: the app writes nothing outside its own directory; no registry, no global state; runs from removable media.
4. Root enforcement: `node scripts/policy-check.cjs` still scans this directory for secrets and absolute paths (those rules have no opt-out).

## 2. Dependencies (differs from root zero-dep rule)

1. Third-party dependencies **are allowed** here, under:
   - **Exact pinned versions** in `package.json` plus a committed `package-lock.json`.
   - **Security audit before merge**: `npm audit` high/critical findings block the change.
   - **Fully bundled at package time**: no dependency is fetched from the network at user install or run time.
2. Toolchain downloads during **development/build on a trusted machine** (e.g. Electron's binary download) are permitted and disclosed; they never occur on end-user machines.
3. DevDependencies follow the same pinning and audit rules.
4. **Audit disclosure (electron-packager) — owner-accepted:** `npm audit` reports 2 high findings in the dev tree (checked 2026-12-25): `electron-packager` and the `extract-zip` it uses (symlink traversal, GHSA-jmr9-qjv8-65gv / GHSA-7pqw-9j4j-h8q3). They affect every electron-packager version ≥15 and have no non-breaking fix (`npm audit fix --force` would downgrade to 14.x). The tool is **dev-only** — never bundled into shipped artifacts and never run on user machines — so the findings do not reach end users. **Owner decision (2026-12-07): accept this dev-only risk**; the dependency stays, pinned exactly (`17.1.2`). Re-run `npm audit` after any dependency change.

## 3. Network egress (app sub-policy)

1. **App-originated network traffic** (API calls, connectors, update checks) must go through the single egress chokepoint `src/core/egress.ts`, which reuses the root pattern set from `lib/egress.cjs` (secret + local-path scanning) before transmission.
2. **Third-party CLI agents are separate programs.** Launching them via `child_process` is the product's core feature and is allowed here, under:
   - An allow-list of agent executables (built-ins plus **owner-entered custom runtimes**, D11 — config lives in `data/settings.json`, which is gitignored), declared in `src/core/runtime-registry.ts` / Settings.
   - `shell: false` always; no interpolated shell strings.
   - Workspace-scoped environment: no secrets in the child env beyond the specific provider credential the user explicitly connected for that agent.
   - **Implemented 2026-12-08 (G7):** every spawn point (agent sessions, test runs, git commands, runtime probes) builds the child env from the allow-list in src/core/child-env.ts (PATH/PATHEXT/SystemRoot/HOME/USERPROFILE/APPDATA/LOCALAPPDATA/TEMP/TMP/LANG/TERM/COMSPEC/windir plus explicitly requested extras); nothing else is inherited.
   - The UI plainly states that the CLI's own traffic is **not** filtered by Nexus (FOUNDATION.MD D6/R3).
   - Logins use each tool's **official flow only** (D10): `codex login`, Claude first-run login, `opencode auth login`; service-URL runtimes (maya/strata) never handle tokens.
3. The root `policy-check.cjs` network rules **do not apply** inside this directory (R6 scoping); the equivalent enforcement here is: chokepoint-only app egress, allow-listed CLI launches. **Landed 2026-12-08 (G10):** `scripts/policy-check.cjs` now runs app-level source rules over every `apps/nexus` source file — network module imports only inside `src/core/openai-client.ts` and `src/core/anthropic-client.ts`, those two clients must call `assertSendable`, every `spawn`/`spawnSync`/`execFile`/`execFileSync` call passes `shell: false`, and bare `exec()` calls are refused. The renderer window additionally denies popups (`setWindowOpenHandler`), blocks navigation away from the bundled renderer (`will-navigate`), and runs sandboxed on top of context isolation.
4. **API runtimes** (e.g. `strata-api` talking to the local Strata service) are allow-listed OpenAI-compatible endpoints. Every request body passes `assertSendable` before transmission — including loopback requests, as defense in depth; the one exception is the working folder told to the Strata app on this computer (rule 8). Loopback endpoints (`127.0.0.1`) never leave the machine; non-loopback API endpoints are ordinary app egress and remain subject to rule 1. To find local models (`src/core/local-models.ts`), the app asks 127.0.0.1 at the usual ports of model servers for their model list (`GET /v1/models`, no other content) and reads one number, the port, from the note the Strata app keeps in the user's application data folder; no other computer is asked.
5. **Provider auth policy (owner-directed, D10):** official integrations only.
   - **Claude:** the official Claude Code CLI (launched locally, e.g. `claude -p "<prompt>"` print mode) or an Anthropic **API key** stored encrypted at rest.
   - **OpenAI:** the official ChatGPT/Codex login via the Codex CLI when its terms permit third-party use; otherwise an OpenAI-compatible API key.
   - **Prohibited:** extracting, replaying, spoofing, or repurposing subscription authentication tokens (e.g. Claude Pro/Max OAuth tokens from Claude Code credentials). An implementation that did so was removed on owner instruction; it must not return.
6. **Git write commands (owner Q4, 2026-12-08):** the Git panel may run owner-confirmed `git add`/`git commit` (local only) and `git push`, and `git init` in a project folder without version history when the owner clicks "Start version history". Rules: `shell: false` always; the scoped child environment (rule 2); commands run only on an explicit owner-confirmed UI action — nothing commits or pushes automatically; the confirm dialog discloses that **push traffic belongs to the system git and is NOT filtered by the Nexus egress layer** (the D6 principle). Read-only commands (status, diff, worktree listing, mismatch analysis) remain unrestricted here.

7. **Tools in loops (owner request, 2026-12-24).** A loop gives its agents tools only when the owner picks that in the Loop tab; the default is text only, and the preview states what each agent may do before anything starts.
   - **CLI agents keep their own permission systems** (owner Q1). Nexus only picks one of their native modes and never a bypass or full-access one: Claude Code runs in its `auto` mode (or the `--permission-mode` the owner put in its launch args), or with only Read/Grep/Glob and `dontAsk` for read-only steps; Codex runs in its `workspace-write` or `read-only` sandbox with approvals off, so what the sandbox refuses fails. Their traffic is **not** filtered by Nexus.
   - **The Strata app uses its own tools** under rule 8.
   - **Other API models use tools Nexus runs** (`src/core/workspace-tools.ts`): paths must be relative and stay inside the workspace after links are resolved; `.git` and files that usually hold credentials are off limits; commands come from a short list, run without a shell in the scoped environment, and end after 5 minutes. **This is a guard rail, not a sandbox:** `npm test` or `node <script>` runs workspace code with the user's own rights, and an agent that may edit files can change what that code does. Use it on workspaces you trust, under version control.
   - **Everything sent to an API model passes `assertSendable`.** Tool requests are scanned text by text in the form the model reads them (`payloadTexts`): scanning the JSON encoding would take ordinary code such as `{a:"x"}` for a drive path. Tool results are cleaned first (`safeForModel`): workspace paths become relative, other local paths are masked, and a result that contains a secret is withheld as a whole.
   - **What an agent says it needs is shown, never obeyed.** A loop may stop between passes and show the owner a request written by an agent; only the owner's own answer goes back into the loop.
   - An agent's final message gets the same cleaning before it is stored or passed to another runtime. Tool details shown in the chat are not stored.

8. **Strata's own agent (owner request, 2026-12-25)** (`src/core/strata-agent.ts`). Chats, delegated tasks, relays, and loops on the Strata app of this computer use the agent and the tools Strata has itself.
   - **Only on this computer.** The client refuses any address that is not this computer; a Strata elsewhere is used as a plain model server.
   - **Nexus never uses Strata's full-access mode.** Read-only work runs in Strata's Plan mode, in which nothing can change. Everything else runs in its Manual mode: Strata asks before each change and before it goes out, and Nexus answers (`requestProblem`). Yes: work inside the project folder, the web, Strata's own browser. The owner decides, or in a loop the answer is no: files and commands that reach outside the project, `.git`, files that usually hold credentials, publishing, sending data or files to the web, installing software, closing programs by name, administrator rights, settings and drives of the computer, code that cannot be seen, and tools the owner connected in Strata. Under "Ask first" the owner answers everything.
   - **This is a guard rail, not a sandbox.** A command runs with the user's own rights and can hide what it does; the list catches mistakes. Reading is not asked about: what Strata's agent may read is set in Strata.
   - **Traffic.** Everything Nexus sends to Strata stays on this computer and passes `assertSendable`, with one exception: the request that names the working folder carries that local path, because Strata has to work there. What the agent then looks up on the web is Strata's own traffic and is **not** filtered by Nexus; the Loop tab and Help say so.
   - **Links in an answer** open in the owner's own browser, only on a click and only `http`/`https`; the site stands next to a link whose text does not name it.
   - Strata adds what it remembers about the user to a conversation and may keep notes of its own; that is set in Strata. Nexus drops its conversations there when a chat or a step ends.

### 3.6 Owner compliance rules (standing, D10 addendum)

1. Keep agent CLIs (Claude Code, Codex, OpenCode where used) running **locally on the owner's own machine**.
2. Use the **genuine** Claude Code executable and **its own authentication flow**; the app never reads, stores, or replays its credentials.
3. Use each provider CLI's **native authentication** (e.g. `codex login`); never third-party token-extraction plugins or credential readers.
4. Never rotate accounts or circumvent provider usage limits; the usage tracker exists for transparency, and per-agent concurrency ceilings bound load.
5. Never expose an authenticated instance (this app or any CLI it drives) as an API for other people; the app has no server mode and binds no ports.

## 4. Credentials & storage

1. API keys live in the OS credential store where available, else encrypted at rest inside the app data directory — never in the repo, never plaintext config.
2. All state (usage ledgers, boards, builds, artifacts metadata, settings) lives inside the app directory as JSON files (`data/`) so the whole folder is the user profile. **Owner decision (2026-12-07): JSON stores are ratified** — SQLite or JSON are equivalent for the owner as long as the store behaves like a database and is fast; the current JSON implementation satisfies this, so no migration is required. (FOUNDATION.MD §4.5 named SQLite as the original target.)

## 5. Concurrency (product rule, enforced in app code)

Per FOUNDATION.MD D7/Constraint 8, **per agent node**: at most 2 concurrent operations, at most 1 subagent, subagents only when they can run in parallel with their parent. Configurable per project.