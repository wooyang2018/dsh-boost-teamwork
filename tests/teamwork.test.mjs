import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createTeamworkRun, reduceTeamwork, teamworkNextAction, parseTeamworkFlags, validateMilestones,
} from '../src/kernel/teamwork.mjs';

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

test('teamwork: flags parsing', () => {
  assert.deepEqual(parseTeamworkFlags('[skip-interview] [mode=benchmark] [path=focused] do x').flags,
    { skipInterview: true, mode: 'benchmark', path: 'focused' });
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

test('teamwork: milestone gated by deps; all gate pass required', () => {
  const s = createTeamworkRun({ id: 't2', goal: 'g', sessionId: 's' });
  approveAndPlan(s);
  // m2 cannot start before m1 approved
  reduceTeamwork(s, { type: 'milestone_started', id: 'm2' });
  assert.equal(s.milestones.find((m) => m.id === 'm2').state, 'planned');
  reduceTeamwork(s, { type: 'milestone_started', id: 'm1' });
  assert.equal(s.milestones[0].state, 'active');
  reduceTeamwork(s, { type: 'milestone_review', id: 'm1' });
  assert.equal(s.milestones[0].state, 'in_review');
  // mixed gate result: one fail -> needs_revision
  reduceTeamwork(s, { type: 'gate_result', id: 'm1', gates: [
    { role: 'test_writer', verdict: 'pass' }, { role: 'reviewer', verdict: 'pass' }, { role: 'challenger', verdict: 'revise' },
  ] });
  assert.equal(s.milestones[0].state, 'needs_revision');
  reduceTeamwork(s, { type: 'milestone_repair_started', id: 'm1' });
  assert.equal(s.milestones[0].state, 'repairing');
  reduceTeamwork(s, { type: 'milestone_started', id: 'm1' });
  assert.equal(s.milestones[0].state, 'active');
  reduceTeamwork(s, { type: 'milestone_review', id: 'm1' });
  reduceTeamwork(s, { type: 'gate_result', id: 'm1', gates: [
    { role: 'test_writer', verdict: 'pass' }, { role: 'reviewer', verdict: 'pass' }, { role: 'challenger', verdict: 'pass' },
  ] });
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

test('teamwork: repairs exhausted -> rejected milestone -> human gate', () => {
  const s = createTeamworkRun({ id: 't3', goal: 'g', sessionId: 's' });
  approveAndPlan(s);
  // first attempt + one allowed repair (default maxMilestoneRepairs = 2 -> allowed attempts 3)
  for (let i = 0; i < 3; i++) {
    if (i === 0) reduceTeamwork(s, { type: 'milestone_started', id: 'm1' });
    else reduceTeamwork(s, { type: 'milestone_repair_started', id: 'm1' });
    if (s.milestones[0].state === 'needs_revision') { /* not started */ }
    reduceTeamwork(s, { type: 'milestone_review', id: 'm1' });
    reduceTeamwork(s, { type: 'gate_result', id: 'm1', gates: [{ role: 'reviewer', verdict: 'revise', findings: [{ severity: 'critical' }] }] });
  }
  assert.equal(s.milestones[0].state, 'rejected');
  assert.equal(teamworkNextAction(s).kind, 'human_gate');
});

test('teamwork: successor starts fresh generation at spawn threshold', () => {
  const s = createTeamworkRun({ id: 't4', goal: 'g', sessionId: 's', policy: { successionAfterSpawns: 3 } });
  approveAndPlan(s);
  // 3 spawns: start m1, review m1, repair m1 -> after repair gate pass, spawnCount=4 >= 3
  reduceTeamwork(s, { type: 'milestone_started', id: 'm1' });
  reduceTeamwork(s, { type: 'milestone_review', id: 'm1' });
  reduceTeamwork(s, { type: 'gate_result', id: 'm1', gates: [{ role: 'reviewer', verdict: 'revise' }] });
  reduceTeamwork(s, { type: 'milestone_repair_started', id: 'm1' });
  reduceTeamwork(s, { type: 'milestone_review', id: 'm1' });
  reduceTeamwork(s, { type: 'gate_result', id: 'm1', gates: [{ role: 'test_writer', verdict: 'pass' }, { role: 'challenger', verdict: 'pass' }, { role: 'reviewer', verdict: 'pass' }] });
  assert.equal(s.milestones[0].state, 'approved');
  // m2 needs its own start first; successor condition only checked by driver when all approved (nextAction)
  reduceTeamwork(s, { type: 'milestone_started', id: 'm2' });
  reduceTeamwork(s, { type: 'milestone_review', id: 'm2' });
  reduceTeamwork(s, { type: 'gate_result', id: 'm2', gates: [{ role: 'test_writer', verdict: 'pass' }, { role: 'challenger', verdict: 'pass' }, { role: 'reviewer', verdict: 'pass' }] });
  const genBefore = s.generation;
  const action = teamworkNextAction(s);
  const after = reduceTeamwork(s, { type: 'successor_started', childId: 'orc-2' });
  assert.equal(after.generation, genBefore + 1);
  assert.equal(after.spawnCount, 0);
});

test('teamwork: all milestones approved -> finalize -> completed (no separate victory auditor)', () => {
  const s = createTeamworkRun({ id: 't5', goal: 'g', sessionId: 's' });
  approveAndPlan(s);
  reduceTeamwork(s, { type: 'milestone_started', id: 'm1' });
  reduceTeamwork(s, { type: 'milestone_review', id: 'm1' });
  reduceTeamwork(s, { type: 'gate_result', id: 'm1', gates: [{ role: 'test_writer', verdict: 'pass' }, { role: 'reviewer', verdict: 'pass' }, { role: 'challenger', verdict: 'pass' }] });
  assert.equal(teamworkNextAction(s).kind, 'activate');
  reduceTeamwork(s, { type: 'milestone_started', id: 'm2' });
  reduceTeamwork(s, { type: 'milestone_review', id: 'm2' });
  reduceTeamwork(s, { type: 'gate_result', id: 'm2', gates: [{ role: 'test_writer', verdict: 'pass' }, { role: 'reviewer', verdict: 'pass' }, { role: 'challenger', verdict: 'pass' }] });
  assert.equal(teamworkNextAction(s).kind, 'finalize');
  reduceTeamwork(s, { type: 'finalize' });
  assert.equal(s.state, 'completed');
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
  const s = createTeamworkRun({ id: 't8', goal: 'g', sessionId: 's' });
  approveAndPlan(s);
  reduceTeamwork(s, { type: 'finalize' });
  assert.equal(s.state, 'orchestrating');
  for (const id of ['m1', 'm2']) {
    reduceTeamwork(s, { type: 'milestone_started', id });
    reduceTeamwork(s, { type: 'milestone_review', id });
    reduceTeamwork(s, { type: 'gate_result', id, gates: [{ role: 'test_writer', verdict: 'pass' }, { role: 'reviewer', verdict: 'pass' }, { role: 'challenger', verdict: 'pass' }] });
  }
  assert.equal(teamworkNextAction(s).kind, 'finalize');
});

test('teamwork: cancel from any state', () => {
  const s = createTeamworkRun({ id: 't6', goal: 'g', sessionId: 's' });
  reduceTeamwork(s, { type: 'cancel' });
  assert.equal(s.state, 'aborted');
});
