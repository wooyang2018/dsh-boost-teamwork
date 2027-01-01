# Boost + Teamwork usage reference

This page is the post-install usage reference: commands, optional flags, UI surfaces, model tools, and limitations. For install steps see [installation.md](installation.md); for architecture and design tradeoffs see [architecture.md](architecture.md).

## Commands

- `/boost <task>` — Start a high-intensity iterative reasoning pipeline from the current conversation (implementation and investigation routes).
- `/teamwork <goal>` — First interview you and produce a reviewable spec draft; after **you approve it on the conversation card**, the run executes milestones in an isolated Git worktree, with independent gates per milestone. After all milestones pass, Gate 1 (build/tests) and Gate 2 (review/challenge) run again on the **final tree**; the run completes only when the final-tree gates pass.

## Optional flags (/teamwork)

- `[skip-interview]` — Skip the interview when a complete spec already exists; the Host creates the worktree and starts automatically.
- `[mode=development|demo|benchmark]` — Integrity mode.
- `[path=general|focused]` — Team topology.
- `[spec=on|off]` — Whether to run the Spec stage (specMiner writes `SPEC.md` → independent read-only specReviewer reviews → orchestrator resubmits the plan). Default `auto`: enabled only for multi-milestone plans or `benchmark` mode; `on` forces it, `off` disables it.
- `[victory=on|off]` — Whether to run the zero-trust Victory Auditor after final-tree gates pass (requirement matrix, integrity/provenance audit, independent command reruns). Default `auto`: enabled for `benchmark`/`demo`; `on` forces it, `off` disables it. `development` skips it by default.

## Interaction surfaces

- **In-conversation run bar** (above the composer): at most one context row for the current conversation. It shows the newest item that needs you (including a completed run awaiting merge/cleanup) plus the count of other waiting items; otherwise it shows at most one quiet running pointer. It has only a **View** entry, no decision buttons, timeline, or expander.
- **Decision cards**: Teamwork draft approval, worker-failure retry, milestone retry/abort after repair exhaustion, and Boost human gates (continue improving / accept / abort).
- **Sidebar "Boost + Teamwork" run workbench**: uses a monochrome double-path merge glyph and strict, mutually exclusive **Needs you / Running / Finished** groups. List rows are passive entries showing the title, mode, attention title or progress, and relative time; clicking opens the detail. The detail is summary-first: attention and key facts come first (Boost route/round/budget; Teamwork milestones/budgets/branch/passed final gates). Timeline, Boost attempts and lead verdicts, Teamwork milestones and gates, per-gate findings/evidence, spec draft, and run info expand and collapse on demand; a draft awaiting approval opens by default. The detail still opens the source session and runs the currently available actions.
- **Post-completion delivery**: when a Teamwork run reaches `completed`, the run detail/Action Card offers `mergeWorktree` (merge into the baseline branch captured at creation) and `cleanupWorktree` (remove the worktree and safely delete the merged branch). Both are explicit user actions; conflicts abort automatically with no half-merged state; the plugin never pushes; cleanup only uses `git branch -d` and refuses unmerged or dirty worktrees.

## Model tools

- `bt_status` — View orchestration state for the current conversation.
- `bt_boost_triage` — Lead selects the Boost route (solo / coder / investigator).
- `bt_boost_verify` — Lead's verification verdict on a Boost report (pass / revise / reject).
- `bt_teamwork_draft` — Submit or update the Phase 1 spec draft; returns `promptDraftHash`. The Lead then emits a native `action-card` block at the end of its reply for the user to approve.
- `bt_submit_report` — Teamwork subagents dispatched by the Host (orchestrator submits the milestone plan; test writer / reviewer / challenger submit gate verdicts) submit structured JSON reports. The Host validates reports; invalid reports are rejected with an error for correction. A missing or malformed report is **never** treated as pass: it is retried a limited number of times and then escalated to a human gate. Only if the tool is unavailable may the subagent fall back to a single ```` ```bt-report ```` fenced block in its final message.
- `bt_run_command` — Only callable by an actively dispatched `teamwork_test_writer`, `teamwork_challenger`, or `teamwork_victory_auditor` to execute commands inside the run worktree (default 300 s timeout, configurable via `gateCommandTimeoutMs`). The Host writes command evidence into a ledger and returns an `evidenceId`, exit code, and output excerpt. A `pass` from `teamwork_test_writer` or `teamwork_victory_auditor` must cite a ledger entry with `exitCode=0` that did not time out; ordinary shell self-reported commands cannot serve as pass evidence.

## Notes and limitations

- Run state is anchored in the plugin's own hash-chained journal (`$DSH_HOME/boost-teamwork/runs/<id>/journal.jsonl`). The DSH session log records card actions; the UI RunView is a read-only derived view.
- Artifacts live under `.agents/teamwork/` in the worktree (excluded from git, never merged into the branch): the Host writes `ORIGINAL_REQUEST.md` (goal text + approved promptDraft + integrity mode); the Spec stage has specMiner write `SPEC.md`; all Teamwork-dispatched contexts include both paths.
- Only user clicks in the UI can trigger approve/continue/accept/abort/retry-type actions; models cannot call them.
- Teamwork workspaces are Git worktrees and are neither auto-merged nor auto-cleaned; `[skip-interview]` also requires a valid Git repository.
- Gates are decided by Gate 1's `teamwork_test_writer` and Gate 2's `teamwork_reviewer`/`teamwork_challenger` giving structured verdicts in parallel; after all milestones pass the same gates run on the final tree. For `benchmark`/`demo` (or `[victory=on]`), the zero-trust `victoryAuditor` then checks the ORIGINAL_REQUEST/SPEC requirement matrix, audits integrity/provenance, and independently reruns canonical commands. A reject triggers repair, followed again by final-tree gates and the final audit.
- Role permissions are enforced by Host code: reviewers are read-only and cannot execute commands; test writers / challengers / falsifiers may run tests and probe commands but must not write files or delegate; if tracked files change before or after a gate for a verification role, that gate is marked invalid. Restricted roles refuse to start when the synchronous guard is unavailable.
- Budgets: Teamwork has at most 32 repair rounds per run (configurable via `maxRepairRounds`) and 400 activations; Boost defaults to 12 activations. Hitting a limit opens a human gate (continue extends budget in steps, abort stops) rather than silently cancelling.
- Structured reports for plans/gates/final gates that stay malformed beyond `maxContractRetries` (default 2) open `plan_contract_failed` / `gate_contract_failed` / `final_gate_contract_failed` human gates; any "cannot progress" state opens `orchestrator_stalled` instead of silently hanging.
- Non-official mechanisms such as `amend`, `reviewGate`, protected tests, and the old final-audit budget have been retired; unreachable prompt blueprints such as `sentinel`, `explorer`, and `auditor` were removed. Prompt blueprints only cover roles with real call sites: `interviewer`, `orchestrator`, `specMiner`, `specReviewer`, `worker`, `reviewer`, `challenger`, `testWriter`, `victoryAuditor` (plus Boost's active prompts).
