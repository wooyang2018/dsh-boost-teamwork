import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Orchestrator, rolesForGate, reportFromAttempt } from '../src/host/engine.js';
import { createTeamworkRun, reduceTeamwork, teamworkNextAction, DEFAULT_TEAMWORK_POLICY } from '../src/kernel/teamwork.mjs';
import { parseStrictReport } from '../src/kernel/reports.js';

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'bt-drive-')); }

const PLAN = { milestones: [{ id: 'm1', title: 'a', ownedFiles: ['a.js'], dependsOn: [] }] };
const PLAN2 = {
  milestones: [
    { id: 'm1', title: 'a', ownedFiles: ['a.js'], dependsOn: [] },
    { id: 'm2', title: 'b', ownedFiles: ['b.js'], dependsOn: ['m1'] },
  ],
};

/** A passing gate report; verification-class roles cite a host-recorded command evidenceId. */
function gatePass(o, run, role) {
  if (role === 'teamwork_test_writer' || role === 'teamwork_victory_auditor') {
    const cmd = role === 'teamwork_victory_auditor' ? 'npm test --audit' : 'npm test';
    const sha = 'a'.repeat(64);
    o.transition(run.id, {
      type: 'command_evidence', cmd, role, milestone: null, phase: null, exitCode: 0,
      stdoutSha256: sha, stderrSha256: sha, stdoutExcerpt: 'ok', stderrExcerpt: '',
    });
    const rec = o.get(run.id).commandEvidence.slice(-1)[0];
    return { activationId: role + '-1', status: 'completed', report: { verdict: 'pass', findings: [], evidence: [{ evidenceId: rec.evidenceId, summary: 'tests ran', cmd, exitCode: 0 }] } };
  }
  return { activationId: role + '-1', status: 'completed', report: { verdict: 'pass', findings: [], evidence: [{ summary: 'reviewed' }] } };
}

function synthetic(o, overrides = {}) {
  const calls = [];
  const activate = async (run, role, info) => {
    calls.push({ role, phase: info.phase, info });
    if (overrides.activate) return overrides.activate(o, run, role, info, calls);
    if (role === 'teamwork_orchestrator') return { activationId: 'orc-1', status: 'completed', report: PLAN };
    if (role === 'teamwork_spec_miner') return { activationId: 'sm-1', status: 'completed', summary: 'SPEC.md written' };
    if (role === 'teamwork_spec_reviewer') return { activationId: 'sr-1', status: 'completed', report: { verdict: 'pass', findings: [], evidence: [{ summary: 'spec checked' }] } };
    if (role === 'teamwork_worker') return { activationId: 'w-1', status: 'completed', summary: 'done' };
    return gatePass(o, run, role);
  };
  return { calls, deps: { wakeLead: () => {}, notifyHuman: () => {}, activate } };
}

async function readyRun(o, { policy = {}, mode = 'development' } = {}) {
  const s = o.startTeamwork({ goal: 'build thing', sessionId: 'sess', policy, mode });
  o.transition(s.id, { type: 'start', skipInterview: true });
  o.transition(s.id, { type: 'approve', promptDraft: '# spec' });
  return s;
}

test('teamwork kernel: defaults are run-level and self-consistent; retired policies absent', () => {
  assert.equal(DEFAULT_TEAMWORK_POLICY.successionAfterSpawns, 32);
  assert.equal(DEFAULT_TEAMWORK_POLICY.artifactMode, 'full');
  assert.equal(DEFAULT_TEAMWORK_POLICY.maxRepairRounds, 32);
  assert.equal(DEFAULT_TEAMWORK_POLICY.maxActivationsPerRun, 400);
  assert.equal(DEFAULT_TEAMWORK_POLICY.maxContractRetries, 2);
  assert.equal(DEFAULT_TEAMWORK_POLICY.maxSpecRounds, 2);
  assert.equal(DEFAULT_TEAMWORK_POLICY.specPhase, 'auto');
  assert.equal(DEFAULT_TEAMWORK_POLICY.victoryAudit, 'auto');
  assert.equal(DEFAULT_TEAMWORK_POLICY.maxMilestoneRepairs, undefined);
  assert.equal(DEFAULT_TEAMWORK_POLICY.reviewGate, undefined);
  assert.equal(DEFAULT_TEAMWORK_POLICY.maxFinalAudits, undefined);
});

