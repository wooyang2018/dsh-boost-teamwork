# Agent instructions

`dsh-boost-teamwork` is a DeepSeek Harness plugin for `/boost` and `/teamwork`. Root documentation and `docs/` are written in Chinese; code, tests, prompts, and commit messages are written in English. Start with [docs/README.md](docs/README.md) before changing behavior.

## Before changing code

- Inspect `git status`, recent commits, and the files you are about to edit. Other sessions may have uncommitted work in this checkout; preserve unrelated changes and existing commit authors.
- Never run `git reset --hard` and never clear files you did not create. Use targeted edits or `git restore -- <path>`; move broad work into a separate worktree instead of resetting the current one.
- Treat `src/`, `tests/`, `locale/`, and `package.json` as the authority for current behavior. Do not use this file for counts, tool inventories, or DSH version numbers; read the source or manifest.
- Do not bump the version for documentation, tests, or test-only tooling. `package.json` is the only version record.
- Do not commit `.tmp/`, `node_modules/`, generated tarballs, DSH state, credentials, or screenshots containing account information. Local test logs and state may contain real values; only staged content matters.
- Do not add a runtime dependency when Node built-ins or an existing module solve the need.

## Where to work

- Documentation changes and single-file fixes stay in the main checkout.
- A substantial feature that crosses host, kernel, and client surfaces, or needs several reviewable commits, gets its own Git worktree. Commit or clearly account for outstanding work first; uncommitted files do not follow you into a new worktree.
- Test repositories, worktrees created by `/teamwork`, temporary DSH homes, and logs live under `.tmp/`. They are ignored by git and must not be referenced as committed fixtures.

## Commits

Use Conventional Commits: `type(scope): summary`.

- `type`: `feat`, `fix`, `docs`, `test`, `chore`, `refactor`, `perf`, `build`, `ci`, or `merge`.
- `scope`: the affected area, such as `host`, `kernel`, `client`, `prompts`, `worktree`, `docs`, `verify`, or `install`.

Open the body with the problem the change solves: what was wrong, what it cost, and why the previous behavior was inadequate. Do not restate the diff. Wrap prose near 100 columns. Preserve existing commit authors and history; do not amend or rewrite commits you did not create. Do not push or add a remote unless the user asks.

## Reporting back

- Reply in the language the user used. Keep repository-facing text in Chinese unless a file is code, a test, a prompt, or a commit message.
- State which verification layer proved each claim. A lower layer may not be used to declare a higher layer verified: a passing fake host does not prove the real browser works, and a kernel test does not prove a real model completes.
- Report gaps as gaps. If credentials, a running host, or a browser are unavailable, say which behavior remains unverified instead of substituting a synthetic result.
- End every reply with one line naming the branch, whether `git status --porcelain` is empty, and any commit not yet on the remote. If no remote is configured, say so.

## Verification commands

Run the checks that match the changed layer, in this order:

```sh
pnpm check
pnpm pack:verify
```

Run `node --check src/client/client.js` when the client bundle changes. This repository has no `pnpm build` or `pnpm typecheck`; do not copy commands from another repository. `pnpm check` runs the documentation gate and the full test suite; browser tests need an installed Chromium and may be skipped only by their own explicit environment guard, never by editing the check.

`pnpm pack:verify` packs into `.tmp/` and verifies the archive rather than leaving a tarball in the checkout. `pnpm check:compat` checks one installed DSH version read-only, and `pnpm acceptance -- --scenario <id>` runs a real-DSH/browser scenario when its environment is available. Install a local build with `pnpm desktop:install` (`tools/install/install-local.mjs`): it uses DSH's native plugin manager while Desktop may remain running, stages the tarball under the DSH home, and never pre-removes the plugin or deletes `node_modules`. Follow [docs/installation.md](docs/installation.md); never hand-edit a Desktop profile. Activation follows DSH's own reload/restart decision.

Release commands are separate from verification. Publishing npm runs only from the maintainer's machine via `pnpm release:publish:tag` after `docs/releasing.md` requirements are met; tags trigger CI only to verify the registry package and create GitHub Release assets. Never add npm publish or credentials to ordinary tests or CI.

## Verification layers

Prefer the highest layer that can prove the behavior, and work down only when it cannot.

