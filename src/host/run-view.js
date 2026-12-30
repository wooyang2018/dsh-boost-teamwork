// Derived read model for the UI: RunView (spec §5.7). Pure functions over engine
// state + journal events; no host service access so unit tests can drive it.
import { attentionOf } from '../kernel/attention.js';

const MAX_TEXT = 2000;
const MAX_TIMELINE = 200;

function clip(s, max = MAX_TEXT) {
  const text = String(s ?? '');
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function shortTitle(s, max = 200) {
  const raw = String(s ?? '').replace(/\s+/g, ' ').trim();
  return raw.length > max ? `${raw.slice(0, max)}…` : raw;
}

function finishings(findings) {
  if (!Array.isArray(findings)) return [];
  return findings.slice(0, 50).map((f) => {
    const out = { severity: String(f?.severity || 'medium').toLowerCase(), specViolation: f?.specViolation === true, message: clip(f?.message ?? f ?? '') };
    if (typeof f?.file === 'string') out.file = f.file;
    if (Number.isInteger(f?.line)) out.line = f.line;
    return out;
  });
}

function evidenceOf(evidence) {
  if (!Array.isArray(evidence)) return [];
  return evidence.slice(0, 50).map((e) => {
    const out = {};
    if (typeof e?.cmd === 'string') out.cmd = clip(e.cmd, 500);
    if (Number.isInteger(e?.exitCode)) out.exitCode = e.exitCode;
    if (typeof e?.stdoutSha256 === 'string') out.stdoutSha256 = e.stdoutSha256.slice(0, 16);
    if (typeof e?.summary === 'string') out.summary = clip(e.summary, 500);
    return out;
  });
}

function gateItems(gates) {
  if (!Array.isArray(gates)) return [];
  return gates.map((g) => ({
    role: String(g?.role || g?.kind || 'gate'),
    verdict: String(g?.verdict || ''),
    findings: finishings(g?.findings),
    evidence: evidenceOf(g?.evidence),
  }));
}

function progressOf(s) {
  if (s.mode === 'boost') {
    const maxImprove = Math.max(0, Math.min(Number(s.policy?.maxImprovementRounds ?? 1), Number(s.policy?.maxImprovementsCap ?? 2)));
    switch (s.state) {
      case 'requested': return { key: 'boost.requested', params: {} };
      case 'routed_solo': return { key: 'boost.solo', params: {} };
      case 'routed_coder':
      case 'routed_investigator': return { key: 'boost.round0', params: { route: String(s.route || '') } };
      case 'improving': return { key: 'boost.improving', params: { round: Math.min((s.round || 0) + 1, Math.max(1, maxImprove)), total: Math.max(1, maxImprove) } };
      case 'verifying': return { key: 'boost.verifying', params: { round: s.round || 0, improvements: s.improvements || 0 } };
      case 'completed': return { key: 'boost.completed', params: { improvements: s.improvements || 0 } };
      case 'awaiting_human': return { key: 'boost.awaiting', params: { reason: String(s.humanReason || '') } };
      case 'aborted': return { key: 'boost.aborted', params: {} };
      default: return { key: 'boost.state', params: { state: String(s.state) } };
    }
  }
  const ms = Array.isArray(s.milestones) ? s.milestones : [];
  const total = ms.length;
  switch (s.state) {
    case 'requested': return { key: 'teamwork.requested', params: {} };
    case 'interviewing': return { key: 'teamwork.interviewing', params: {} };
    case 'awaiting_approval': return { key: 'teamwork.awaiting-approval', params: { mode: String(s.integrityMode || ''), path: String(s.executionPath || '') } };
    case 'approved': return { key: 'teamwork.approved', params: {} };
    case 'orchestrating': {
      if (total === 0) return { key: 'teamwork.planning', params: { generation: s.generation || 0 } };
      if (s.specRequired && !s.specApproved) {
        return { key: (s.specRounds || 0) > (s.specReviewedRounds || 0) ? 'teamwork.spec-review' : 'teamwork.spec-mining', params: {} };
      }
      if (s.specApproved && !s.planRevalidated && total > 0 && s.milestones.every((m) => m.state === 'planned')) {
        return { key: 'teamwork.replan', params: {} };
      }
      const idxOf = (m) => ms.findIndex((x) => x.id === m.id) + 1;
      const active = ms.find((m) => m.state === 'active' || m.state === 'repairing');
      if (active) return { key: 'teamwork.milestone-active', params: { index: idxOf(active), total, title: shortTitle(active.title, 80), state: active.state } };
      const review = ms.find((m) => m.state === 'in_review');
      if (review) return { key: 'teamwork.milestone-review', params: { index: idxOf(review), total, title: shortTitle(review.title, 80) } };
      const rev = ms.find((m) => m.state === 'needs_revision');
      if (rev) return { key: 'teamwork.milestone-needs-revision', params: { index: idxOf(rev), total, title: shortTitle(rev.title, 80), attempts: rev.workerAttempts || 0 } };
      const rejected = ms.find((m) => m.state === 'rejected');
      if (rejected) return { key: 'teamwork.milestone-rejected', params: { index: idxOf(rejected), total, title: shortTitle(rejected.title, 80), milestoneId: rejected.id } };
      const approvedCount = ms.filter((m) => m.state === 'approved').length;
      if (approvedCount === total) {
        if (s.finalRepairPending) return { key: 'teamwork.final-repair', params: {} };
        if (!s.finalGatePassed) return { key: 'teamwork.final-review', params: {} };
        if (s.victoryRequired && !s.victoryPassed) return { key: 'teamwork.victory-audit', params: {} };
        return { key: 'teamwork.completed', params: {} };
      }
      return { key: 'teamwork.orchestrating', params: { approved: approvedCount, total } };
    }
    case 'awaiting_human': return { key: 'teamwork.awaiting', params: { reason: String(s.humanReason || '') } };
    case 'completed': return { key: 'teamwork.completed', params: {} };
    case 'aborted': return { key: 'teamwork.aborted', params: {} };
    default: return { key: 'teamwork.state', params: { state: String(s.state) } };
  }
}

const TIMELINE_TYPES = new Set([
  'start', 'draft_ready', 'approve', 'worktree_ready', 'orchestrator_started', 'plan',
  'milestone_started', 'milestone_review', 'gate_result', 'milestone_repair_started',
  'successor_started', 'human_decision', 'human_resume', 'milestone_retry',
  'worker_failed', 'cancel', 'solo_done', 'route',
  'round0_done', 'improve_done', 'lead_verify',
  'plan_invalid', 'plan_successor', 'gate_invalid', 'final_gate_result', 'final_gate_invalid',
  'final_repair_started', 'final_repair_done', 'budget_exhausted', 'stalled',
  'command_evidence', 'spec_drafted', 'spec_review_result', 'spec_invalid', 'plan_revalidated',
  'victory_audit_result', 'victory_audit_invalid', 'worktree_merged', 'worktree_cleaned',
]);

function timelineParams(rec) {
  switch (rec.type) {
    case 'approve':
    case 'worktree_ready': return { branch: rec.worktree?.branch || '' };
    case 'orchestrator_started': return { generation: rec.childId ? undefined : undefined };
    case 'plan': return { count: Array.isArray(rec.milestones) ? rec.milestones.length : 0 };
    case 'milestone_started':
    case 'milestone_repair_started':
    case 'milestone_review': return { id: rec.id || '' };
    case 'gate_result': {
      const gates = Array.isArray(rec.gates) ? rec.gates : [];
      return { id: rec.id || '', verdicts: gates.map((g) => `${g.role || g.kind || 'gate'}:${g.verdict || ''}`).join(' '), pass: gates.length > 0 && gates.every((g) => g.verdict === 'pass') };
    }
    case 'final_gate_result': {
      const gates = Array.isArray(rec.gates) ? rec.gates : [];
      return { id: 'FINAL', verdicts: gates.map((g) => `${g.role || g.kind || 'gate'}:${g.verdict || ''}`).join(' '), pass: gates.length > 0 && gates.every((g) => g.verdict === 'pass') };
    }
    case 'gate_invalid':
    case 'final_gate_invalid': {
      const failures = Array.isArray(rec.failures) ? rec.failures : [];
      return { id: rec.type === 'final_gate_invalid' ? 'FINAL' : (rec.id || ''), failures: failures.map((f) => f.role || 'gate').join(' ') };
    }
    case 'plan_invalid': return { count: Array.isArray(rec.errors) ? rec.errors.length : 0 };
    case 'plan_successor': return { count: Array.isArray(rec.milestones) ? rec.milestones.length : 0 };
    case 'plan_revalidated': return { count: Array.isArray(rec.milestones) ? rec.milestones.length : 0 };
    case 'spec_drafted': return { round: rec.round || 0 };
    case 'spec_review_result': return { verdict: rec.verdict || '' };
    case 'victory_audit_result': return { verdict: rec.verdict || '' };
    case 'command_evidence': return { evidenceId: rec.evidenceId || '', role: rec.role || '', cmd: shortTitle(rec.cmd || '', 60), exitCode: rec.exitCode === null || rec.exitCode === undefined ? 'null' : rec.exitCode };
    case 'worktree_merged': return { branch: rec.mergedInto || '', commit: (rec.commit || '').slice(0, 12) };
    case 'final_repair_started':
    case 'final_repair_done': return {};
    case 'spec_invalid':
    case 'victory_audit_invalid':
    case 'worktree_cleaned': return {};
    case 'budget_exhausted':
    case 'stalled': return {};
    case 'human_decision':
    case 'human_resume': return { decision: rec.decision || '' };
    case 'worker_failed': return { milestoneId: rec.milestone || rec.id || '' };
    case 'route': return { route: rec.route || '' };
    case 'round0_done':
    case 'improve_done': return { role: rec.role || '', status: rec.status || '' };
    case 'lead_verify': return { verdict: rec.verdict || '' };
    case 'milestone_retry':
    case 'cancel':
    case 'solo_done':
    case 'start':
    case 'draft_ready':
    case 'successor_started':
    default: return {};
  }
}

export function buildTimeline(journalEvents) {
  const out = [];
  for (const rec of journalEvents || []) {
    if (!rec || !TIMELINE_TYPES.has(rec.type)) continue;
    out.push({ seq: rec.seq, time: rec.time || 0, type: rec.type, params: timelineParams(rec) });
  }
  return out.slice(-MAX_TIMELINE);
}

/** Build the read-only RunView for one run state + its journal events. */
export function buildRunView(state, journalEvents = [], { live = true } = {}) {
  const rawAttention = attentionOf(state);
  const attention = rawAttention
    ? {
        reason: rawAttention.reason,
        params: rawAttention.params || {},
        actions: rawAttention.actions.map((a) => ({ verb: a.verb, tone: a.tone || 'default', enabled: live, ...(live ? {} : { disabledReason: 'session-not-live' }) })),
      }
    : null;
  const view = {
    id: state.id,
    mode: state.mode,
    state: state.state,
    sessionId: state.sessionId,
    createdAt: state.createdAt || 0,
    updatedAt: state.updatedAt || 0,
    title: shortTitle(state.mode === 'boost' ? state.task : state.goal),
    progress: progressOf(state),
    attention,
    live,
    timeline: buildTimeline(journalEvents),
  };
  if (state.mode === 'boost') {
    const maxImprovements = Math.max(0, Math.min(Number(state.policy?.maxImprovementRounds ?? 1), Number(state.policy?.maxImprovementsCap ?? 2)));
    view.boost = {
      route: state.route || null,
      round: state.round || 0,
      improvements: state.improvements || 0,
      maxImprovements,
      activations: state.activations || 0,
      maxActivations: state.policy?.maxActivations ?? 12,
      attempts: (state.attempts || []).slice(-50).map((a) => ({ role: a.role || '', round: a.round ?? 0, status: a.status || '', summary: clip(a.summary || '') })),
      verdicts: (state.verdicts || []).slice(-50).map((v) => ({ round: v.round ?? 0, verdict: v.verdict || '', summary: clip(v.summary || '') })),
      humanReason: state.humanReason || null,
    };
  } else {
    const ms = Array.isArray(state.milestones) ? state.milestones : [];
    view.teamwork = {
      integrityMode: state.integrityMode || 'development',
      executionPath: state.executionPath || 'general',
      generation: state.generation || 0,
      spawnCount: state.spawnCount || 0,
      activations: state.activations || 0,
      maxActivations: state.policy?.maxActivationsPerRun ?? 400,
      maxMilestones: state.policy?.maxMilestonesPerRun ?? 12,
      repairRounds: state.repairRounds || 0,
      maxRepairRounds: state.policy?.maxRepairRounds ?? 32,
      planContractFailures: state.planContractFailures || 0,
      finalGatePassed: !!state.finalGatePassed,
      finalGateRounds: state.finalGateRounds || 0,
      finalRepairPending: !!state.finalRepairPending,
      promptDraft: typeof state.promptDraft === 'string' ? state.promptDraft : null,
      promptDraftHash: state.promptDraftHash || null,
      humanReason: state.humanReason || null,
      worktree: state.worktree?.path
        ? {
            path: state.worktree.path, branch: state.worktree.branch || '', baseCommit: state.worktree.baseCommit || '',
            baseBranch: state.worktree.baseBranch || '', merged: !!state.worktree.mergedAt, mergedInto: state.worktree.mergedInto || '',
            mergeCommit: state.worktree.mergeCommit || '', cleaned: !!state.worktree.cleanedAt,
            canMerge: state.state === 'completed' && !state.worktree.mergedAt && !state.worktree.cleanedAt,
            canCleanup: state.state === 'completed' && !!state.worktree.mergedAt && !state.worktree.cleanedAt,
          }
        : null,
      commandEvidence: (Array.isArray(state.commandEvidence) ? state.commandEvidence : []).slice(-30).map((e) => ({
        evidenceId: e.evidenceId || '', role: e.role || '', cmd: shortTitle(e.cmd || '', 120),
        exitCode: e.exitCode === null || e.exitCode === undefined ? null : e.exitCode, timedOut: !!e.timedOut,
        stdoutSha256: (e.stdoutSha256 || '').slice(0, 16),
      })),
      specRequired: !!state.specRequired, specApproved: !!state.specApproved, specRounds: state.specRounds || 0,
      planRevalidated: !!state.planRevalidated,
      victoryRequired: !!state.victoryRequired, victoryPassed: !!state.victoryPassed, victoryRounds: state.victoryRounds || 0,
      milestones: ms.map((m) => ({
        id: m.id,
        title: shortTitle(m.title, 200),
        state: m.state,
        dependsOn: Array.isArray(m.dependsOn) ? m.dependsOn : [],
        ownedFiles: Array.isArray(m.ownedFiles) ? m.ownedFiles : [],
        workerAttempts: m.workerAttempts || 0,
        gateRounds: m.gateRounds || 0,
        gates: (Array.isArray(m.gates) ? m.gates : []).map((round) => ({
          round: round.round ?? 0,
          items: gateItems(round.gates),
        })),
      })),
    };
  }
  return view;
}

export function buildRunViews(engine, { sessionId, runId, liveOf } = {}) {
  const runs = engine.list().filter((s) => {
    if (runId && s.id !== runId) return false;
    if (sessionId && s.sessionId !== sessionId) return false;
    return true;
  });
  return runs.map((s) => {
    const journal = engine.journalFor?.(s.id);
    const live = typeof liveOf === 'function' ? !!liveOf(s) : true;
    return buildRunView(s, journal?.events || [], { live });
  });
}