test('teamwork kernel: context pressure triggers successor; pending children block spawn-threshold succession', () => {
  const s = createTeamworkRun({ id: 'c1', goal: 'g', sessionId: 's', policy: { successionAfterSpawns: 3 } });
  reduceTeamwork(s, { type: 'start', skipInterview: true });
  reduceTeamwork(s, { type: 'orchestrator_started', childId: 'o1' });
  reduceTeamwork(s, { type: 'plan', milestones: [{ id: 'm1', title: 'a', ownedFiles: ['a.js'] }] });
  reduceTeamwork(s, { type: 'milestone_started', id: 'm1' });
  reduceTeamwork(s, { type: 'child_started' });
  reduceTeamwork(s, { type: 'milestone_review', id: 'm1' });
  reduceTeamwork(s, { type: 'gate_result', id: 'm1', gates: [{ role: 'reviewer', verdict: 'pass' }] });
  assert.equal(s.spawnCount, 2); // 1 worker + 1 gate
  reduceTeamwork(s, { type: 'final_gate_result', gates: [{ role: 'reviewer', verdict: 'pass' }, { role: 'test_writer', verdict: 'pass' }, { role: 'challenger', verdict: 'pass' }] });
  assert.equal(s.spawnCount, 5); // final gates also count as spawns
  assert.equal(teamworkNextAction(s).kind, 'finalize', 'pending child blocks succession');
  reduceTeamwork(s, { type: 'child_completed' });
  assert.equal(teamworkNextAction(s).kind, 'successor');
  const s2 = createTeamworkRun({ id: 'c2', goal: 'g', sessionId: 's' });
  reduceTeamwork(s2, { type: 'start', skipInterview: true });
  reduceTeamwork(s2, { type: 'orchestrator_started', childId: 'o2' });
  reduceTeamwork(s2, { type: 'plan', milestones: [{ id: 'm1', title: 'a', ownedFiles: ['a.js'] }] });
  reduceTeamwork(s2, { type: 'milestone_started', id: 'm1' });
  reduceTeamwork(s2, { type: 'milestone_review', id: 'm1' });
  reduceTeamwork(s2, { type: 'gate_result', id: 'm1', gates: [{ role: 'reviewer', verdict: 'pass' }] });
  reduceTeamwork(s2, { type: 'context_pressure', pressure: true });
  assert.deepEqual(teamworkNextAction(s2), { kind: 'successor', gen: 2, reason: 'context_pressure' });
});

test('engine: driveTeamwork runs plan -> worker -> gates -> final gate -> finalize', async () => {
  const o = new Orchestrator({ stateDir: tmp() });
  const s = await readyRun(o);
  const { calls, deps } = synthetic(o);
  let r = await o.driveTeamwork(s.id, deps);
  assert.equal(r.kind, 'planned');
  r = await o.driveTeamwork(s.id, deps);
  assert.equal(r.kind, 'milestone_done');
  assert.equal(o.get(s.id).milestones[0].state, 'approved');
  r = await o.driveTeamwork(s.id, deps);
  assert.equal(r.kind, 'final_gate_done');
  assert.equal(r.passed, true);
  r = await o.driveTeamwork(s.id, deps);
  assert.equal(r.kind, 'completed');
  assert.equal(o.get(s.id).state, 'completed');
  const gateCalls = calls.filter((c) => ['teamwork_test_writer', 'teamwork_reviewer', 'teamwork_challenger'].includes(c.role));
  assert.equal(gateCalls.filter((c) => c.info.phase === 'gate').length, 3);
  assert.equal(gateCalls.filter((c) => c.info.phase === 'final').length, 3);
  assert.ok(gateCalls.some((c) => c.role === 'teamwork_test_writer'));
  assert.ok(gateCalls.some((c) => c.role === 'teamwork_reviewer'));
  assert.ok(gateCalls.some((c) => c.role === 'teamwork_challenger'));
  assert.ok(!calls.some((c) => c.role === 'teamwork_victory_auditor'), 'development runs skip the victory audit');
});

