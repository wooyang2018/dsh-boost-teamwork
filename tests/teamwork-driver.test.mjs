import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Orchestrator, rolesForGate, parseJsonFromSummary } from '../src/host/engine.js';
import { createTeamworkRun, reduceTeamwork, teamworkNextAction, DEFAULT_TEAMWORK_POLICY } from '../src/kernel/teamwork.mjs';

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'bt-drive-')); }

test('teamwork kernel: defaults succession 32, reviewGate auto, artifactMode full', () => {
  assert.equal(DEFAULT_TEAMWORK_POLICY.successionAfterSpawns, 32);
  assert.equal(DEFAULT_TEAMWORK_POLICY.reviewGate, 'auto');
  assert.equal(DEFAULT_TEAMWORK_POLICY.artifactMode, 'full');
});

test('teamwork kernel: amend requires reason and records previous draft', () => {
  const s = createTeamworkRun({ id: 'a1', goal: 'g', sessionId: 's' });
  reduceTeamwork(s, { type: 'start', skipInterview: true });
  reduceTeamwork(s, { type: 'orchestrator_started', childId: 'o1' });
  reduceTeamwork(s, { type: 'amend', reason: '', promptDraft: 'x' });
  assert.equal(s.amendError, 'reason is required');
  reduceTeamwork(s, { type: 'amend', reason: 'user changed scope', promptDraft: '# new spec', promptDraftHash: 'h2', affectedMilestones: ['m2'] });
  assert.equal(s.amendError, undefined);
  assert.equal(s.promptDraft, '# new spec');
  assert.equal(s.promptDraftHash, 'h2');
  assert.equal(s.amendments.length, 1);
  assert.equal(s.amendments[0].reason, 'user changed scope');
  assert.deepEqual(s.amendments[0].affectedMilestones, ['m2']);
});

test('teamwork kernel: reviewGate human pauses at milestone boundary and continue approves', () => {
  const s = createTeamworkRun({ id: 'g1', goal: 'g', sessionId: 's', policy: { reviewGate: 'human' } });
  reduceTeamwork(s, { type: 'start', skipInterview: true });
  reduceTeamwork(s, { type: 'orchestrator_started', childId: 'o1' });
  reduceTeamwork(s, { type: 'plan', milestones: [{ id: 'm1', title: 'a', ownedFiles: ['a.js'] }] });
  reduceTeamwork(s, { type: 'milestone_started', id: 'm1' });
  reduceTeamwork(s, { type: 'milestone_review', id: 'm1' });
  reduceTeamwork(s, { type: 'gate_result', id: 'm1', gates: [{ role: 'reviewer', verdict: 'pass' }, { role: 'challenger', verdict: 'pass' }, { role: 'auditor', verdict: 'pass' }] });
  assert.equal(s.milestones[0].state, 'approved');
  assert.equal(s.milestones[0].humanApproved, undefined);
  reduceTeamwork(s, { type: 'milestone_human_gate', id: 'm1' });
  assert.equal(s.state, 'awaiting_human');
  assert.equal(s.humanReason, 'milestone_gate');
  reduceTeamwork(s, { type: 'human_decision', decision: 'continue' });
  assert.equal(s.state, 'orchestrating');
  assert.equal(s.milestones[0].humanApproved, true);
});

