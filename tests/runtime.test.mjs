import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { Orchestrator } from '../src/host/engine.js';
import { RunRuntime } from '../src/host/runtime.js';

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'bt-rt-')); }

function makeGitRepo() {
  const src = tmp();
  fs.writeFileSync(path.join(src, 'a.txt'), 'original', 'utf8');
  fs.mkdirSync(path.join(src, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(src, 'tests', 'a.test.js'), 'assert(true)', 'utf8');
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: src });
  execFileSync('git', ['add', '-A'], { cwd: src });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init'], { cwd: src });
  return src;
}

function makeEnv(adapterOverrides = {}) {
  const stateDir = tmp();
  const repo = makeGitRepo();
  const pool = tmp();
  const engine = new Orchestrator({ stateDir });
  const sessionId = 'session-1';
  const agents = new Map();
  const agent = { id: sessionId, session: { header: { cwd: repo } } };
  agents.set(sessionId, agent);
  const ctx = {
    on() { return () => {}; },
    get(name) {
      if (name === 'agents') return { get: (id) => agents.get(id) };
      if (name === 'workingDirectory') return { get: () => repo };
      return undefined;
    },
  };
  const calls = [];
  const wakes = [];
  let failWorker = false;
  const adapter = {
    promptFor(role) { return `PROMPT:${role}`; },
    wakeLead(target, text) { wakes.push({ id: target.id, text }); return true; },
    async activate({ role }) {
      calls.push(role);
      if (role === 'teamwork_orchestrator') {
        return { activationId: 'orc', status: 'completed', summary: JSON.stringify({ milestones: [{ id: 'm1', title: 'core', ownedFiles: ['core.js'], dependsOn: [] }] }) };
      }
      if (role === 'teamwork_worker') {
        if (failWorker) return { activationId: undefined, status: 'error', summary: 'worker failed' };
        return { activationId: 'w', status: 'completed', summary: 'done' };
      }
      if (role === 'teamwork_victory_auditor') {
        return { activationId: 'v', status: 'completed', summary: JSON.stringify({ verdict: 'pass', evidence: [{ cmd: 'node --test', exitCode: 0 }] }) };
      }
      if (role === 'teamwork_reviewer' || role === 'teamwork_challenger' || role === 'teamwork_auditor') {
        return { activationId: role, status: 'completed', summary: JSON.stringify({ verdict: 'pass', evidence: [{ cmd: 'node --test', exitCode: 0 }] }) };
      }
      return { activationId: role, status: 'completed', summary: 'done' };
    },
    ...adapterOverrides,
  };
  const runtime = new RunRuntime({ ctx, config: { worktreeRoot: pool }, engine, adapter, logger: { info() {}, warn() {} } });
  return { engine, runtime, adapter, agent, agents, sessionId, repo, pool, wakes, calls, setFailWorker: (v) => { failWorker = v; } };
}

test('runtime: Teamwork draft -> user approve (hash checked) -> autonomous plan/worker/gates/final audit', async () => {
  const env = makeEnv();
  const { engine, runtime, agent, sessionId, wakes, calls } = env;
  const run = engine.startTeamwork({ goal: 'build thing', sessionId });
  engine.transition(run.id, { type: 'start' });
  const draft = runtime.recordTeamworkDraft(run.id, '# Teamwork spec', agent);
  assert.equal(draft.ok, true);
  assert.match(draft.hash, /^[a-f0-9]{64}$/);
  assert.equal(engine.get(run.id).state, 'awaiting_approval');
  assert.equal(calls.length, 0, 'no activation before user approval');
  const view = runtime.view(run.id);
  assert.equal(view.attention.reason, 'teamwork-draft-approval');

  // wrong promptDraftHash from a card is refused
  let wrong = runtime.applyUserDecision(run.id, 'approve', { via: 'card', promptDraftHash: 'bad' });
  assert.equal(wrong.ok, false);
  assert.equal(wrong.code, 'hash-mismatch');
  assert.equal(calls.length, 0);
  // an unavailable verb is refused
  const badVerb = runtime.applyUserDecision(run.id, 'accept', { via: 'card' });
  assert.equal(badVerb.ok, false);
  assert.equal(badVerb.code, 'invalid-state');

  const ok = runtime.applyUserDecision(run.id, 'approve', { via: 'card', promptDraftHash: draft.hash });
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(engine.get(run.id).state, 'approved');
  await runtime.kick(run.id);
  const st = engine.get(run.id);
  assert.equal(st.state, 'completed');
  assert.ok(st.worktree?.path && fs.existsSync(st.worktree.path), 'worktree created');
  assert.deepEqual(calls.slice(0, 2), ['teamwork_orchestrator', 'teamwork_worker']);
  assert.ok(calls.includes('teamwork_reviewer'));
  assert.ok(calls.includes('teamwork_victory_auditor'));
  assert.equal(st.milestones[0].state, 'approved');
  assert.equal(runtime.view(run.id).attention, null);
  assert.ok(wakes.some((w) => /milestone plan is ready/i.test(w.text)), 'plan summary wake');
  assert.ok(wakes.some((w) => /Milestone m1 passed its gates/i.test(w.text)), 'milestone summary wake');
  assert.ok(wakes.some((w) => /final audit confirmed completion/i.test(w.text)), 'completion summary wake');
});