test('engine: driveTeamwork never activates before approval', async () => {
  const o = new Orchestrator({ stateDir: tmp() });
  const s = o.startTeamwork({ goal: 'g', sessionId: 'sess' });
  o.transition(s.id, { type: 'start' });
  o.transition(s.id, { type: 'draft_ready', promptDraft: '# spec' });
  const calls = [];
  const r = await o.driveTeamwork(s.id, { wakeLead: () => {}, notifyHuman: () => {}, activate: async () => { calls.push(1); return {}; } });
  assert.equal(r.kind, 'await_approval');
  assert.equal(calls.length, 0);
  assert.equal(o.get(s.id).activations, 0);
});

test('engine: missing plan report retries automatically, then escalates to a human (never stalls)', async () => {
  const o = new Orchestrator({ stateDir: tmp() });
  const s = await readyRun(o);
  const { calls, deps } = synthetic(o, { activate: async (_o, run, role, info) => {
    if (role === 'teamwork_orchestrator') return { activationId: 'orc-x', status: 'completed', summary: 'I think the plan is good.' };
    return { activationId: 'x', status: 'completed', summary: 'no report' };
  } });
  let r = await o.driveTeamwork(s.id, deps);
  assert.equal(r.kind, 'plan_invalid');
  assert.equal(o.get(s.id).state, 'orchestrating');
  r = await o.driveTeamwork(s.id, deps);
  assert.equal(r.kind, 'plan_invalid');
  r = await o.driveTeamwork(s.id, deps);
  assert.equal(o.get(s.id).state, 'awaiting_human');
  assert.equal(o.get(s.id).humanReason, 'plan_contract_failed');
  const planCalls = calls.filter((c) => c.role === 'teamwork_orchestrator');
  assert.equal(planCalls.length, 3);
  assert.ok(planCalls[1].info.planErrors?.length > 0, 'retry carries the previous errors');
});

test('engine: missing/invalid gate report retries the gates and never counts as pass', async () => {
  const o = new Orchestrator({ stateDir: tmp() });
  const s = await readyRun(o);
  let bad = true;
  const { calls, deps } = synthetic(o, { activate: async (o2, run, role) => {
    if (role === 'teamwork_orchestrator') return { activationId: 'orc-1', status: 'completed', report: PLAN };
    if (role === 'teamwork_worker') return { activationId: 'w-1', status: 'completed', summary: 'done' };
    if (bad && role === 'teamwork_test_writer') return { activationId: 'tw', status: 'completed', summary: 'looks fine to me' };
    return gatePass(o2, run, role);
  } });
  await o.driveTeamwork(s.id, deps); // plan
  let r = await o.driveTeamwork(s.id, deps); // worker + gates (test writer report missing)
  assert.equal(r.kind, 'milestone_done');
  assert.ok(r.gates.some((g) => g.verdict === 'invalid'));
  const m = o.get(s.id).milestones[0];
  assert.equal(m.state, 'in_review');
  assert.equal(m.contractFailures, 1);
  assert.equal(o.get(s.id).repairRounds, 0, 'contract failure does not consume repair budget');
  bad = false;
  r = await o.driveTeamwork(s.id, deps); // await_gates retries
  assert.equal(o.get(s.id).milestones[0].state, 'approved');
  assert.ok(calls.filter((c) => c.role === 'teamwork_test_writer').length === 2);
});

test('engine: test writer pass without a host-recorded command evidenceId is rejected', async () => {
  const o = new Orchestrator({ stateDir: tmp() });
  const s = await readyRun(o);
  const { deps } = synthetic(o, { activate: async (o2, run, role, info) => {
    if (role === 'teamwork_orchestrator') return { activationId: 'orc-1', status: 'completed', report: PLAN };
    if (role === 'teamwork_worker') return { activationId: 'w-1', status: 'completed', summary: 'done' };
    if (role === 'teamwork_test_writer') {
      return { activationId: 'tw', status: 'completed', report: { verdict: 'pass', findings: [], evidence: [{ summary: 'I ran the tests myself' }] } };
    }
    return gatePass(o2, run, role);
  } });
  await o.driveTeamwork(s.id, deps);
  await o.driveTeamwork(s.id, deps);
  const m = o.get(s.id).milestones[0];
  assert.equal(m.state, 'in_review');
  assert.equal(m.contractFailures, 1);
  assert.ok(m.invalidGates[0].failures.some((f) => f.errors.some((e) => e.includes('host-recorded successful command'))));
});

