# SPS Standard — Structured Programming Specification

**Status:** Mandatory for this repository.
**Authority:** The SPS validator (`scripts/sps-validate.cjs`) is the authority on structural SPS compliance, not the coding agent.

## 1. Scope

Every in-scope function, method, and callable declaration must have an SPS specification.

**In scope:** hand-written callables in source files (`.js .cjs .mjs .ts .mts .cts .jsx .tsx`, case-insensitive), including test files: function declarations and expressions, generators, arrow functions (assigned to variables, object properties, or class fields), object and class methods, and `module.exports`/`exports` assignments.
**Out of scope:** generated files (a `@generated`, `DO NOT EDIT`, or `AUTO-GENERATED` marker in a comment line within the first 6 lines — a marker anywhere else does not count), vendored code, excluded directories, dot directories, and nested git checkouts such as agent worktrees (see `lib/js-scan.cjs`), test fixtures, build artifacts, TypeScript interface/type members, and overload signatures without a body.

Callable detection is shared by the validator and the inventory generator (`lib/js-scan.cjs`), so `REPO_MAP.md` and the validator always agree on scope.

## 2. Required Fields

| Field | Meaning |
|---|---|
| `@sps` | Specification identifier (unique across the repository — enforced; stable; e.g. `auth.hashPassword`). |
| `@what` | Purpose and responsibility of the callable. |
| `@params` | Every parameter, including its meaning (`none` when there are none). Destructured parameters: name every bound identifier (e.g. `[a, b]`, `{ c, d }`). Every documented name must exist in the signature (enforced, except for callables with destructured parameters); dotted names such as `opts.name` are allowed. |
| `@sideEffects` | Mutations, I/O, network, database, and external effects (or `none`). |

## 3. Conditional Fields

| Field | When required |
|---|---|
| `@returns` | When a value is returned — enforced for a `return <value>` outside nested functions, a concise arrow body (unless it starts with `void`), and generators. |
| `@pre` | When meaningful preconditions exist. |
| `@post` | When meaningful postconditions exist. |
| `@throws` | Expected exceptions and error conditions. |
| `@invariants` | Conditions that must remain true across calls. |

## 4. Format

SPS is a JSDoc-style block placed immediately before the declaration:

```js
/**
 * @sps auth.hashPassword
 * @what Derive a salted password hash for storage.
 * @params {string} password - Plaintext password from the caller.
 * @params {number} rounds - Key derivation iteration count.
 * @sideEffects Reads the system CSPRNG.
 * @returns {string} Encoded hash string of the form algo$rounds$salt$digest.
 * @throws {RangeError} If rounds < 1000.
 */
```

Specifications must describe **actual implementation behavior**, never assumed or intended behavior.

## 5. Agent Rules

1. Review existing SPS before modifying any function.
2. Create SPS documentation for every new in-scope function.
3. Update SPS whenever implementation behavior or its contract changes.
4. Document every parameter and keep specifications synchronized with signatures.
5. Never invent, remove, or weaken specifications without justification.
6. Respect generated files and excluded directories.
7. Do not consider work complete until applicable SPS validation passes.

## 6. Validation

Run via `scripts/sps-validate.cjs`:

- **Mode A — Incremental:** validates every callable in the changed files (fast feedback; prevents new compliance debt). Usage: `node scripts/sps-validate.cjs --incremental [files...]`. With no files it uses `git status` (staged, unstaged, untracked — including files inside new folders — and renamed files). A file argument that does not exist or lies outside the repository is a usage error (exit 2).
- **Mode B — Full:** validates every in-scope function in the repository. Usage: `node scripts/sps-validate.cjs --full`. Suitable for CI and release verification.

Machine-readable inventory of in-scope functions lives in `REPO_MAP.md` and `scripts/repo-map.json`, produced by `node scripts/repo-map.cjs`. `node scripts/repo-map.cjs --check` fails when they are stale.

## 7. Guiding Principle

SPS documents the actual contract of code. The validator enforces compliance; agents maintain it.