test('runtime: reviewGate=human stops at milestone gate, presents an action card, continue resumes to completion', async () => {
  const env = makeEnv();
  const { engine, runtime, agent, sessionId, wakes, calls } = env;
  const run = engine.startTeamwork({ goal: 'g', sessionId, policy: { reviewGate: 'human' } });
  engine.transition(run.id, { type: 'start', skipInterview: true });
  await runtime.kick(run.id);
  let st = engine.get(run.id);
  assert.equal(st.state, 'awaiting_human');
  assert.equal(st.humanReason, 'milestone_gate');
  const att = runtime.view(run.id).attention;
  assert.equal(att.reason, 'teamwork-milestone-gate');
  assert.deepEqual(att.actions.map((a) => a.verb), ['continue', 'abort']);
  assert.ok(wakes.some((w) => /action-card-block/.test(w.text) || /action-card/.test(w.text)), 'card presentation wake');
  assert.ok(!calls.includes('teamwork_victory_auditor'));
  const res = runtime.applyUserDecision(run.id, 'continue');
  assert.equal(res.ok, true);
  await runtime.kick(run.id);
  st = engine.get(run.id);
  assert.equal(st.state, 'completed');
  assert.ok(calls.includes('teamwork_victory_auditor'));
});

test('runtime: worker failure stops at attention; retryMilestone re-queues and continues', async () => {
  const env = makeEnv();
  const { engine, runtime, agent, sessionId, setFailWorker } = env;
  const run = engine.startTeamwork({ goal: 'g', sessionId });
  engine.transition(run.id, { type: 'start', skipInterview: true });
  setFailWorker(true);
  await runtime.kick(run.id);
  let st = engine.get(run.id);
  assert.equal(st.state, 'awaiting_human');
  assert.equal(st.humanReason, 'worker_failed');
  assert.equal(runtime.view(run.id).attention.reason, 'teamwork-worker-failed');
  setFailWorker(false);
  const res = runtime.applyUserDecision(run.id, 'retryMilestone');
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(engine.get(run.id).state, 'orchestrating');
  await runtime.kick(run.id);
  st = engine.get(run.id);
  assert.equal(st.state, 'completed');
});

test('runtime: protected tests changed -> recheck after restore resumes; still modified refuses', async () => {
  const env = makeEnv();
  const { engine, runtime, agent, sessionId, repo } = env;
  const run = engine.startTeamwork({ goal: 'g', sessionId });
  engine.transition(run.id, { type: 'start', skipInterview: true });
  engine.transition(run.id, { type: 'approve', promptDraft: '# spec', projectRoot: repo });
  engine.get(run.id).worktree = { path: repo, branch: 'test-branch', baseCommit: 'x' };
  engine.transition(run.id, { type: 'orchestrator_started', childId: 'o1' });
  engine.transition(run.id, { type: 'plan', milestones: [{ id: 'm1', title: 'a', ownedFiles: ['a.js'] }] });
  engine.transition(run.id, { type: 'milestone_started', id: 'm1' });
  engine.transition(run.id, { type: 'milestone_review', id: 'm1' });
  const target = path.join(repo, 'tests', 'a.test.js');
  fs.writeFileSync(target, 'assert(false)');
  engine.transition(run.id, { type: 'gate_result', id: 'm1', gates: [{ role: 'teamwork_reviewer', verdict: 'pass', evidence: [{ cmd: 't', exitCode: 0 }] }] });
  let st = engine.get(run.id);
  assert.equal(st.state, 'awaiting_human');
  assert.equal(runtime.view(run.id).attention.reason, 'teamwork-protected-tests-changed');
  // still modified -> refused, no state change
  let res = runtime.applyUserDecision(run.id, 'recheckProtected');
  assert.equal(res.ok, false);
  assert.equal(res.code, 'protected-violation');
  assert.equal(engine.get(run.id).state, 'awaiting_human');
  // restore -> accepted & resumes
  fs.writeFileSync(target, 'assert(true)');
  res = runtime.applyUserDecision(run.id, 'recheckProtected');
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(engine.get(run.id).state, 'orchestrating');
  assert.equal(engine.get(run.id).milestones[0].state, 'approved');
  await runtime.kick(run.id);
  assert.equal(engine.get(run.id).state, 'completed');
});