test('engine: tree-mutated gate result is treated as a contract failure', async () => {
  const o = new Orchestrator({ stateDir: tmp() });
  const s = await readyRun(o);
  const { deps } = synthetic(o, { activate: async (o2, run, role) => {
    if (role === 'teamwork_orchestrator') return { activationId: 'orc-1', status: 'completed', report: PLAN };
    if (role === 'teamwork_worker') return { activationId: 'w-1', status: 'completed', summary: 'done' };
    if (role === 'teamwork_challenger') return { activationId: 'ch', status: 'error', stopReason: 'tree_mutated', reason: 'tree_mutated', summary: 'tree changed' };
    return gatePass(o2, run, role);
  } });
  await o.driveTeamwork(s.id, deps);
  await o.driveTeamwork(s.id, deps);
  const m = o.get(s.id).milestones[0];
  assert.equal(m.state, 'in_review');
  assert.equal(m.contractFailures, 1);
  assert.ok(m.invalidGates[0].failures.some((f) => f.errors.some((e) => e.includes('tree_mutated'))));
});

test('engine: final gate failure triggers final repair and re-verification', async () => {
  const o = new Orchestrator({ stateDir: tmp() });
  const s = await readyRun(o);
  let finalBad = true;
  const { calls, deps } = synthetic(o, { activate: async (o2, run, role, info) => {
    if (role === 'teamwork_orchestrator') return { activationId: 'orc-1', status: 'completed', report: PLAN };
    if (role === 'teamwork_worker') return { activationId: 'w-1', status: 'completed', summary: 'done' };
    if (info.phase === 'final' && role === 'teamwork_challenger' && finalBad) {
      return { activationId: 'ch', status: 'completed', report: { verdict: 'revise', findings: [{ severity: 'critical', message: 'regression' }], evidence: [] } };
    }
    return gatePass(o2, run, role);
  } });
  await o.driveTeamwork(s.id, deps); // plan
  await o.driveTeamwork(s.id, deps); // milestone
  let r = await o.driveTeamwork(s.id, deps); // final gate (fails)
  assert.equal(r.kind, 'final_gate_done');
  assert.equal(r.passed, false);
  assert.equal(o.get(s.id).finalRepairPending, true);
  finalBad = false;
  r = await o.driveTeamwork(s.id, deps); // final repair
  assert.equal(r.kind, 'final_repair_done');
  assert.ok(calls.some((c) => c.phase === 'final_repair' && c.role === 'teamwork_worker'));
  r = await o.driveTeamwork(s.id, deps); // final gate again
  assert.equal(r.kind, 'final_gate_done');
  assert.equal(r.passed, true);
  r = await o.driveTeamwork(s.id, deps);
  assert.equal(r.kind, 'completed');
});

test('engine: multi-milestone plan runs spec phase, re-validates the plan, then completes', async () => {
  const o = new Orchestrator({ stateDir: tmp() });
  const s = await readyRun(o, { policy: { victoryAudit: 'off' } });
  const { calls, deps } = synthetic(o, { activate: async (o2, run, role, info, recorded) => {
    recorded.push({ role, phase: info.phase, info });
    if (role === 'teamwork_orchestrator') return { activationId: 'orc-1', status: 'completed', report: info.phase === 'replan' ? PLAN2 : { milestones: [PLAN2.milestones[0], PLAN2.milestones[1]] } };
    if (role === 'teamwork_spec_miner') return { activationId: 'sm', status: 'completed', summary: 'SPEC.md written' };
    if (role === 'teamwork_spec_reviewer') return { activationId: 'sr', status: 'completed', report: { verdict: 'pass', findings: [], evidence: [{ summary: 'spec checked' }] } };
    if (role === 'teamwork_worker') return { activationId: 'w', status: 'completed', summary: 'done' };
    return gatePass(o2, run, role);
  } });
  let r = await o.driveTeamwork(s.id, deps);
  assert.equal(r.kind, 'planned');
  assert.equal(o.get(s.id).specRequired, true);
  assert.equal(o.get(s.id).planRevalidated, false);
  r = await o.driveTeamwork(s.id, deps); // spec mining
  assert.equal(r.kind, 'spec_drafted');
  r = await o.driveTeamwork(s.id, deps); // spec review
  assert.equal(r.kind, 'spec_review_done');
  assert.equal(r.approved, true);
  r = await o.driveTeamwork(s.id, deps); // replan
  assert.equal(r.kind, 'plan_revalidated');
  assert.equal(o.get(s.id).planRevalidated, true);
  let guard = 0;
  while (o.get(s.id).state !== 'completed' && guard++ < 20) await o.driveTeamwork(s.id, deps);
  assert.equal(o.get(s.id).state, 'completed');
  assert.ok(calls.some((c) => c.role === 'teamwork_spec_miner'));
  assert.ok(calls.some((c) => c.role === 'teamwork_spec_reviewer'));
  assert.ok(calls.some((c) => c.role === 'teamwork_orchestrator' && c.phase === 'replan'));
  assert.ok(!calls.some((c) => c.role === 'teamwork_victory_auditor'));
});

