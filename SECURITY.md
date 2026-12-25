# SECURITY & PORTABILITY POLICY

**Report a security problem:** please do not open a public issue. On the project's GitHub page, choose
**Security**, then **Report a vulnerability**. Only the owner sees it. What agents may do in the app, and
what is not filtered, is described in [the app's own policy](apps/nexus/SECURITY.md).

**Status:** Mandatory for this repository. Enforced by `scripts/policy-check.cjs`.
Run before considering any work complete: `node scripts/policy-check.cjs` (alongside `node scripts/sps-validate.cjs --full`).

## 1. Secrets

1. No secret of any kind may be committed: API keys, tokens, passwords, private keys, credentials, connection strings.
2. Secrets live only outside the repository (environment variables injected at runtime, or an untracked local file covered by `.gitignore`).
3. `.env`-style files are never committed; only `.env.example` templates with placeholder values are allowed.
4. The policy checker scans **every text file** (source, Markdown, JSON, YAML, config files, and dotfiles such as `.npmrc`) for secret patterns: private-key blocks, quoted credential assignments (including JSON keys such as `"apiKey": "…"`), known key prefixes (OpenAI/Anthropic-style `sk-`, GitHub `ghp_`/`github_pat_`, GitLab, npm, Slack, AWS, Google), and `Bearer` tokens. Pattern matching is a safety net with inherent false positives/negatives — it does not replace review. Excluded from every scan: the standard excluded directories (`lib/js-scan.cjs` `EXCLUDED_DIRS`) and nested git checkouts below the repository root — a directory holding its own `.git` entry, such as an agent worktree under `apps/nexus/data/worktrees`. A worktree's files are scanned at their real paths once its branch is merged here (owner decision 2026-12-11).

## 2. Outbound traffic — mandatory filtering

1. Internet connectivity is allowed, but **all outbound data sent by this repository's code must pass through the single egress chokepoint** `lib/egress.cjs`.
2. The chokepoint filters every outbound payload for secrets and local filesystem paths (`assertSendable`) before any transmission. It accepts strings, binary buffers, `URLSearchParams`, and plain objects/arrays (every key and string value is scanned, and percent-encoded text is decoded first). Any other payload type — `Map`, `Set`, class instances, functions, circular structures — is rejected with a `TypeError`, because it cannot be scanned reliably.
3. Direct network APIs are **prohibited outside `lib/egress.cjs`**. The policy checker flags:
   - `fetch(`, `new WebSocket`, `new EventSource`, `XMLHttpRequest`, `sendBeacon`;
   - imports of `http`, `https`, `http2`, `net`, `dns`, `dgram`, `tls` (with or without the `node:` prefix) and of common HTTP client packages (`undici`, `node-fetch`, `axios`, `got`, `ws`, …), whether by `require()`, `import … from`, or dynamic `import()`;
   - low-level bindings (`process.binding`, `internalBinding`);
   - network tools (`curl`, `wget`, `ssh`, `Invoke-WebRequest`, …) and git network commands (`push`, `pull`, `fetch`, `clone`, …) launched through `child_process`.
4. Outbound features must document exactly which fields leave the machine and why.
5. **Out-of-process traffic is not covered.** The chokepoint only sees data that this repository's own code hands to it. Separate programs started by this code — for example third-party CLI agents — open their own network connections; that traffic does not pass through `lib/egress.cjs` and is not filtered by it. Any feature that launches such a program must say so to the user.

**Disclosure:** static checks cannot prove runtime behavior. The chokepoint rule makes every in-process network egress path visible and auditable in one place; it does not make leaks impossible.

## 3. Local file disclosure

1. Generated outputs (REPO_MAP.md, repo-map.json, and any future artifact) must not contain absolute local paths — use repository-relative paths or the repository name only.
2. Source files must not hardcode absolute paths; everything resolves relative to the repository root (`__dirname`/argv-based resolution only).
3. Documentation and logs must not embed machine-specific locations.
4. The policy checker scans every text file — **including generated outputs** — for absolute path patterns: Windows drive letters (raw and JSON/JS-escaped), UNC paths, Unix home directories, macOS volumes, and mounted-drive / Git Bash paths (`/mnt/<drive>/…`, `/<drive>/Users/…`). File extensions are matched case-insensitively (`FOUNDATION.MD` is scanned like `README.md`).
5. Binary files (images, PDFs) cannot be scanned. Screenshots and other binaries must be reviewed by hand for personal data and local paths before they are committed.

## 4. Portability

The project must be portable and **fully relocatable**:

1. **Zero dependencies:** Node.js standard library only; no npm packages.
2. **Cross-platform:** no OS-specific commands, separators, or drive assumptions in code. Text files are stored with LF line endings (`.gitattributes`), so every checkout behaves the same.
3. **Relocatable:** the repository runs from any folder on any machine; nothing is written outside the repository directory; no registry, no global state.
4. **Self-contained state:** all persisted data lives inside the repository.

## 5. Enforcement summary

| Check | Rule | Enforced by |
|---|---|---|
| Secrets in any text file | §1 | `policy-check.cjs` secret patterns (shared with `lib/egress.cjs`) |
| Unfiltered egress paths | §2 | network-API scan of source files outside `lib/egress.cjs` |
| Absolute paths in source/docs/artifacts | §3 | path-pattern scan (shared with `lib/egress.cjs`) |
| Committed env files | §1 | env-file scan + `.gitignore` coverage |
| Opt-outs | — | none: generated-file markers do not exempt a file from these checks |

The checker is the authority on structural policy compliance, like the SPS validator.
