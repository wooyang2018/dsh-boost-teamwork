import test from 'node:test';
import assert from 'node:assert/strict';
import { attentionOf } from '../src/kernel/attention.js';
import { createBoostRun, reduceBoost, boostNextAction } from '../src/kernel/boost.mjs';
import { createTeamworkRun, reduceTeamwork, teamworkNextAction } from '../src/kernel/teamwork.mjs';
import { buildRunView, buildTimeline } from '../src/host/run-view.js';

test('attention: boost human gates map reasons to actions', () => {
  const run = createBoostRun({ id: 'b1', task: 't', sessionId: 's' });
  reduceBoost(run, { type: 'route', route: 'coder' });
  reduceBoost(run, { type: 'round0_done', role: 'boost_worker_l0', status: 'error' });
  assert.equal(run.state, 'awaiting_human');
  assert.equal(run.humanReason, 'round0_failed');
  let a = attentionOf(run);
  assert.equal(a.reason, 'boost-round0-failed');
  assert.deepEqual(a.actions.map((x) => x.verb), ['continue', 'abort']);

  for (const reason of ['improve_failed', 'lead_rejected', 'improvement_budget_exhausted']) {
    const s = createBoostRun({ id: 'b2', task: 't', sessionId: 's' });
    reduceBoost(s, { type: 'route', route: 'coder' });
    reduceBoost(s, { type: 'round0_done', role: 'boost_worker_l0', status: 'completed' });
    if (reason === 'improve_failed') {
      reduceBoost(s, { type: 'improve_done', role: 'boost_improvement_worker', status: 'error' });
    } else {
      reduceBoost(s, { type: 'improve_done', role: 'boost_improvement_worker', status: 'completed' });
      reduceBoost(s, { type: 'lead_verify', verdict: reason === 'lead_rejected' ? 'reject' : 'revise' });
    }
    assert.equal(s.humanReason, reason);
    const att = attentionOf(s);
    assert.ok(att, reason);
    assert.deepEqual(att.actions.map((x) => x.verb), ['continue', 'accept', 'abort'], reason);
  }
});

test('attention: teamwork approval and rejected milestone', () => {
  const run = createTeamworkRun({ id: 't1', goal: 'g', sessionId: 's' });
  reduceTeamwork(run, { type: 'start' });
  reduceTeamwork(run, { type: 'draft_ready', promptDraft: '# spec', promptDraftHash: 'h1' });
  assert.equal(run.promptDraftHash, 'h1');
  let a = attentionOf(run);
  assert.equal(a.reason, 'teamwork-draft-approval');
  assert.deepEqual(a.actions.map((x) => x.verb), ['approve']);
  assert.equal(a.params.promptDraftHash, 'h1');

  // repairs exhausted -> rejected milestone in orchestrating
  const r = createTeamworkRun({ id: 't3', goal: 'g', sessionId: 's', policy: { maxMilestoneRepairs: 0 } });
  reduceTeamwork(r, { type: 'start', skipInterview: true });
  reduceTeamwork(r, { type: 'orchestrator_started', childId: 'o' });
  reduceTeamwork(r, { type: 'plan', milestones: [{ id: 'm1', title: 'a', ownedFiles: ['a'] }] });
  reduceTeamwork(r, { type: 'milestone_started', id: 'm1' });
  reduceTeamwork(r, { type: 'milestone_review', id: 'm1' });
  reduceTeamwork(r, { type: 'gate_result', id: 'm1', gates: [{ role: 'reviewer', verdict: 'revise', findings: [{ severity: 'high', message: 'x' }] }] });
  assert.equal(r.state, 'orchestrating');
  assert.equal(r.milestones[0].state, 'rejected');
  assert.equal(teamworkNextAction(r).kind, 'human_gate');
  a = attentionOf(r);
  assert.equal(a.reason, 'teamwork-milestone-rejected');
  assert.deepEqual(a.actions.map((x) => x.verb), ['retryMilestone', 'abort']);
});

