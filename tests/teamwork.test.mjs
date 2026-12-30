import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createTeamworkRun, reduceTeamwork, teamworkNextAction, parseTeamworkFlags, validateMilestones,
} from '../src/kernel/teamwork.mjs';
import { attentionOf } from '../src/kernel/attention.js';

function plan() {
  return [
    { id: 'm1', title: 'core module', ownedFiles: ['src/a.js'], dependsOn: [] },
    { id: 'm2', title: 'tests', ownedFiles: ['tests/a.test.js'], dependsOn: ['m1'] },
  ];
}
function approveAndPlan(s) {
  reduceTeamwork(s, { type: 'start', skipInterview: true });
  reduceTeamwork(s, { type: 'orchestrator_started', childId: 'orc-1' });
  reduceTeamwork(s, { type: 'plan', milestones: plan() });
}
const passGates = [{ role: 'test_writer', verdict: 'pass' }, { role: 'reviewer', verdict: 'pass' }, { role: 'challenger', verdict: 'pass' }];
const failGate = [{ role: 'reviewer', verdict: 'revise', findings: [{ severity: 'high', message: 'bug' }] }];

function approveMilestone(s, id) {
  reduceTeamwork(s, { type: 'milestone_started', id });
  reduceTeamwork(s, { type: 'milestone_review', id });
  reduceTeamwork(s, { type: 'gate_result', id, gates: passGates });
}

test('teamwork: flags parsing', () => {
  assert.deepEqual(parseTeamworkFlags('[skip-interview] [mode=benchmark] [path=focused] do x').flags,
    { skipInterview: true, mode: 'benchmark', path: 'focused', spec: undefined, victory: undefined });
  assert.deepEqual(parseTeamworkFlags('[spec=on] [victory=off] do x').flags,
    { skipInterview: false, mode: undefined, path: undefined, spec: 'on', victory: 'off' });
  assert.ok(parseTeamworkFlags('[spec=maybe] do x').errors.some((e) => e.includes('spec')));
  assert.ok(parseTeamworkFlags('[victory=maybe] do x').errors.some((e) => e.includes('victory')));
  assert.equal(parseTeamworkFlags('[path=proof] prove X').errors.some((e) => e.includes('not supported')), true);
  assert.equal(parseTeamworkFlags('just a goal').errors.length, 0);
});

test('teamwork: no worker before approval; draft gates approval', () => {
  const s = createTeamworkRun({ id: 't1', goal: 'migrate', sessionId: 's' });
  reduceTeamwork(s, { type: 'start' });
  assert.equal(s.state, 'interviewing');
  reduceTeamwork(s, { type: 'draft_ready', promptDraft: '# spec' });
  assert.equal(s.state, 'awaiting_approval');
  assert.equal(s.activations, 0); // no worker activation before approval
  assert.equal(teamworkNextAction(s).kind, 'approval_gate');
  reduceTeamwork(s, { type: 'approve' });
  assert.equal(s.state, 'approved');
});

test('teamwork: milestone gated by deps; all gate pass required; worker summary persisted', () => {
  const s = createTeamworkRun({ id: 't2', goal: 'g', sessionId: 's' });
  approveAndPlan(s);
  // m2 cannot start before m1 approved
  reduceTeamwork(s, { type: 'milestone_started', id: 'm2' });
  assert.equal(s.milestones.find((m) => m.id === 'm2').state, 'planned');
  reduceTeamwork(s, { type: 'milestone_started', id: 'm1' });
  assert.equal(s.milestones[0].state, 'active');
  reduceTeamwork(s, { type: 'milestone_review', id: 'm1', summary: 'worker report body' });
  assert.equal(s.milestones[0].state, 'in_review');
  assert.equal(s.milestones[0].workerSummary, 'worker report body');
  // mixed gate result: one fail -> needs_revision
  reduceTeamwork(s, { type: 'gate_result', id: 'm1', gates: [
    { role: 'test_writer', verdict: 'pass' }, { role: 'reviewer', verdict: 'pass' }, { role: 'challenger', verdict: 'revise' },
  ] });
  assert.equal(s.milestones[0].state, 'needs_revision');
  reduceTeamwork(s, { type: 'milestone_repair_started', id: 'm1' });
  assert.equal(s.milestones[0].state, 'repairing');
  reduceTeamwork(s, { type: 'milestone_review', id: 'm1', summary: 'repaired' });
  reduceTeamwork(s, { type: 'gate_result', id: 'm1', gates: passGates });
  assert.equal(s.milestones[0].state, 'approved');
});

