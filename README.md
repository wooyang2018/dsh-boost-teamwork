# Boost + Teamwork

[English](README.md) | [中文](README.zh.md)

Boost + Teamwork is a [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (`dsh`) plugin that adds two orchestration commands to a conversation:

- `/boost <task>` — a high-intensity iterative reasoning pipeline (implementation and investigation routes).
- `/teamwork <goal>` — a long-horizon agent team: scope interview (or `[skip-interview]`), a reviewable spec draft approved by you in a conversation card, milestone execution in an isolated Git worktree, independent gates per milestone, final-tree gates, and an optional zero-trust Victory Auditor before completion. You decide whether to merge or clean up the worktree.

The plugin is conversation-first: a compact run pointer above the composer, native DSH Action Cards, and the **Boost + Teamwork** sidebar workbench surface waiting decisions, progress, and gate evidence. User-only decisions never become model tools.

## Quick start

1. Install the plugin (see [Install](#install)).
2. Open a conversation in a Git workspace and run `/boost Fix the failing tests` or `/teamwork Add a small feature together with its tests`.
3. For `/teamwork`, answer the interview or approve the spec draft on the native Action Card.
4. Follow the run pointer above the composer or open the **Boost + Teamwork** sidebar workbench. After a Teamwork run completes, use the actions in its run detail or Action Card to merge or clean up the worktree.

![Teamwork approval Action Card and run pointer](https://raw.githubusercontent.com/wooyang2018/dsh-boost-teamwork/main/docs/screenshots/market-action-card-before.png)

## Install

Requires DeepSeek Harness with `engines.dsh` compatibility `>=0.4.0-rc.1 <0.4.1` (developed and verified on `0.4.0-rc.2`). The plugin has no npm runtime dependencies and no build step. `/teamwork` additionally requires a valid Git repository; both commands need a configured model provider.

### From the DSH plugin UI or CLI

- In DSH Desktop, open **Plugins → Add plugin** and enter `dsh-boost-teamwork` (or the exact `dsh-boost-teamwork@0.1.1` right after a release).
- With the DSH CLI: `dsh plugin --profile web add dsh-boost-teamwork@0.1.1`. Replace `web` with your profile name. An explicit version avoids pnpm's minimum-release-age delay for an npm version published within the last 24 hours.
- From the GitHub Release tarball: add `https://github.com/wooyang2018/dsh-boost-teamwork/releases/latest/download/dsh-boost-teamwork.tgz` through the DSH plugin UI, or with `dsh plugin --profile <profile> add <tarball>` for a non-Desktop profile. See [installation.md](https://github.com/wooyang2018/dsh-boost-teamwork/blob/main/docs/installation.md) for local installation while DSH is running.

### Local build from source

```powershell
pnpm desktop:install
```

This packs and verifies the current checkout, stages the tarball under the DSH home, and lets DSH's native plugin manager install it while Desktop is running. DSH controls whether the new code loads immediately or asks for a restart.

## Features

### Two orchestration modes

- **Boost** routes a task as solo, coder, or investigator, then runs implement → adversarial improvement → independent verification. Human gates (continue improving, accept, abort) keep you in control when verification fails or budgets run out.
- **Teamwork** turns a goal into a reviewable draft and milestones. Each milestone is checked by Gate 1 (`teamwork_test_writer`) and Gate 2 (`teamwork_reviewer` + `teamwork_challenger`). After all milestones pass, the same gates run on the final tree. In `benchmark`/`demo` modes (or with `[victory=on]`), a zero-trust `victoryAuditor` checks the requirement matrix, integrity/provenance, and independently reruns commands before completion.

### Conversation-first UI

- **Run pointer** above the composer: at most one row for the current conversation. It shows the newest run that needs you (including a completed run awaiting merge/cleanup) and a count of the other waiting items; otherwise it shows one quiet running pointer. It has only **View** and no decision buttons, timeline, or expander.
- **Decision cards** (native DSH Action Cards): Teamwork draft approval, worker-failure retry, milestone retry/abort after repair exhaustion, and Boost human gates. Cards are produced by the lead's reply; buttons reflect current Host run state, and **only your click in the card or run detail takes effect**.
- **Run workbench** in the sidebar (**Boost + Teamwork**): a monochrome double-path merge glyph and strict, mutually exclusive **Needs you / Running / Finished** groups. Rows are passive entries. The detail leads with attention and key facts, then expands on demand into timeline, Boost attempts/lead verdicts or Teamwork gates and their findings/evidence, spec draft (open by default for draft approval), run/workspace info, and actions. You can open the source session from a run.
- Authenticated `GET /api/boost-teamwork/state` and SSE `GET /api/boost-teamwork/events` keep the UI current; actions in run details and decision cards use `POST /api/boost-teamwork/actions`, the same Host user-action path. After approval, the Host AutoRunner advances runs serially and the lead gives a short update at key milestones — no periodic chatter.
- **Worktree delivery** (Teamwork): after `completed`, the run detail/Action Card offers `mergeWorktree` (merge into the baseline branch captured at creation) and `cleanupWorktree` (remove the worktree and safely delete the merged branch). Both are explicit user actions; conflicts abort without leaving a half-merged state; the plugin never pushes; cleanup only uses `git branch -d` and refuses unmerged or dirty worktrees.

### Model tools

`bt_status`, `bt_boost_triage`, `bt_boost_verify`, `bt_teamwork_draft`, `bt_submit_report`, and `bt_run_command`.

- `bt_status`, `bt_boost_triage`, `bt_boost_verify`, `bt_teamwork_draft` serve the lead/main conversation.
- `bt_submit_report` is only for Teamwork subagents dispatched by the Host to submit validated plan/gate JSON. Invalid or missing reports never default to `pass`; they are retried within budget and then escalate to a human gate.
- `bt_run_command` is only for verification roles (`teamwork_test_writer`, `teamwork_challenger`, `teamwork_victory_auditor`) to run tests/audits inside the run worktree (default 300 s timeout, configurable via `gateCommandTimeoutMs`). The Host records command evidence, exit code, and output excerpt in an evidence ledger and returns an `evidenceId`; a `pass` verdict must cite a ledger entry with `exitCode=0` that did not time out. Plain shell self-reported commands are not accepted as `pass` evidence.
- Approval, continue/accept/abort, milestone retry, worktree merge, and cleanup are **not model tools**; the model cannot approve on your behalf or fabricate authoritative events.

### Optional flags for `/teamwork`

`[skip-interview]`, `[mode=development|demo|benchmark]`, `[path=general|focused]`, `[spec=on|off]` (Spec stage; by default only for multi-milestone plans or `benchmark`), and `[victory=on|off]` (Victory Auditor; by default only for `benchmark`/`demo`).

## Screenshots

The workbench with controlled sample runs, showing mutually exclusive **Needs you / Running / Finished** groups (isolated DSH `0.4.0-rc.2`):

![Boost + Teamwork workbench](https://raw.githubusercontent.com/wooyang2018/dsh-boost-teamwork/main/docs/screenshots/market-workbench.png)

Approval card and single-line run pointer in an isolated browser verification run:

![Teamwork draft waiting for approval](https://raw.githubusercontent.com/wooyang2018/dsh-boost-teamwork/main/docs/screenshots/market-action-card-before.png)

After the user approves the Action Card in that isolated run:

![Teamwork run starting after approval](https://raw.githubusercontent.com/wooyang2018/dsh-boost-teamwork/main/docs/screenshots/market-action-card-after.png)

Teamwork completed with final-tree gates passing in the scripted acceptance run:

![Teamwork run completed](https://raw.githubusercontent.com/wooyang2018/dsh-boost-teamwork/main/docs/screenshots/market-teamwork-complete.png)

Boost completed in a deterministic workbench sample:

![Boost run completed](https://raw.githubusercontent.com/wooyang2018/dsh-boost-teamwork/main/docs/screenshots/market-boost-complete.png)

## Limitations and notes

- **Git required for Teamwork.** Teamwork uses Git worktrees only; there is no copy fallback. `[skip-interview]` still requires a valid Git repository. Merge and cleanup are explicit user actions; the plugin never auto-pushes or force-removes a worktree.
- **User-owned decisions.** Approval, continue/accept/abort, retry, merge, and cleanup are reachable only through the UI HTTP routes or native Action Cards, never through model tools.
- **Persistent state.** Runs are stored in `$DSH_HOME/boost-teamwork/runs/<id>/journal.jsonl` (hash-chained journal); the Host writes `ORIGINAL_REQUEST.md`, optional `SPEC.md`, and gate artifacts to `.agents/teamwork/` in the worktree (excluded from git, not merged into the branch). The DSH session log records card actions; the UI RunView is a read-only derived view.
- **Budgets and recovery.** Teamwork allows up to 32 repair rounds per run (configurable via `maxRepairRounds`) and 400 activations; Boost defaults to 12 activations. Exhaustion always opens a human gate (continue adds budget in steps; abort stops) instead of silently cancelling.
- **Fail-closed reports.** Malformed plan/gate/final-gate reports are retried up to `maxContractRetries` (default 2), then a human gate opens (`plan_contract_failed`, `gate_contract_failed`, `final_gate_contract_failed`). Any stuck state opens `orchestrator_stalled`; nothing silently hangs.
- **Role restrictions are enforced by the Host.** Reviewers are read-only and cannot run commands; test writers / challengers / falsifiers can run tests and probes but cannot write files or delegate; if tracked files change before or after a gate run for a verification role, that gate is invalid. Restricted roles refuse to start when the synchronous guard is unavailable.
- **DSH version support.** The package declares `engines.dsh >=0.4.0-rc.1 <0.4.1`; other DSH versions are untested.
- **Verification scope.** See [verification/README.md](https://github.com/wooyang2018/dsh-boost-teamwork/blob/main/docs/verification/README.md) for exactly which flows were exercised with a real model/browser and which remain covered only by synthetic host, fake adapter, or kernel tests.

## Documentation

- [Documentation index](https://github.com/wooyang2018/dsh-boost-teamwork/blob/main/docs/README.md)
- [Usage reference (English)](https://github.com/wooyang2018/dsh-boost-teamwork/blob/main/docs/usage.en.md) · [使用参考（中文）](https://github.com/wooyang2018/dsh-boost-teamwork/blob/main/docs/usage.md)
- [Architecture and design](https://github.com/wooyang2018/dsh-boost-teamwork/blob/main/docs/architecture.md)
- [Installation](https://github.com/wooyang2018/dsh-boost-teamwork/blob/main/docs/installation.md) · [Installation notes and Windows EPERM](https://github.com/wooyang2018/dsh-boost-teamwork/blob/main/docs/installation-notes.md)
- [Worktree isolation](https://github.com/wooyang2018/dsh-boost-teamwork/blob/main/docs/worktree-isolation.md)
- [Antigravity behavior analysis](https://github.com/wooyang2018/dsh-boost-teamwork/blob/main/docs/antigravity-analysis.md)
- [Verification records](https://github.com/wooyang2018/dsh-boost-teamwork/blob/main/docs/verification/README.md)

## License

MIT. See [LICENSE](https://github.com/wooyang2018/dsh-boost-teamwork/blob/main/LICENSE) and [THIRD_PARTY_NOTICES.md](https://github.com/wooyang2018/dsh-boost-teamwork/blob/main/THIRD_PARTY_NOTICES.md).
