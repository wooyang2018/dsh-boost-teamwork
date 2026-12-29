import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Orchestrator, rolesForGate, parseJsonFromSummary } from '../src/host/engine.js';
import { createTeamworkRun, reduceTeamwork, teamworkNextAction, DEFAULT_TEAMWORK_POLICY } from '../src/kernel/teamwork.mjs';

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'bt-drive-')); }

test('teamwork kernel: defaults succession 32, artifactMode full; retired policies absent', () => {
  assert.equal(DEFAULT_TEAMWORK_POLICY.successionAfterSpawns, 32);
  assert.equal(DEFAULT_TEAMWORK_POLICY.artifactMode, 'full');
  assert.equal(DEFAULT_TEAMWORK_POLICY.reviewGate, undefined);
  assert.equal(DEFAULT_TEAMWORK_POLICY.maxFinalAudits, undefined);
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
  assert.equal(teamworkNextAction(s).kind, 'finalize');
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

test('engine: driveTeamwork with synthetic adapter runs plan -> worker -> gates -> finalize', async () => {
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
      return { activationId: role + '-1', status: 'completed', parsed: { verdict: 'pass', evidence: [{ cmd: 'check', exitCode: 0 }] } };
    },
  };
  let r = await o.driveTeamwork(s.id, deps);
  assert.equal(r.kind, 'planned');
  r = await o.driveTeamwork(s.id, deps);
  assert.equal(r.kind, 'milestone_done');
  r = await o.driveTeamwork(s.id, deps);
  assert.equal(r.kind, 'completed');
  assert.equal(o.get(s.id).state, 'completed');
  assert.ok(calls.some((c) => c.role === 'teamwork_test_writer'));
  assert.ok(calls.some((c) => c.role === 'teamwork_reviewer'));
  assert.ok(calls.some((c) => c.role === 'teamwork_challenger'));
  assert.ok(!calls.some((c) => c.role === 'teamwork_victory_auditor'));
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
  assert.deepEqual(rolesForGate('focused', 'development'), ['teamwork_test_writer', 'teamwork_reviewer', 'teamwork_challenger']);
  assert.deepEqual(rolesForGate('general', 'development'), ['teamwork_test_writer', 'teamwork_reviewer', 'teamwork_challenger']);
  assert.deepEqual(rolesForGate('general', 'benchmark'), ['teamwork_test_writer', 'teamwork_reviewer', 'teamwork_reviewer', 'teamwork_challenger']);
});

test('parseJsonFromSummary: fenced and inline JSON', () => {
  assert.deepEqual(parseJsonFromSummary('x\n```json\n{"verdict":"pass"}\n```'), { verdict: 'pass' });
  assert.deepEqual(parseJsonFromSummary('prefix {"milestones":[{"id":"m1"}]} suffix'), { milestones: [{ id: 'm1' }] });
  assert.equal(parseJsonFromSummary('plain text'), undefined);
});