test('teamwork: overlapping owned files rejected by plan validator', () => {
  const errs = validateMilestones([
    { id: 'm1', title: 'a', ownedFiles: ['src/a.js', 'src/shared.js'] },
    { id: 'm2', title: 'b', ownedFiles: ['src/shared.js'] },
  ]);
  assert.ok(errs.some((e) => e.includes('owned by both')));
  assert.ok(validateMilestones([{ id: 'm1', title: 'a', ownedFiles: [] }, { id: 'm2', title: 'b', ownedFiles: [], dependsOn: ['m1'] }, { id: 'm1', title: 'dup', ownedFiles: [] }]).some((e) => e.includes('duplicate')));
  assert.ok(validateMilestones([{ id: 'a', title: 'a', ownedFiles: [], dependsOn: ['b'] }, { id: 'b', title: 'b', ownedFiles: [], dependsOn: ['a'] }]).some((e) => e.includes('cycle')));
});

test('teamwork: run-level repair budget exhausted -> awaiting_human; continue grants more repairs', () => {
  const s = createTeamworkRun({ id: 't3', goal: 'g', sessionId: 's', policy: { maxRepairRounds: 2, repairBudgetStep: 5, specPhase: 'off' } });
  approveAndPlan(s);
  reduceTeamwork(s, { type: 'milestone_started', id: 'm1' });
  // failure 1 -> needs_revision (repair 1)
  reduceTeamwork(s, { type: 'milestone_review', id: 'm1' });
  reduceTeamwork(s, { type: 'gate_result', id: 'm1', gates: failGate });
  assert.equal(s.milestones[0].state, 'needs_revision');
  reduceTeamwork(s, { type: 'milestone_repair_started', id: 'm1' });
  assert.equal(s.repairRounds, 1);
  reduceTeamwork(s, { type: 'milestone_review', id: 'm1' });
  // failure 2 -> needs_revision (repair 2)
  reduceTeamwork(s, { type: 'gate_result', id: 'm1', gates: failGate });
  assert.equal(s.milestones[0].state, 'needs_revision');
  reduceTeamwork(s, { type: 'milestone_repair_started', id: 'm1' });
  assert.equal(s.repairRounds, 2);
  reduceTeamwork(s, { type: 'milestone_review', id: 'm1' });
  // failure 3 -> budget exhausted
  reduceTeamwork(s, { type: 'gate_result', id: 'm1', gates: failGate });
  assert.equal(s.milestones[0].state, 'rejected');
  assert.equal(s.state, 'awaiting_human');
  assert.equal(s.humanReason, 'repair_budget_exhausted');
  assert.deepEqual(attentionOf(s).actions.map((a) => a.verb), ['continue', 'abort']);
  reduceTeamwork(s, { type: 'human_decision', decision: 'continue' });
  assert.equal(s.state, 'orchestrating');
  assert.equal(s.policy.maxRepairRounds, 7);
  assert.equal(s.milestones[0].state, 'needs_revision');
});

