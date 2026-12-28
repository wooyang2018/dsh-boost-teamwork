import test from 'node:test';
import assert from 'node:assert/strict';
import { createBoostRun, reduceBoost, boostNextAction, boostIsTerminal } from '../src/kernel/boost.mjs';
import { createJournal, parseJournal } from '../src/kernel/journal.js';
import { validateGateReport, recordToolResult } from '../src/kernel/evidence.js';

test('boost: solo route completes without subagents', () => {
  const s = createBoostRun({ id: 'b1', task: 'what is 2+2', sessionId: 's1' });
  assert.equal(s.state, 'requested');
  reduceBoost(s, { type: 'route', route: 'solo' });
  assert.equal(s.state, 'routed_solo');
  assert.equal(boostNextAction(s).kind, 'lead_solo');
});

test('boost: coder runs round0 then one improvement round then lead pass', () => {
  const s = createBoostRun({ id: 'b2', task: 'fix race', sessionId: 's1' });
  reduceBoost(s, { type: 'route', route: 'coder' });
  assert.deepEqual(boostNextAction(s), { kind: 'activate', role: 'boost_worker_l0', round: 0 });
  reduceBoost(s, { type: 'round0_done', role: 'boost_worker_l0', activationId: 'a1', status: 'completed', summary: 'patched' });
  assert.equal(s.state, 'improving');
  assert.equal(s.activations, 1);
  assert.equal(boostNextAction(s).role, 'boost_improvement_worker');
  reduceBoost(s, { type: 'improve_done', role: 'boost_improvement_worker', activationId: 'a2', status: 'completed', summary: 'hardened' });
  assert.equal(s.state, 'verifying');
  reduceBoost(s, { type: 'lead_verify', verdict: 'pass', evidence: [{ summary: 'tests green' }] });
  assert.equal(s.state, 'completed');
  assert.equal(s.improvements, 1);
  assert.ok(boostIsTerminal(s));
});

test('boost: revise within budget loops, second revise escalates to human', () => {
  const s = createBoostRun({ id: 'b3', task: 't', sessionId: 's', policy: { maxImprovementRounds: 2, maxImprovementsCap: 2 } });
  reduceBoost(s, { type: 'route', route: 'coder' });
  reduceBoost(s, { type: 'round0_done', role: 'boost_worker_l0', activationId: 'a0', status: 'completed' });
  // first improvement + revise with budget left -> another improvement round
  reduceBoost(s, { type: 'improve_done', role: 'boost_improvement_worker', activationId: 'a1', status: 'completed' });
  reduceBoost(s, { type: 'lead_verify', verdict: 'revise', evidence: [{ summary: 'edge case x' }] });
  assert.equal(s.state, 'improving');
  assert.equal(s.improvements, 1);
  // second improvement + revise -> cap reached -> human gate
  reduceBoost(s, { type: 'improve_done', role: 'boost_improvement_worker', activationId: 'a2', status: 'completed' });
  reduceBoost(s, { type: 'lead_verify', verdict: 'revise', evidence: [{ summary: 'still broken' }] });
  assert.equal(s.state, 'awaiting_human');
  assert.equal(s.humanReason, 'improvement_budget_exhausted');
  assert.equal(boostNextAction(s).kind, 'human_gate');
});

test('boost: default budget is 1 improvement, revise -> awaiting_human', () => {
  const s = createBoostRun({ id: 'b4', task: 't', sessionId: 's' });
  reduceBoost(s, { type: 'route', route: 'coder' });
  reduceBoost(s, { type: 'round0_done', role: 'boost_worker_l0', status: 'completed' });
  reduceBoost(s, { type: 'improve_done', role: 'boost_improvement_worker', status: 'completed' });
  reduceBoost(s, { type: 'lead_verify', verdict: 'revise' });
  assert.equal(s.state, 'awaiting_human');
  assert.equal(s.humanReason, 'improvement_budget_exhausted');
});

test('boost: human can accept/abort/continue from awaiting_human', () => {
  const s = createBoostRun({ id: 'b5', task: 't', sessionId: 's' });
  reduceBoost(s, { type: 'route', route: 'investigator' });
  reduceBoost(s, { type: 'round0_done', role: 'boost_investigator_worker', status: 'error' });
  assert.equal(s.state, 'awaiting_human');
  assert.equal(s.humanReason, 'round0_failed');
  reduceBoost(s, { type: 'human_resume', decision: 'continue' });
  assert.equal(s.state, 'routed_investigator');
  reduceBoost(s, { type: 'round0_done', role: 'boost_investigator_worker', status: 'completed' });
  assert.equal(s.state, 'improving');
});

test('boost: cancel from any state aborts', () => {
  const s = createBoostRun({ id: 'b6', task: 't', sessionId: 's' });
  reduceBoost(s, { type: 'route', route: 'coder' });
  reduceBoost(s, { type: 'cancel' });
  assert.equal(s.state, 'aborted');
  reduceBoost(s, { type: 'route', route: 'solo' });
  assert.equal(s.state, 'aborted');
});

test('journal: hash chain verifies and detects tamper', () => {
  const j = createJournal();
  j.append({ type: 'route', route: 'coder' });
  j.append({ type: 'round0_done', role: 'boost_worker_l0', status: 'completed' });
  const text = j.toJSONL();
  assert.equal(parseJournal(text).length, 2);
  const tampered = text.replace('"completed"', '"error"');
  assert.equal(parseJournal(tampered), null);
});

test('evidence: pass without evidence rejected; revise needs blocking finding', () => {
  const r1 = validateGateReport({ verdict: 'pass' }, { kind: 'reviewer' });
  assert.equal(r1.ok, false);
  const r2 = validateGateReport({ verdict: 'revise' }, { kind: 'reviewer' });
  assert.equal(r2.ok, false);
  const r3 = validateGateReport({ verdict: 'revise', findings: [{ severity: 'critical', message: 'bug' }] }, { kind: 'reviewer' });
  assert.equal(r3.ok, true);
  const r4 = validateGateReport({ verdict: 'revise', findings: [{ severity: 'low', message: 'nit' }] }, { kind: 'reviewer' });
  assert.equal(r4.ok, false);
});

test('evidence: auditor pass must cite a matching recorded tool result', () => {
  const toolIndex = new Map();
  const rec = recordToolResult(toolIndex, 7, 'pytest -q', 0, '3 passed');
  // self-reported cmd with wrong hash rejected
  const bad = validateGateReport({ verdict: 'pass', evidence: [{ seq: 7, cmd: 'pytest -q', exitCode: 0, stdoutSha256: 'deadbeef' }] }, { kind: 'auditor', toolIndex });
  assert.equal(bad.ok, false);
  const good = validateGateReport({ verdict: 'pass', evidence: [{ seq: 7, cmd: 'pytest -q', exitCode: 0, stdoutSha256: rec.stdoutSha256 }] }, { kind: 'auditor', toolIndex });
  assert.equal(good.ok, true);
  const unknown = validateGateReport({ verdict: 'pass', evidence: [{ seq: 9, cmd: 'pytest -q', exitCode: 0, stdoutSha256: rec.stdoutSha256 }] }, { kind: 'auditor', toolIndex });
  assert.equal(unknown.ok, false);
});
