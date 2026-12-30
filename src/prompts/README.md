# Active role prompts

These role prompts are the **only** prompts the plugin uses today. Every key in
`roles.js` has a live call site: host-dispatched subagents (orchestrator,
specMiner, specReviewer, worker, reviewer, challenger, test writer, victory
auditor, Boost workers) or lead wake-up messages (`BOOST.triage`,
`BOOST.leadVerifyPrompt`, `TEAMWORK.interviewer`). Unreachable official role
blueprints (coordinator prompts, sentinel, integrity auditor, explorer) have
been removed; do not add a prompt without a dispatch or wake-up site and a test
proving it is reachable.

Behavior is aligned with the official Antigravity Boost / Teamwork prompts
(public documentation and behavior observed in the locally installed 2.35.x
language server). Wording is our own; no proprietary prompt text is copied.
Earlier revisions adapted community blueprints (`Rea1Felix/agy-skills`, MIT);
that history is kept in `THIRD_PARTY_NOTICES.md`.

`{{...}}` placeholders are substituted by the host before dispatch.

Structured reports: Teamwork plan and gate reports are submitted through the
`bt_submit_report` host tool and validated by `src/kernel/reports.js`. A final
message may carry the same JSON only as exactly one ```` ```bt-report ```` fenced
block, used as a strict fallback when the tool is unavailable. Missing or invalid
reports are never interpreted as `pass`.

Gate command evidence: test writer, challenger and victory auditor run commands
through `bt_run_command`; `teamwork_test_writer` and `teamwork_victory_auditor`
pass verdicts must cite a successful host-recorded command `evidenceId`.