test('teamwork: plan contract failures are bounded and escalate to a human', () => {
  const s = createTeamworkRun({ id: 'p1', goal: 'g', sessionId: 's', policy: { maxContractRetries: 2 } });
  reduceTeamwork(s, { type: 'start', skipInterview: true });
  reduceTeamwork(s, { type: 'orchestrator_started', childId: 'o1' });
  reduceTeamwork(s, { type: 'plan_invalid', errors: ['missing report'] });
  assert.equal(s.state, 'orchestrating');
  assert.equal(s.planContractFailures, 1);
  reduceTeamwork(s, { type: 'plan_invalid', errors: ['missing report'] });
  assert.equal(s.state, 'orchestrating');
  reduceTeamwork(s, { type: 'plan_invalid', errors: ['missing report'] });
  assert.equal(s.state, 'awaiting_human');
  assert.equal(s.humanReason, 'plan_contract_failed');
  reduceTeamwork(s, { type: 'human_decision', decision: 'continue' });
  assert.equal(s.state, 'orchestrating');
  assert.equal(s.planContractFailures, 0);
});

test('teamwork: gate contract failures retry gates without consuming repair budget', () => {
  const s = createTeamworkRun({ id: 'g1', goal: 'g', sessionId: 's', policy: { maxContractRetries: 1, specPhase: 'off' } });
  approveAndPlan(s);
  reduceTeamwork(s, { type: 'milestone_started', id: 'm1' });
  reduceTeamwork(s, { type: 'milestone_review', id: 'm1', summary: 'done' });
  reduceTeamwork(s, { type: 'gate_invalid', id: 'm1', failures: [{ role: 'teamwork_reviewer', errors: ['missing report'] }] });
  assert.equal(s.milestones[0].state, 'in_review');
  assert.equal(s.milestones[0].contractFailures, 1);
  assert.equal(s.repairRounds, 0);
  assert.equal(teamworkNextAction(s).kind, 'await_gates');
  reduceTeamwork(s, { type: 'gate_invalid', id: 'm1', failures: [{ role: 'teamwork_reviewer', errors: ['missing report'] }] });
  assert.equal(s.state, 'awaiting_human');
  assert.equal(s.humanReason, 'gate_contract_failed');
  reduceTeamwork(s, { type: 'human_decision', decision: 'continue' });
  assert.equal(s.state, 'orchestrating');
  assert.equal(s.milestones[0].state, 'in_review');
  assert.equal(teamworkNextAction(s).kind, 'await_gates');
});

test('teamwork: successor starts fresh generation; plan_successor merges purely and preserves states', () => {
  const s = createTeamworkRun({ id: 't4', goal: 'g', sessionId: 's', policy: { successionAfterSpawns: 3 } });
  approveAndPlan(s);
  approveMilestone(s, 'm1');
  const before = s.milestones[0].state;
  reduceTeamwork(s, { type: 'successor_started', childId: 'orc-2' });
  assert.equal(s.generation, 2);
  assert.equal(s.spawnCount, 0);
  assert.equal(s.successorPending, true);
  assert.equal(teamworkNextAction(s).kind, 'plan_successor');
  // Incoming plan repeats m1 (ignored) and adds m3.
  reduceTeamwork(s, { type: 'plan_successor', milestones: [
    { id: 'm1', title: 'dup', ownedFiles: ['other.js'], dependsOn: [] },
    { id: 'm3', title: 'more', ownedFiles: ['src/more.js'], dependsOn: ['m1'] },
  ] });
  assert.equal(s.milestones.length, 3);
  assert.equal(s.milestones[0].state, before);
  assert.equal(s.milestones[2].state, 'planned');
  assert.equal(s.successorPending, false);
  // Invalid merged plan (overlapping ownership) is rejected without mutation.
  reduceTeamwork(s, { type: 'successor_started', childId: 'orc-3' });
  reduceTeamwork(s, { type: 'plan_successor', milestones: [{ id: 'm4', title: 'bad', ownedFiles: ['tests/a.test.js'], dependsOn: [] }] });
  assert.ok(s.planErrors?.some((e) => e.includes('owned by both')));
  assert.equal(s.milestones.length, 3);
  assert.equal(s.successorPending, true);
});