1. **Real model, real browser, isolated DSH.** Use for user-visible orchestration flows and claim only what the run actually exercised. Read credentials through the DSH credentials service; do not copy, print, or commit keys or login URLs.
2. **Real DSH with deterministic state and a real browser.** Use for UI behavior, Action Cards, SSE, locale, and session navigation. `tools/verify/seed-run.mjs` and `tools/verify/fault-proxy.mjs` support these checks without model calls.
3. **Real host or real Git repository with fakes only where required.** Use fake Cordis contexts and synthetic adapters for host/runtime contracts; use temporary Git repositories for worktree, merge, conflict, and cleanup behavior.
4. **Pure kernel tests.** Use for reducers, validation, budgets, evidence rules, and state derivation.

When a user-visible behavior matters, add or update a browser check or a named integration test before relying on a unit test. Keep `pnpm check` green before claiming completion.

### Isolated DSH environments

- Never test against a primary DSH profile or the production `~/.dsh/boost-teamwork` run directory. Use an isolated `DSH_HOME` under `.tmp/` and a dedicated profile.
- Share credentials by pointing the isolated credentials provider at the existing credential file. Copy only non-secret provider fields. Temporary state and full-access fixtures are allowed inside `.tmp/`, but never commit them.
- On Windows, `workspace-write` may fail inside disposable subagent fixtures with a sandbox ACL error. Full access is acceptable only for a throwaway fixture and must be reported as a test-environment choice, not as a product fix.
- Stop test servers, proxies, and browser tabs when a run ends. Keep original logs under `.tmp/`; commit only cropped screenshots and summarized evidence.

## Architecture rules to preserve

These are design constraints, not optional conventions. Each has a landing point in source or tests:

- Kernel modules in `src/kernel/` stay pure and must not import DSH or host code. Reducers derive state only from journal events.
- Run state changes go through `Orchestrator.transition` in `src/host/engine.js` and remain replayable from `journal.jsonl`.
- User decisions are never exposed as model tools. Approval, continue, accept, abort, retry, merge, and cleanup reach `RunRuntime.applyUserDecision` only through the UI HTTP routes or the Action Card kind in `src/host/index.js`.
- Gate and plan reports are validated fail-closed in `src/kernel/reports.js`. Missing or malformed reports must retry only within budget and then escalate to a human; they never default to pass.
- Restricted gate roles fail closed. Tool restrictions use the child's own scoped context (`child.ctx.tools.restrict`) and the synchronous guard in `src/host/index.js`; do not weaken either check.
- Teamwork uses Git worktrees only. There is no copy fallback. Merge and cleanup are explicit user actions; never auto-push, force-remove, or clean an unmerged worktree. See [docs/worktree-isolation.md](docs/worktree-isolation.md).
- Both `locale/zh.json` and `locale/en.json` and the dictionaries in `src/client/client.js` must stay in sync. `tests/client-locale.test.mjs` checks literal keys.
- Prompt text changes must keep the role catalog and contract tests in `tests/prompts.test.mjs` and `tests/reports.test.mjs` aligned with `src/prompts/roles.js`.

## Naming and documentation

- Documentation pages and screenshots use lowercase kebab-case: `worktree-isolation.md`, `action-card-before.png`. Localized reference documents may carry a language suffix such as `usage.en.md`. Directory indexes are named `README.md`. Test files use kebab-case `*.test.mjs`.
- `docs/` describes the current implementation only. Do not add snapshots, superseded specs, or archive folders. History stays in git.
- Every page under `docs/` must be reachable from [docs/README.md](docs/README.md). `tools/check-docs.mjs` enforces local links, reachability, heading structure, and kebab-case names.
- `docs/usage.md` is the `meta.detail` target in `locale/zh.json` and `docs/usage.en.md` is the target in `locale/en.json`. Renaming either requires updating both locale files and the index; the docs check validates that each target exists.
- Keep one document to one role: Reference describes current behavior, How-to gives steps, Explanation gives reasons and tradeoffs, and verification records preserve dated evidence. A verification record may report historical results, but it must not be used as current usage documentation.
- A page opens by naming its reader, the question it answers, and where to read next. Each `##` heading answers one question and works as a search key. Every claim points to a symbol, file, test, or command. For values that drift, point to the authority or give the command that recounts them instead of baking a count into prose.

## Deleting what looks dead

Before deleting a symbol or document, name the test, build, or runtime consequence that shows the deletion is safe. A search with no hits alone is not evidence of safety. Preserve working history in git rather than in duplicate current pages.