test('teamwork kernel: context pressure triggers successor; pending children block spawn-threshold succession', () => {
  const s = createTeamworkRun({ id: 'c1', goal: 'g', sessionId: 's', policy: { successionAfterSpawns: 3 } });
  reduceTeamwork(s, { type: 'start', skipInterview: true });
  reduceTeamwork(s, { type: 'orchestrator_started', childId: 'o1' });
  reduceTeamwork(s, { type: 'plan', milestones: [{ id: 'm1', title: 'a', ownedFiles: ['a.js'] }] });
  reduceTeamwork(s, { type: 'milestone_started', id: 'm1' });
  reduceTeamwork(s, { type: 'milestone_review', id: 'm1' });
  reduceTeamwork(s, { type: 'gate_result', id: 'm1', gates: [{ role: 'reviewer', verdict: 'pass' }] });
  assert.equal(s.spawnCount, 3);
  reduceTeamwork(s, { type: 'child_started' });
  assert.equal(teamworkNextAction(s).kind, 'activate');
  assert.equal(teamworkNextAction(s).role, 'teamwork_victory_auditor');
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

test('engine: protected snapshot at approve; tampering test files refutes and sends to human', () => {
  const dir = tmp();
  const project = tmp();
  fs.mkdirSync(path.join(project, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(project, 'tests', 'a.test.js'), 'test("a", () => {});');
  const o = new Orchestrator({ stateDir: dir });
  const s = o.startTeamwork({ goal: 'g', sessionId: 'sess' });
  o.transition(s.id, { type: 'start', skipInterview: true });
  o.transition(s.id, { type: 'approve', promptDraft: '# spec', projectRoot: project });
  assert.ok(o.get(s.id).protectedFiles['tests/a.test.js']);
  o.transition(s.id, { type: 'orchestrator_started', childId: 'o1' });
  o.transition(s.id, { type: 'plan', milestones: [{ id: 'm1', title: 'a', ownedFiles: ['a.js'] }] });
  o.transition(s.id, { type: 'milestone_started', id: 'm1' });
  o.transition(s.id, { type: 'milestone_review', id: 'm1' });
  // tamper
  fs.writeFileSync(path.join(project, 'tests', 'a.test.js'), 'test("a", () => { expect(1).toBe(1); });');
  o.transition(s.id, { type: 'gate_result', id: 'm1', gates: [{ role: 'reviewer', verdict: 'pass' }] });
  const st = o.get(s.id);
  assert.equal(st.lastVerdict, 'refuted');
  assert.equal(st.protectedOk, false);
  assert.equal(st.state, 'awaiting_human');
  assert.equal(st.humanReason, 'protected_tests_changed');
  // recover retains the protected snapshot
  const o2 = new Orchestrator({ stateDir: dir });
  o2.recoverAll();
  assert.equal(o2.get(s.id).protectedOk, false);
  assert.equal(o2.get(s.id).protectedFiles['tests/a.test.js'].length, 64);
});

test('engine: gate verdict tri-state with protected check ok', () => {
  const dir = tmp(); const project = tmp();
  fs.mkdirSync(path.join(project, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(project, 'tests', 'a.test.js'), 'test("a", () => {});');
  const o = new Orchestrator({ stateDir: dir });
  const s = o.startTeamwork({ goal: 'g', sessionId: 'sess' });
  o.transition(s.id, { type: 'start', skipInterview: true });
  o.transition(s.id, { type: 'approve', promptDraft: '# spec', projectRoot: project });
  o.transition(s.id, { type: 'orchestrator_started', childId: 'o1' });
  o.transition(s.id, { type: 'plan', milestones: [{ id: 'm1', title: 'a', ownedFiles: ['a.js'] }] });
  o.transition(s.id, { type: 'milestone_started', id: 'm1' });
  o.transition(s.id, { type: 'milestone_review', id: 'm1' });
  o.transition(s.id, { type: 'gate_result', id: 'm1', gates: [{ role: 'reviewer', verdict: 'pass', evidence: [{ cmd: 't', exitCode: 0 }] }] });
  assert.equal(o.get(s.id).lastVerdict, 'verified');
  // empty evidence -> unverified
  o.transition(s.id, { type: 'gate_result', id: 'm1', gates: [{ role: 'reviewer', verdict: 'pass', evidence: [] }] });
  assert.equal(o.get(s.id).lastVerdict, 'unverified');
});

test('engine: driveTeamwork with synthetic adapter runs plan -> worker -> gates -> victory audit', async () => {
  const dir = tmp();
  const o = new Orchestrator({ stateDir: dir });
  const s = o.startTeamwork({ goal: 'build thing', sessionId: 'sess' });
  o.transition(s.id, { type: 'start', skipInterview: true });
  o.transition(s.id, { type: 'approve', promptDraft: '# spec' });
  const calls = [];
  const deps = {
    wakeLead: () => {}, notifyHuman: () => {},
    activate: async (run, role, ctxInfo) => {
      calls.push({ role, phase: ctxInfo.phase });
      if (role === 'teamwork_orchestrator') return { activationId: 'orc-1', status: 'completed', parsed: { milestones: [{ id: 'm1', title: 'a', ownedFiles: ['a.js'] }] } };
      if (role === 'teamwork_worker') return { activationId: 'w-1', status: 'completed', summary: 'done' };
      if (role === 'teamwork_victory_auditor') return { activationId: 'v-1', status: 'completed', parsed: { verdict: 'pass', evidence: [{ cmd: 'npm test', exitCode: 0 }] } };
      return { activationId: role + '-1', status: 'completed', parsed: { verdict: 'pass', evidence: [{ cmd: 'check', exitCode: 0 }] } };
    },
  };
  let r = await o.driveTeamwork(s.id, deps);
  assert.equal(r.kind, 'planned');
  r = await o.driveTeamwork(s.id, deps);
  assert.equal(r.kind, 'milestone_done');
  r = await o.driveTeamwork(s.id, deps);
  assert.equal(r.kind, 'final_audit');
  assert.equal(o.get(s.id).state, 'completed');
  assert.ok(calls.some((c) => c.role === 'teamwork_reviewer'));
  assert.ok(calls.some((c) => c.role === 'teamwork_challenger'));
  assert.ok(calls.some((c) => c.role === 'teamwork_auditor'));
  assert.ok(calls.some((c) => c.role === 'teamwork_victory_auditor'));
});

test('engine: driveTeamwork never activates before approval', async () => {
  const dir = tmp();
  const o = new Orchestrator({ stateDir: dir });
  const s = o.startTeamwork({ goal: 'g', sessionId: 'sess' });
  o.transition(s.id, { type: 'start' });
  o.transition(s.id, { type: 'draft_ready', promptDraft: '# spec' });
  const calls = [];
  const r = await o.driveTeamwork(s.id, { wakeLead: () => {}, notifyHuman: () => {}, activate: async () => { calls.push(1); return {}; } });
  assert.equal(r.kind, 'await_approval');
  assert.equal(calls.length, 0);
  assert.equal(o.get(s.id).activations, 0);
});

test('rolesForGate: focused 3 gates, general 3 gates, benchmark 4', () => {
  assert.equal(rolesForGate('focused', 'development').length, 3);
  assert.equal(rolesForGate('general', 'development').length, 3);
  assert.equal(rolesForGate('general', 'benchmark').length, 4);
});

test('parseJsonFromSummary: fenced and inline JSON', () => {
  assert.deepEqual(parseJsonFromSummary('x\n```json\n{"verdict":"pass"}\n```'), { verdict: 'pass' });
  assert.deepEqual(parseJsonFromSummary('prefix {"milestones":[{"id":"m1"}]} suffix'), { milestones: [{ id: 'm1' }] });
  assert.equal(parseJsonFromSummary('plain text'), undefined);
});