test('teamwork: all milestones approved -> final gate -> finalize -> completed', () => {
  const s = createTeamworkRun({ id: 't5', goal: 'g', sessionId: 's', policy: { specPhase: 'off' } });
  approveAndPlan(s);
  approveMilestone(s, 'm1');
  assert.equal(teamworkNextAction(s).kind, 'activate');
  approveMilestone(s, 'm2');
  assert.equal(teamworkNextAction(s).kind, 'final_gate');
  // finalize is ignored before the final gate passes
  reduceTeamwork(s, { type: 'finalize' });
  assert.equal(s.state, 'orchestrating');
  reduceTeamwork(s, { type: 'final_gate_result', gates: passGates });
  assert.equal(s.finalGatePassed, true);
  assert.equal(teamworkNextAction(s).kind, 'finalize');
  reduceTeamwork(s, { type: 'finalize' });
  assert.equal(s.state, 'completed');
});

test('teamwork: failed final gate schedules a final repair then re-verifies', () => {
  const s = createTeamworkRun({ id: 't5f', goal: 'g', sessionId: 's', policy: { specPhase: 'off' } });
  approveAndPlan(s);
  approveMilestone(s, 'm1');
  approveMilestone(s, 'm2');
  reduceTeamwork(s, { type: 'final_gate_result', gates: failGate });
  assert.equal(s.finalGatePassed, false);
  assert.equal(s.finalRepairPending, true);
  assert.equal(teamworkNextAction(s).kind, 'final_repair');
  reduceTeamwork(s, { type: 'final_repair_started', findings: failGate });
  assert.equal(s.repairRounds, 1);
  assert.equal(s.finalRepairPending, false);
  reduceTeamwork(s, { type: 'final_repair_done' });
  assert.equal(teamworkNextAction(s).kind, 'final_gate');
  reduceTeamwork(s, { type: 'final_gate_result', gates: passGates });
  assert.equal(teamworkNextAction(s).kind, 'finalize');
  reduceTeamwork(s, { type: 'finalize' });
  assert.equal(s.state, 'completed');
});

test('teamwork: final gate contract failures are bounded; budget exhaustion waits for a human', () => {
  const s = createTeamworkRun({ id: 't5b', goal: 'g', sessionId: 's', policy: { maxContractRetries: 1, maxRepairRounds: 0, specPhase: 'off' } });
  approveAndPlan(s);
  approveMilestone(s, 'm1');
  approveMilestone(s, 'm2');
  reduceTeamwork(s, { type: 'final_gate_invalid', failures: [{ role: 'teamwork_test_writer', errors: ['x'] }], errors: ['x'] });
  assert.equal(s.state, 'orchestrating');
  assert.equal(teamworkNextAction(s).kind, 'final_gate');
  reduceTeamwork(s, { type: 'final_gate_invalid', failures: [{ role: 'teamwork_test_writer', errors: ['x'] }], errors: ['x'] });
  assert.equal(s.state, 'awaiting_human');
  assert.equal(s.humanReason, 'final_gate_contract_failed');
  reduceTeamwork(s, { type: 'human_decision', decision: 'continue' });
  assert.equal(teamworkNextAction(s).kind, 'final_gate');
  reduceTeamwork(s, { type: 'final_gate_result', gates: failGate });
  assert.equal(s.state, 'awaiting_human');
  assert.equal(s.humanReason, 'repair_budget_exhausted');
  assert.equal(s.finalRepairPending, true);
  reduceTeamwork(s, { type: 'human_decision', decision: 'continue' });
  assert.equal(s.state, 'orchestrating');
  assert.equal(teamworkNextAction(s).kind, 'final_repair');
});

