import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Orchestrator } from '../src/host/engine.js';
import { validateGateReport } from '../src/kernel/evidence.js';

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'bt-test-')); }

test('engine: boost run persists, journals, and recovers from journal after restart', () => {
  const dir = tmpDir();
  const o = new Orchestrator({ stateDir: dir });
  const s = o.startBoost({ task: 'fix race', sessionId: 'sess-1' });
  o.transition(s.id, { type: 'route', route: 'coder' });
  o.transition(s.id, { type: 'round0_done', role: 'boost_worker_l0', activationId: 'a1', status: 'completed' });
  assert.equal(o.get(s.id).state, 'improving');
  assert.equal(o.get(s.id).activations, 1);
  // restart: new orchestrator recovers from journal
  const o2 = new Orchestrator({ stateDir: dir });
  const recovered = o2.recoverAll();
  assert.deepEqual(recovered, [{ id: s.id, state: 'improving' }]);
  assert.equal(o2.get(s.id).route, 'coder');
  assert.equal(o2.get(s.id).round, 0);
  // journal is tamper-evident
  assert.equal(o2.journals.get(s.id).verify(), true);
});

test('engine: recovered run can continue to completion', () => {
  const dir = tmpDir();
  const o = new Orchestrator({ stateDir: dir });
  const s = o.startBoost({ task: 't', sessionId: 'sess-2' });
  o.transition(s.id, { type: 'route', route: 'investigator' });
  o.transition(s.id, { type: 'round0_done', role: 'boost_investigator_worker', status: 'completed' });
  const o2 = new Orchestrator({ stateDir: dir });
  o2.recoverAll();
  o2.transition(s.id, { type: 'improve_done', role: 'boost_falsifier_worker', status: 'completed' });
  o2.transition(s.id, { type: 'lead_verify', verdict: 'pass', evidence: [{ summary: 'ok' }] });
  assert.equal(o2.get(s.id).state, 'completed');
  assert.equal(o2.get(s.id).attempts.length, 2);
});

test('engine: recordToolResultForRun is replayed into toolIndex and gate validation uses it', () => {
  const dir = tmpDir();
  const o = new Orchestrator({ stateDir: dir });
  const s = o.startBoost({ task: 't', sessionId: 'sess-3' });
  o.recordToolResultForRun(s.id, 42, 'pytest -q', 0, '3 passed');
  const o2 = new Orchestrator({ stateDir: dir });
  o2.recoverAll();
  const rec = o2.toolIndex.get(42);
  assert.equal(rec.cmd, 'pytest -q');
  const ok = validateGateReport({ verdict: 'pass', evidence: [{ seq: 42, cmd: 'pytest -q', exitCode: 0, stdoutSha256: rec.stdoutSha256 }] }, { kind: 'auditor', toolIndex: o2.toolIndex });
  assert.equal(ok.ok, true);
  const bad = validateGateReport({ verdict: 'pass', evidence: [{ seq: 42, cmd: 'pytest -q', exitCode: 1, stdoutSha256: rec.stdoutSha256 }] }, { kind: 'auditor', toolIndex: o2.toolIndex });
  assert.equal(bad.ok, false);
});

test('engine: teamwork run no workers before approval, successor generation increments and resets spawnCount', () => {
  const dir = tmpDir();
  const o = new Orchestrator({ stateDir: dir });
  const s = o.startTeamwork({ goal: 'migrate', sessionId: 'sess-4', policy: { successionAfterSpawns: 2 } });
  o.transition(s.id, { type: 'start' });
  assert.equal(o.get(s.id).state, 'interviewing');
  assert.equal(o.get(s.id).activations, 0);
  o.transition(s.id, { type: 'draft_ready', promptDraft: '# spec' });
  assert.equal(o.status(s.id).next, 'approval_gate');
  assert.equal(o.get(s.id).activations, 0);
  o.transition(s.id, { type: 'approve' });
  o.transition(s.id, { type: 'orchestrator_started', childId: 'orc-1' });
  o.transition(s.id, { type: 'plan', milestones: [{ id: 'm1', title: 'a', ownedFiles: ['a.js'] }] });
  o.transition(s.id, { type: 'milestone_started', id: 'm1' });
  o.transition(s.id, { type: 'milestone_review', id: 'm1' });
  o.transition(s.id, { type: 'gate_result', id: 'm1', gates: [{ role: 'reviewer', verdict: 'pass' }, { role: 'challenger', verdict: 'pass' }, { role: 'auditor', verdict: 'pass' }] });
  const st = o.get(s.id);
  assert.equal(st.milestones[0].state, 'approved');
  assert.ok(st.spawnCount >= 2);
  // successor handoff resets per-generation spawn count
  assert.equal(st.generation, 1);
  o.transition(s.id, { type: 'successor_started', childId: 'orc-2' });
  assert.equal(o.get(s.id).generation, 2);
  assert.equal(o.get(s.id).spawnCount, 0);
  // recover verifies generation and milestone states
  const o2 = new Orchestrator({ stateDir: dir });
  o2.recoverAll();
  assert.equal(o2.get(s.id).generation, 2);
  assert.equal(o2.get(s.id).milestones[0].state, 'approved');
});

test('engine: invalid plan is recorded as planErrors and not applied', () => {
  const dir = tmpDir();
  const o = new Orchestrator({ stateDir: dir });
  const s = o.startTeamwork({ goal: 'g', sessionId: 's' });
  o.transition(s.id, { type: 'start', skipInterview: true });
  o.transition(s.id, { type: 'orchestrator_started', childId: 'o1' });
  o.transition(s.id, { type: 'plan', milestones: [{ id: 'm1', title: 'a', ownedFiles: ['x.js', 'shared.js'] }, { id: 'm2', title: 'b', ownedFiles: ['shared.js'] }] });
  assert.ok(o.get(s.id).planErrors?.length > 0);
  assert.equal(o.get(s.id).milestones.length, 0);
});