test('engine: benchmark run runs the zero-trust victory audit before completing', async () => {
  const o = new Orchestrator({ stateDir: tmp() });
  const s = await readyRun(o, { mode: 'benchmark' });
  const { calls, deps } = synthetic(o);
  let guard = 0;
  let sawAudit = false;
  while (o.get(s.id).state !== 'completed' && guard++ < 20) {
    const r = await o.driveTeamwork(s.id, deps);
    if (r.kind === 'victory_audit_done') { sawAudit = true; assert.equal(r.passed, true); }
  }
  const st = o.get(s.id);
  assert.equal(st.state, 'completed');
  assert.equal(st.specRequired, true);
  assert.equal(st.victoryRequired, true);
  assert.equal(st.victoryPassed, true);
  assert.equal(sawAudit, true);
  assert.ok(calls.some((c) => c.role === 'teamwork_victory_auditor' && c.phase === 'victory_audit'));
  assert.equal(st.victoryRounds, 1);
});

test('engine: victory audit rejection schedules a final repair, then final gate and audit run again', async () => {
  const o = new Orchestrator({ stateDir: tmp() });
  const s = await readyRun(o, { policy: { specPhase: 'off', victoryAudit: 'on' } });
  let auditRejects = 1;
  const { deps } = synthetic(o, { activate: async (o2, run, role, info) => {
    if (role === 'teamwork_orchestrator') return { activationId: 'orc-1', status: 'completed', report: PLAN };
    if (role === 'teamwork_worker') return { activationId: 'w-1', status: 'completed', summary: 'done' };
    if (role === 'teamwork_victory_auditor' && auditRejects > 0) {
      auditRejects -= 1;
      return { activationId: 'va', status: 'completed', report: { verdict: 'reject', findings: [{ severity: 'critical', message: 'requirement R2 not covered' }], evidence: [] } };
    }
    return gatePass(o2, run, role);
  } });
  await o.driveTeamwork(s.id, deps); // plan
  await o.driveTeamwork(s.id, deps); // milestone
  let r = await o.driveTeamwork(s.id, deps); // final gate passes
  assert.equal(r.kind, 'final_gate_done');
  assert.equal(o.get(s.id).finalGatePassed, true);
  assert.equal(o.get(s.id).victoryRequired, true);
  assert.equal(o.get(s.id).victoryPassed, false);
  r = await o.driveTeamwork(s.id, deps); // audit rejects
  assert.equal(r.kind, 'victory_audit_done');
  assert.equal(r.passed, false);
  assert.equal(o.get(s.id).finalGatePassed, false);
  assert.equal(o.get(s.id).finalRepairPending, true);
  r = await o.driveTeamwork(s.id, deps); // final repair
  assert.equal(r.kind, 'final_repair_done');
  r = await o.driveTeamwork(s.id, deps); // final gate again
  assert.equal(r.kind, 'final_gate_done');
  assert.equal(r.passed, true);
  assert.equal(o.get(s.id).victoryPassed, false);
  r = await o.driveTeamwork(s.id, deps); // audit passes
  assert.equal(r.kind, 'victory_audit_done');
  assert.equal(r.passed, true);
  r = await o.driveTeamwork(s.id, deps);
  assert.equal(r.kind, 'completed');
  assert.equal(o.get(s.id).victoryRounds, 2);
});