test('teamwork: activation budget exhaustion waits for a human; continue extends the allowance', () => {
  const s = createTeamworkRun({ id: 't5c', goal: 'g', sessionId: 's' });
  approveAndPlan(s);
  reduceTeamwork(s, { type: 'budget_exhausted' });
  assert.equal(s.state, 'awaiting_human');
  assert.equal(s.humanReason, 'activation_budget_exhausted');
  assert.deepEqual(attentionOf(s).actions.map((a) => a.verb), ['continue', 'abort']);
  const before = s.activations;
  reduceTeamwork(s, { type: 'human_decision', decision: 'continue' });
  assert.equal(s.state, 'orchestrating');
  assert.equal(s.policy.maxActivationsPerRun, before + 100);
});

test('teamwork: stalled event escalates instead of silently stalling', () => {
  const s = createTeamworkRun({ id: 't5d', goal: 'g', sessionId: 's' });
  approveAndPlan(s);
  reduceTeamwork(s, { type: 'stalled' });
  assert.equal(s.state, 'awaiting_human');
  assert.equal(s.humanReason, 'orchestrator_stalled');
});

test('teamwork: retired events (amend, milestone gate, protected tests, victory audit) are ignored', () => {
  const s = createTeamworkRun({ id: 't7', goal: 'g', sessionId: 's' });
  approveAndPlan(s);
  const before = { state: s.state, draft: s.promptDraft, hash: s.promptDraftHash };
  for (const ev of [
    { type: 'amend', reason: 'x', promptDraft: '# new' },
    { type: 'milestone_human_gate', id: 'm1' },
    { type: 'milestone_human_approved' },
    { type: 'protected_blocked', milestoneId: 'm1', violations: [] },
    { type: 'protected_recheck_ok' },
    { type: 'final_audit', audit: { verdict: 'fail' } },
    { type: 'resume_after_rejection' },
  ]) reduceTeamwork(s, ev);
  assert.equal(s.state, before.state);
  assert.equal(s.promptDraft, before.draft);
  assert.equal(s.promptDraftHash, before.hash);
  assert.equal(s.protectedOk, undefined);
  assert.equal(s.finalAudits, undefined);
});

test('teamwork: finalize is ignored while milestones are not all approved', () => {
  const s = createTeamworkRun({ id: 't8', goal: 'g', sessionId: 's', policy: { specPhase: 'off' } });
  approveAndPlan(s);
  reduceTeamwork(s, { type: 'finalize' });
  assert.equal(s.state, 'orchestrating');
  approveMilestone(s, 'm1');
  approveMilestone(s, 'm2');
  reduceTeamwork(s, { type: 'final_gate_result', gates: passGates });
  assert.equal(teamworkNextAction(s).kind, 'finalize');
});

test('teamwork: cancel from any state', () => {
  const s = createTeamworkRun({ id: 't6', goal: 'g', sessionId: 's' });
  reduceTeamwork(s, { type: 'cancel' });
  assert.equal(s.state, 'aborted');
});

test('teamwork: spec phase auto-triggers for multi-milestone plans and requires a replan', () => {
  const s = createTeamworkRun({ id: 'sp1', goal: 'g', sessionId: 's', policy: { victoryAudit: 'off' } });
  approveAndPlan(s);
  assert.equal(s.specRequired, true);
  assert.equal(s.specApproved, false);
  assert.equal(s.planRevalidated, false);
  assert.equal(teamworkNextAction(s).kind, 'spec_mining');
  reduceTeamwork(s, { type: 'spec_drafted', round: 1 });
  assert.equal(teamworkNextAction(s).kind, 'spec_review');
  reduceTeamwork(s, { type: 'spec_review_result', verdict: 'revise', findings: [{ severity: 'high', message: 'missing R2' }] });
  assert.equal(s.specApproved, false);
  assert.equal(teamworkNextAction(s).kind, 'spec_mining');
  reduceTeamwork(s, { type: 'spec_drafted', round: 2 });
  reduceTeamwork(s, { type: 'spec_review_result', verdict: 'pass', findings: [] });
  assert.equal(s.specApproved, true);
  assert.equal(teamworkNextAction(s).kind, 'plan_revalidate');
  reduceTeamwork(s, { type: 'plan_revalidated', milestones: plan() });
  assert.equal(s.planRevalidated, true);
  assert.equal(teamworkNextAction(s).kind, 'activate');
  // single-milestone development plan skips the spec phase
  const s2 = createTeamworkRun({ id: 'sp2', goal: 'g', sessionId: 's' });
  reduceTeamwork(s2, { type: 'start', skipInterview: true });
  reduceTeamwork(s2, { type: 'orchestrator_started', childId: 'o' });
  reduceTeamwork(s2, { type: 'plan', milestones: [plan()[0]] });
  assert.equal(s2.specRequired, false);
  assert.equal(s2.specApproved, true);
  assert.equal(s2.planRevalidated, true);
});