test('runtime: Boost coder auto round0 -> improvement -> verifying wake; verify pass completes; solo done on turn/end', async () => {
  const env = makeEnv();
  const { engine, runtime, agent, sessionId, wakes, calls } = env;
  const run = engine.startBoost({ task: 'fix bug', sessionId, policy: { maxImprovementRounds: 1, maxImprovementsCap: 2 } });
  const routed = runtime.recordBoostRoute(run.id, 'coder', 'needs coding', agent);
  assert.equal(routed.ok, true);
  await runtime.kick(run.id);
  let st = engine.get(run.id);
  assert.equal(st.state, 'verifying');
  assert.deepEqual(calls.slice(0, 2), ['boost_worker_l0', 'boost_improvement_worker']);
  assert.ok(wakes.some((w) => /bt_boost_verify/.test(w.text)), 'verify wake');
  assert.ok(wakes.some((w) => /Round 0 .* completed; the improvement round is starting/.test(w.text)), 'round0 summary');

  const verified = runtime.recordBoostVerify(run.id, 'pass', 'all good', [], agent);
  assert.equal(verified.ok, true);
  await runtime.kick(run.id);
  assert.equal(engine.get(run.id).state, 'completed');

  // budget exhausted -> awaiting human attention -> accept
  const run2 = engine.startBoost({ task: 't2', sessionId, policy: { maxImprovementRounds: 0, maxImprovementsCap: 0, maxActivations: 12 } });
  runtime.recordBoostRoute(run2.id, 'coder', '', agent);
  await runtime.kick(run2.id);
  st = engine.get(run2.id);
  assert.equal(st.state, 'verifying');
  runtime.recordBoostVerify(run2.id, 'revise', 'gap', [], agent);
  await runtime.kick(run2.id);
  st = engine.get(run2.id);
  assert.equal(st.state, 'awaiting_human');
  assert.equal(st.humanReason, 'improvement_budget_exhausted');
  const att = runtime.view(run2.id).attention;
  assert.equal(att.reason, 'boost-budget-exhausted');
  assert.deepEqual(att.actions.map((a) => a.verb), ['continue', 'accept', 'abort']);
  const acc = runtime.applyUserDecision(run2.id, 'accept');
  assert.equal(acc.ok, true);
  assert.equal(engine.get(run2.id).state, 'completed');

  // solo route completes when the lead's turn ends
  const run3 = engine.startBoost({ task: 'say hi', sessionId, policy: {} });
  runtime.recordBoostRoute(run3.id, 'solo', '', agent);
  assert.equal(engine.get(run3.id).state, 'routed_solo');
  runtime.onSessionEvent({ id: sessionId, header: {} }, { type: 'turn/end' });
  assert.equal(engine.get(run3.id).state, 'completed');
});

test('runtime: session-not-live refuses decisions; abort maps to cancel for Teamwork', async () => {
  const env = makeEnv();
  const { engine, runtime, agent, sessionId, agents } = env;
  const run = engine.startTeamwork({ goal: 'g', sessionId });
  engine.transition(run.id, { type: 'start' });
  runtime.recordTeamworkDraft(run.id, '# spec', agent);
  agents.delete(sessionId);
  let res = runtime.applyUserDecision(run.id, 'approve', { via: 'card', promptDraftHash: engine.get(run.id).promptDraftHash });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'session-not-live');
  // restored -> approve via non-card path (panel/bar) does not require the hash payload
  agents.set(sessionId, agent);
  res = runtime.applyUserDecision(run.id, 'approve', {});
  assert.equal(res.ok, true, JSON.stringify(res));
  // abort a human-gate run -> cancel
  await runtime.kick(run.id);
  // run already completed by synthetic adapter; create a waiting one instead
  const r2 = engine.startTeamwork({ goal: 'g2', sessionId, policy: { reviewGate: 'human' } });
  engine.transition(r2.id, { type: 'start', skipInterview: true });
  await runtime.kick(r2.id);
  assert.equal(engine.get(r2.id).state, 'awaiting_human');
  const ab = runtime.applyUserDecision(r2.id, 'abort');
  assert.equal(ab.ok, true);
  assert.equal(engine.get(r2.id).state, 'aborted');
});

test('runtime: concurrent kick calls share one loop and do not duplicate activations', async () => {
  const env = makeEnv();
  const { engine, runtime, agent, sessionId, calls } = env;
  const run = engine.startTeamwork({ goal: 'g', sessionId });
  engine.transition(run.id, { type: 'start', skipInterview: true });
  const p1 = runtime.kick(run.id);
  const p2 = runtime.kick(run.id);
  assert.equal(p1, p2, 'the same in-flight promise is returned');
  await p1;
  assert.equal(engine.get(run.id).state, 'completed');
  const orchestrators = calls.filter((c) => c === 'teamwork_orchestrator').length;
  assert.equal(orchestrators, 1);
  const workers = calls.filter((c) => c === 'teamwork_worker').length;
  assert.equal(workers, 1);
});