test('engine: successor plan merge is journalled and replays to an identical state', async () => {
  const dir = tmp();
  const o = new Orchestrator({ stateDir: dir });
  const s = await readyRun(o);
  const { deps } = synthetic(o);
  await o.driveTeamwork(s.id, deps); // plan
  await o.driveTeamwork(s.id, deps); // milestone approved
  // Force a successor boundary via context pressure.
  o.transition(s.id, { type: 'context_pressure', pressure: true });
  const { deps: deps2 } = synthetic(o, { activate: async (o2, run, role, info) => {
    if (role === 'teamwork_orchestrator' && info.phase === 'handoff') return { activationId: 'old', status: 'completed', summary: 'handoff notes' };
    if (role === 'teamwork_orchestrator' && info.phase === 'plan-successor') {
      return { activationId: 'new', status: 'completed', report: { milestones: [{ id: 'm2', title: 'next', ownedFiles: ['b.js'], dependsOn: ['m1'] }] } };
    }
    return gatePass(o2, run, role);
  } });
  const r = await o.driveTeamwork(s.id, deps2); // successor: handoff + successor_started
  assert.equal(r.kind, 'successor');
  const r2 = await o.driveTeamwork(s.id, deps2); // plan_successor
  assert.equal(r2.kind, 'planned_successor');
  const mem = o.get(s.id);
  assert.equal(mem.milestones.length, 2);
  assert.equal(mem.milestones[0].state, 'approved');
  assert.equal(mem.milestones[1].state, 'planned');
  assert.equal(mem.successorPending, false);
  const o2 = new Orchestrator({ stateDir: dir });
  o2.recoverAll();
  const strip = (st) => {
    const { createdAt, updatedAt, approvedAt, completedAt, ...rest } = st;
    return rest;
  };
  assert.deepEqual(strip(o2.get(s.id)), strip(mem));
});

test('engine: unexpected orchestrating state escalates via stalled', async () => {
  const o = new Orchestrator({ stateDir: tmp() });
  const s = await readyRun(o);
  const { deps } = synthetic(o);
  await o.driveTeamwork(s.id, deps); // plan
  // Corrupt the milestone state in a way no transition produces, to exercise the catch-all.
  o.get(s.id).milestones[0].state = 'mystery';
  const r = await o.driveTeamwork(s.id, deps);
  assert.equal(r.kind, 'human_gate');
  assert.equal(o.get(s.id).state, 'awaiting_human');
  assert.equal(o.get(s.id).humanReason, 'orchestrator_stalled');
});

test('rolesForGate: focused 3 gates, general 3 gates, benchmark 4', () => {
  assert.deepEqual(rolesForGate('focused', 'development'), ['teamwork_test_writer', 'teamwork_reviewer', 'teamwork_challenger']);
  assert.deepEqual(rolesForGate('general', 'development'), ['teamwork_test_writer', 'teamwork_reviewer', 'teamwork_challenger']);
  assert.deepEqual(rolesForGate('general', 'benchmark'), ['teamwork_test_writer', 'teamwork_reviewer', 'teamwork_reviewer', 'teamwork_challenger']);
});

test('parseStrictReport: only exactly one bt-report fence with valid object JSON is accepted', () => {
  assert.deepEqual(parseStrictReport('x\n```bt-report\n{"verdict":"pass"}\n```'), { ok: true, value: { verdict: 'pass' } });
  assert.equal(parseStrictReport('```json\n{"verdict":"pass"}\n```').ok, false, 'plain json fence is not a contract');
  assert.equal(parseStrictReport('prefix {"verdict":"pass"} suffix').ok, false, 'no brace scanning');
  assert.equal(parseStrictReport('```bt-report\n[1,2]\n```').ok, false, 'array rejected');
  assert.equal(parseStrictReport('```bt-report\n{"verdict":"pass"}\n```\n```bt-report\n{"verdict":"revise"}\n```').ok, false, 'multiple fences rejected');
  assert.equal(parseStrictReport('plain text').ok, false);
  assert.equal(parseStrictReport('```bt-report\n{not json}\n```').ok, false);
});

test('reportFromAttempt: structured report and parsed channels win; summary only via strict fence', () => {
  assert.deepEqual(reportFromAttempt({ report: { verdict: 'pass' } }).payload, { verdict: 'pass' });
  assert.deepEqual(reportFromAttempt({ parsed: { verdict: 'pass' } }).payload, { verdict: 'pass' });
  assert.equal(reportFromAttempt({ summary: '{"verdict":"pass"}' }).ok, false);
  assert.equal(reportFromAttempt({ summary: '```bt-report\n{"verdict":"pass"}\n```' }).ok, true);
});