test('teamwork: spec review exhaustion escalates and continue grants more rounds', () => {
  const s = createTeamworkRun({ id: 'sp3', goal: 'g', sessionId: 's', policy: { maxSpecRounds: 1, specRoundStep: 3, victoryAudit: 'off' } });
  approveAndPlan(s);
  reduceTeamwork(s, { type: 'spec_drafted', round: 1 });
  reduceTeamwork(s, { type: 'spec_review_result', verdict: 'revise', findings: [{ severity: 'high', message: 'x' }] });
  assert.equal(s.state, 'awaiting_human');
  assert.equal(s.humanReason, 'spec_review_failed');
  assert.deepEqual(attentionOf(s).actions.map((a) => a.verb), ['continue', 'abort']);
  reduceTeamwork(s, { type: 'human_decision', decision: 'continue' });
  assert.equal(s.state, 'orchestrating');
  assert.equal(s.policy.maxSpecRounds, 4);
  assert.equal(teamworkNextAction(s).kind, 'spec_mining');
});

test('teamwork: command evidence ledger assigns monotonic ids and replays safely', () => {
  const s = createTeamworkRun({ id: 'ce1', goal: 'g', sessionId: 's' });
  reduceTeamwork(s, { type: 'start', skipInterview: true });
  reduceTeamwork(s, { type: 'orchestrator_started', childId: 'o' });
  reduceTeamwork(s, { type: 'plan', milestones: [plan()[0]] });
  reduceTeamwork(s, { type: 'command_evidence', cmd: 'npm test', role: 'teamwork_test_writer', exitCode: 0, stdoutSha256: 'a'.repeat(64) });
  reduceTeamwork(s, { type: 'command_evidence', cmd: 'npm run bench', role: 'teamwork_challenger', exitCode: 1, timedOut: false });
  assert.equal(s.commandEvidence.length, 2);
  assert.equal(s.commandEvidence[0].evidenceId, 'ev-1');
  assert.equal(s.commandEvidence[1].evidenceId, 'ev-2');
  assert.equal(s.commandEvidence[1].exitCode, 1);
  assert.equal(s.commandEvidenceSeq, 2);
});