test('kernel: milestone_retry re-plans a worker_failed milestone and reopens a rejected one', () => {
  const s = createTeamworkRun({ id: 'r1', goal: 'g', sessionId: 'sess' });
  reduceTeamwork(s, { type: 'start', skipInterview: true });
  reduceTeamwork(s, { type: 'orchestrator_started', childId: 'o' });
  reduceTeamwork(s, { type: 'plan', milestones: [{ id: 'm1', title: 'a', ownedFiles: ['a'] }] });
  reduceTeamwork(s, { type: 'milestone_started', id: 'm1' });
  s.state = 'awaiting_human';
  s.humanReason = 'worker_failed';
  // mirror the driver's failed-activation branch: milestone stays active, currentMilestone set
  let a = attentionOf(s);
  assert.equal(a.reason, 'teamwork-worker-failed');
  reduceTeamwork(s, { type: 'milestone_retry' });
  assert.equal(s.state, 'orchestrating');
  assert.equal(s.milestones[0].state, 'planned');
  assert.equal(s.currentMilestone, undefined);

  // rejected milestone in orchestrating -> needs_revision
  s.milestones[0].state = 'rejected';
  assert.equal(attentionOf(s).reason, 'teamwork-milestone-rejected');
  reduceTeamwork(s, { type: 'milestone_retry' });
  assert.equal(s.state, 'orchestrating');
  assert.equal(s.milestones[0].state, 'needs_revision');
  // ignored in other states
  const before = JSON.stringify(s);
  reduceTeamwork(s, { type: 'milestone_retry' });
  assert.equal(JSON.stringify(s), before);
});

test('kernel: solo_done completes a direct answer; boostNextAction solo needs lead', () => {
  const b = createBoostRun({ id: 'b1', task: 't', sessionId: 's' });
  reduceBoost(b, { type: 'route', route: 'solo' });
  assert.equal(b.state, 'routed_solo');
  assert.equal(boostNextAction(b).kind, 'lead_solo');
  reduceBoost(b, { type: 'solo_done' });
  assert.equal(b.state, 'completed');
  reduceBoost(b, { type: 'solo_done' });
  assert.equal(b.state, 'completed');
});

test('run view: derives attention (live=false disables actions), progress, timeline filters, gate details', () => {
  const s = createTeamworkRun({ id: 'tv', goal: 'build\nthing', sessionId: 'sess' });
  reduceTeamwork(s, { type: 'start' });
  reduceTeamwork(s, { type: 'draft_ready', promptDraft: '# spec', promptDraftHash: 'abc123' });
  s.milestones = [{ id: 'm1', title: 'core', state: 'approved', dependsOn: [], ownedFiles: ['a.js'], workerAttempts: 1, gateRounds: 1, gates: [{ round: 1, gates: [{ role: 'teamwork_reviewer', verdict: 'pass', findings: [], evidence: [{ cmd: 'npm test', exitCode: 0, stdoutSha256: 'deadbeefcafebabe', stdout: 'raw secret output' }] }] }] }];

  const journal = [
    { type: 'run_created', seq: 0, time: 1 },
    { type: 'tool_result', seq: 1, time: 2, cmd: 'x', exitCode: 0, stdout: 'y' },
    { type: 'plan', seq: 2, time: 3, milestones: [{ id: 'm1' }] },
    { type: 'gate_result', seq: 3, time: 4, id: 'm1', gates: [{ role: 'teamwork_reviewer', verdict: 'pass' }] },
    { type: 'unknown_event', seq: 4, time: 5 },
  ];

  let view = buildRunView(s, journal, { live: true });
  assert.equal(view.id, 'tv');
  assert.equal(view.title, 'build thing');
  assert.equal(view.progress.key, 'teamwork.awaiting-approval');
  assert.equal(view.attention.reason, 'teamwork-draft-approval');
  assert.equal(view.attention.actions[0].enabled, true);
  assert.equal(view.teamwork.promptDraftHash, 'abc123');
  assert.equal(view.teamwork.milestones[0].gates[0].items[0].evidence[0].stdoutSha256, 'deadbeefcafebabe'.slice(0, 16));
  assert.equal(view.teamwork.milestones[0].gates[0].items[0].evidence[0].stdout, undefined);
  assert.deepEqual(view.timeline.map((e) => e.type), ['plan', 'gate_result']);
  assert.equal(view.timeline[1].params.verdicts, 'teamwork_reviewer:pass');

  view = buildRunView(s, journal, { live: false });
  assert.equal(view.live, false);
  assert.equal(view.attention.actions[0].enabled, false);
  assert.equal(view.attention.actions[0].disabledReason, 'session-not-live');

  // boost view progress
  const b = createBoostRun({ id: 'bv', task: 'fix bug', sessionId: 'sess' });
  reduceBoost(b, { type: 'route', route: 'coder' });
  reduceBoost(b, { type: 'round0_done', role: 'boost_worker_l0', status: 'completed' });
  const bv = buildRunView(b, [], { live: true });
  assert.equal(bv.progress.key, 'boost.improving');
  assert.equal(bv.progress.params.round, 1);
  assert.equal(bv.boost.route, 'coder');
  assert.equal(bv.attention, null);
});