test('teamwork: victory audit requirement is derived from integrity mode and gates finalize', () => {
  const s = createTeamworkRun({ id: 'va1', goal: 'g', sessionId: 's', mode: 'development', policy: { specPhase: 'off', victoryAudit: 'on' } });
  approveAndPlan(s);
  approveMilestone(s, 'm1');
  approveMilestone(s, 'm2');
  reduceTeamwork(s, { type: 'final_gate_result', gates: passGates });
  assert.equal(s.finalGatePassed, true);
  assert.equal(s.victoryRequired, true);
  assert.equal(s.victoryPassed, false);
  assert.equal(teamworkNextAction(s).kind, 'victory_audit');
  // finalize is ignored while the audit is pending
  reduceTeamwork(s, { type: 'finalize' });
  assert.equal(s.state, 'orchestrating');
  reduceTeamwork(s, { type: 'victory_audit_result', verdict: 'pass', findings: [], evidence: [] });
  assert.equal(s.victoryPassed, true);
  assert.equal(teamworkNextAction(s).kind, 'finalize');
  reduceTeamwork(s, { type: 'finalize' });
  assert.equal(s.state, 'completed');
  // benchmark auto-requires the audit; development auto does not
  const b = createTeamworkRun({ id: 'va2', goal: 'g', sessionId: 's', mode: 'benchmark' });
  reduceTeamwork(b, { type: 'start', skipInterview: true });
  reduceTeamwork(b, { type: 'orchestrator_started', childId: 'o' });
  reduceTeamwork(b, { type: 'plan', milestones: [plan()[0]] });
  reduceTeamwork(b, { type: 'spec_drafted', round: 1 });
  reduceTeamwork(b, { type: 'spec_review_result', verdict: 'pass', findings: [] });
  reduceTeamwork(b, { type: 'plan_revalidated', milestones: [plan()[0]] });
  approveMilestone(b, 'm1');
  reduceTeamwork(b, { type: 'final_gate_result', gates: passGates });
  assert.equal(b.victoryRequired, true);
  assert.equal(teamworkNextAction(b).kind, 'victory_audit');
});

test('teamwork: victory audit rejection resets the final gate and schedules final repair', () => {
  const s = createTeamworkRun({ id: 'va3', goal: 'g', sessionId: 's', policy: { specPhase: 'off', victoryAudit: 'on' } });
  approveAndPlan(s);
  approveMilestone(s, 'm1');
  approveMilestone(s, 'm2');
  reduceTeamwork(s, { type: 'final_gate_result', gates: passGates });
  reduceTeamwork(s, { type: 'victory_audit_result', verdict: 'reject', findings: [{ severity: 'critical', message: 'R2 uncovered' }], evidence: [] });
  assert.equal(s.victoryPassed, false);
  assert.equal(s.finalGatePassed, false);
  assert.equal(s.finalRepairPending, true);
  assert.equal(s.victoryRounds, 1);
  assert.equal(teamworkNextAction(s).kind, 'final_repair');
  reduceTeamwork(s, { type: 'final_repair_started', findings: s.victoryFindings });
  assert.equal(s.repairRounds, 1);
  reduceTeamwork(s, { type: 'final_repair_done' });
  assert.equal(teamworkNextAction(s).kind, 'final_gate');
});

test('teamwork: worktree merge/cleanup events only apply to completed runs and keep state', () => {
  const s = createTeamworkRun({ id: 'wt1', goal: 'g', sessionId: 's', policy: { specPhase: 'off' } });
  reduceTeamwork(s, { type: 'start', skipInterview: true });
  reduceTeamwork(s, { type: 'worktree_ready', worktree: { path: 'C:/tmp/wt', branch: 'teamwork/x', repositoryRoot: 'C:/tmp/repo', baseBranch: 'main' } });
  reduceTeamwork(s, { type: 'worktree_merged', commit: 'abc', mergedInto: 'main' });
  assert.equal(s.worktree.mergedAt, undefined, 'not completed yet');
  approveAndPlan(s);
  approveMilestone(s, 'm1');
  approveMilestone(s, 'm2');
  reduceTeamwork(s, { type: 'final_gate_result', gates: passGates });
  reduceTeamwork(s, { type: 'finalize' });
  assert.equal(s.state, 'completed');
  assert.equal(attentionOf(s).reason, 'teamwork-worktree-merge');
  reduceTeamwork(s, { type: 'worktree_merged', commit: 'abc', mergedInto: 'main' });
  assert.equal(s.worktree.mergedAt > 0, true);
  assert.equal(attentionOf(s).reason, 'teamwork-worktree-cleanup');
  reduceTeamwork(s, { type: 'worktree_cleaned' });
  assert.equal(s.worktree.cleanedAt > 0, true);
  assert.equal(attentionOf(s), null);
});
