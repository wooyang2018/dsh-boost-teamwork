// Teamwork state machine (spec §3, §4). Pure functions; no host imports.
// Phases: requested -> interviewing -> awaiting_approval -> approved (no workers before approval)
//   -> orchestrating(gen k) -> final_audit -> completed | rejected(remanded) | aborted | awaiting_human
export const TEAMWORK_PATHS = ['general', 'focused', 'review', 'proof', 'proof-large'];
export const IMPLEMENTED_PATHS = new Set(['general', 'focused']);
export const INTEGRITY_MODES = ['development', 'demo', 'benchmark'];
export const MILESTONE_STATES = [
  'planned', 'active', 'in_review', 'needs_revision', 'repairing', 'approved', 'rejected',
];

export const DEFAULT_TEAMWORK_POLICY = {
  maxMilestoneRepairs: 2,     // worker remediation iterations per milestone
  maxMilestonesPerRun: 12,
  maxActivationsPerRun: 40,
  maxParallel: 4,
  successionAfterSpawns: 32,  // official 2.35 builtin: spawn count >= 32 AND all subagents complete
  maxMilestonesPerGen: 0,     // 0 = only the spawn threshold triggers succession
  maxFinalAudits: 2,
  reviewGate: 'auto',         // 'auto' keeps current behaviour; 'human' pauses at plan approval and every milestone boundary
  artifactMode: 'full',       // 'full' writes the .agents/teamwork bus; 'minimal' keeps only prompt_draft.md (official Reminder)
};

export function createTeamworkRun({ id, goal, sessionId, policy = {}, mode = 'development', path = 'general', artifactMode }) {
  return {
    id,
    mode: 'teamwork',
    goal,
    sessionId,
    policy: { ...DEFAULT_TEAMWORK_POLICY, ...policy },
    state: 'requested',
    integrityMode: mode,
    executionPath: path,
    artifactMode: artifactMode || (policy && policy.artifactMode) || DEFAULT_TEAMWORK_POLICY.artifactMode,
    skipInterview: false,
    interviewQna: [],
    promptDraft: null,         // approved spec markdown
    promptDraftHash: null,     // sha256 of the frozen prompt draft (set on approve)
    approvedAt: null,
    worktree: null,            // { path, branch, baseCommit, repositoryRoot } — Git worktree isolation (no copy fallback)
    generation: 0,             // orchestrator generation (0 = not started)
    spawnCount: 0,             // activations in the current orchestrator generation
    activations: 0,            // total activations across the run
    pendingChildren: 0,        // live subagents in the current generation (succession waits for 0)
    contextPressure: false,    // host signal: context too large for the orchestrator
    milestones: [],            // { id, title, state, ownerFiles[], workerAttempts, gateRounds, gates[] }
    currentMilestone: null,
    finalAudits: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
}

function stamp(s) { s.updatedAt = Date.now(); return s; }
function canAutoWork(s) { return s.state === 'orchestrating' && s.finalAudits.length === 0 || s.state === 'orchestrating'; }

/** Parse leading bracket flags from a /teamwork input (spec §3). Returns { flags, body, errors }. */
export function parseTeamworkFlags(raw) {
  const errors = [];
  let rest = String(raw ?? '').trim();
  const flags = { skipInterview: false, mode: undefined, path: undefined };
  // bracket flags may appear in any order at the start
  for (;;) {
    const m = /^\[([^\]]+)\]\s*(.*)$/su.exec(rest);
    if (!m) break;
    const token = m[1].trim();
    if (token === 'skip-interview') flags.skipInterview = true;
    else if (token.startsWith('mode=')) flags.mode = token.slice(5);
    else if (token.startsWith('path=')) flags.path = token.slice(5);
    else { errors.push(`unknown flag [${token}]`); break; }
    rest = m[2];
  }
  if (flags.mode !== undefined && !INTEGRITY_MODES.includes(flags.mode)) errors.push(`invalid integrity mode "${flags.mode}"`);
  if (flags.path !== undefined && !TEAMWORK_PATHS.includes(flags.path)) errors.push(`invalid path "${flags.path}"`);
  if (flags.path === 'proof' || flags.path === 'proof-large') errors.push(`path "${flags.path}" is not supported yet (supported: general, focused)`);
  return { flags, body: rest.trim(), errors };
}

/** Validate a milestone plan. Returns array of error strings (empty = valid). */
export function validateMilestones(milestones) {
  const errors = [];
  if (!Array.isArray(milestones) || milestones.length === 0) return ['plan must contain at least one milestone'];
  const ids = new Set();
  for (const m of milestones) {
    if (!m || typeof m.id !== 'string' || !m.id.trim()) errors.push('milestone missing id');
    else if (ids.has(m.id)) errors.push(`duplicate milestone id "${m.id}"`);
    else ids.add(m.id);
    if (!m || typeof m.title !== 'string' || !m.title.trim()) errors.push(`milestone ${m?.id ?? '?'} missing title`);
    if (!Array.isArray(m?.ownedFiles)) errors.push(`milestone ${m?.id ?? '?'} must declare ownedFiles[]`);
  }
  // Exclusive file ownership across milestones (no two milestones own the same file)
  const seen = new Map();
  for (const m of milestones) {
    if (!Array.isArray(m?.ownedFiles)) continue;
    for (const f of m.ownedFiles) {
      const k = String(f).replace(/\\/g, '/').replace(/^\.\//, '');
      if (!k.trim()) { errors.push(`milestone ${m.id} has an empty owned file`); continue; }
      if (seen.has(k) && seen.get(k) !== m.id) errors.push(`file "${k}" is owned by both "${seen.get(k)}" and "${m.id}"`);
      else seen.set(k, m.id);
    }
  }
  // Dependencies reference known ids and stay acyclic
  for (const m of milestones) {
    for (const dep of Array.isArray(m?.dependsOn) ? m.dependsOn : []) {
      if (!ids.has(dep)) errors.push(`milestone ${m.id} depends on unknown "${dep}"`);
      if (dep === m.id) errors.push(`milestone ${m.id} depends on itself`);
    }
  }
  if (errors.length === 0 && hasCycle(milestones)) errors.push('milestone dependencies contain a cycle');
  return errors;
}

function hasCycle(milestones) {
  const byId = new Map(milestones.map((m) => [m.id, m]));
  const color = new Map();
  const visit = (id) => {
    color.set(id, 1);
    for (const dep of byId.get(id)?.dependsOn || []) {
      if (color.get(dep) === 1) return true;
      if (!color.get(dep) && visit(dep)) return true;
    }
    color.set(id, 2);
    return false;
  };
  for (const id of byId.keys()) if (!color.get(id) && visit(id)) return true;
  return false;
}

export function reduceTeamwork(state, event) {
  const s = state;
  if (s.state === 'completed' || s.state === 'aborted') return s;
  switch (event.type) {
    case 'start': {
      if (s.state !== 'requested') return s;
      if (event.skipInterview) { s.skipInterview = true; s.state = 'approved'; s.approvedAt = Date.now(); s.promptDraft = s.promptDraft || event.promptDraft || null; }
      else s.state = 'interviewing';
      return stamp(s);
    }
    case 'interview_answer': {
      if (s.state !== 'interviewing') return s;
      s.interviewQna.push({ q: event.question, a: event.answer });
      return stamp(s);
    }
    case 'draft_ready': {
      if (s.state !== 'interviewing' && s.state !== 'awaiting_approval') return s;
      s.promptDraft = String(event.promptDraft ?? '');
      if (event.promptDraftHash) s.promptDraftHash = String(event.promptDraftHash);
      s.state = 'awaiting_approval';
      return stamp(s);
    }
    case 'approve': {
      if (s.state !== 'awaiting_approval' && s.state !== 'requested') return s;
      s.state = 'approved';
      s.approvedAt = Date.now();
      if (event.promptDraft) s.promptDraft = event.promptDraft;
      if (event.promptDraftHash) s.promptDraftHash = event.promptDraftHash;
      if (event.mode) s.integrityMode = event.mode;
      if (event.path) s.executionPath = event.path;
      if (event.worktree) s.worktree = event.worktree;
      return stamp(s);
    }
    case 'worktree_ready': {
      // Record the run's Git worktree. Allowed once the run may start work (after approval,
      // or after a [skip-interview] start); never before approval or after a terminal state.
      if (['requested', 'interviewing', 'awaiting_approval', 'completed', 'aborted'].includes(s.state)) return s;
      if (event.worktree) s.worktree = event.worktree;
      return stamp(s);
    }
    case 'amend': {
      // Controlled amendment of the frozen specification. Allowed only while orchestrating
      // or awaiting a human gate; requires a non-empty reason and a new draft or hash.
      if (!['orchestrating', 'awaiting_human', 'rejected'].includes(s.state)) return s;
      if (!event.reason || !String(event.reason).trim()) { s.amendError = 'reason is required'; return stamp(s); }
      if (!event.promptDraft && !event.promptDraftHash) { s.amendError = 'provide promptDraft or promptDraftHash'; return stamp(s); }
      if (!Array.isArray(s.amendments)) s.amendments = [];
      s.amendments.push({
        at: Date.now(), reason: String(event.reason).trim(),
        previousHash: s.promptDraftHash, previousDraft: s.promptDraft,
        ...(event.affectedMilestones ? { affectedMilestones: event.affectedMilestones } : {}),
      });
      if (event.promptDraft) s.promptDraft = String(event.promptDraft);
      if (event.promptDraftHash) s.promptDraftHash = String(event.promptDraftHash);
      s.amendError = undefined;
      s.revisedAt = Date.now();
      return stamp(s);
    }
    case 'child_started': {
      s.pendingChildren = (s.pendingChildren || 0) + 1;
      return stamp(s);
    }
    case 'child_completed': {
      s.pendingChildren = Math.max(0, (s.pendingChildren || 0) - 1);
      return stamp(s);
    }
    case 'context_pressure': {
      s.contextPressure = event.pressure !== false;
      return stamp(s);
    }
    case 'milestone_human_gate': {
      // The milestone is ready to advance; reviewGate=human requires explicit human approval.
      if (s.state !== 'orchestrating') return s;
      const m = s.milestones.find((x) => x.id === event.id);
      if (!m || m.state !== 'approved') return s;
      s.state = 'awaiting_human';
      s.humanReason = 'milestone_gate';
      s.awaitingMilestone = m.id;
      return stamp(s);
    }
    case 'milestone_human_approved': {
      if (s.state !== 'awaiting_human' || s.humanReason !== 'milestone_gate') return s;
      s.state = 'orchestrating';
      s.humanReason = undefined;
      for (const m of s.milestones) {
        if (m.state === 'approved' && !m.humanApproved) m.humanApproved = true;
      }
      s.awaitingMilestone = undefined;
      return stamp(s);
    }
    case 'successor_started': {
      if (s.state !== 'orchestrating') return s;
      s.generation += 1;
      s.spawnCount = 0;
      // the successor orchestrator itself counts toward total activations, not the per-generation spawn count
      s.activations += 1;
      s.generationSessionId = event.childId;
      return stamp(s);
    }
    case 'orchestrator_started': {
      if (s.state !== 'approved' && s.state !== 'orchestrating') return s;
      s.generation += 1;
      s.spawnCount = 0;
      s.activations += 1;
      s.state = 'orchestrating';
      s.generationSessionId = event.childId;
      return stamp(s);
    }
    case 'plan': {
      if (s.state !== 'orchestrating') return s;
      const errs = validateMilestones(event.milestones);
      if (errs.length > 0) { s.planErrors = errs; return stamp(s); }
      s.planErrors = undefined;
      s.milestones = event.milestones.map((m) => ({
        id: m.id, title: m.title, dependsOn: m.dependsOn || [], ownedFiles: m.ownedFiles,
        state: 'planned', workerAttempts: 0, gateRounds: 0, gates: [],
      }));
      return stamp(s);
    }
    case 'milestone_started': {
      if (s.state !== 'orchestrating') return s;
      const m = s.milestones.find((x) => x.id === event.id);
      if (!m || m.state !== 'planned' && m.state !== 'repairing') return s;
      if (m.state === 'planned') {
        for (const dep of m.dependsOn) {
          const d = s.milestones.find((x) => x.id === dep);
          if (!d || d.state !== 'approved') return s;
        }
      }
      m.state = 'active';
      m.workerAttempts += 1;
      s.spawnCount += 1; s.activations += 1;
      s.currentMilestone = m.id;
      return stamp(s);
    }
    case 'milestone_review': {
      if (s.state !== 'orchestrating') return s;
      const m = s.milestones.find((x) => x.id === event.id);
      if (!m || m.state !== 'active') return s;
      m.state = 'in_review';
      m.gateRounds += 1;
      s.spawnCount += 1; s.activations += 1;
      return stamp(s);
    }
    case 'gate_result': {
      if (s.state !== 'orchestrating') return s;
      const m = s.milestones.find((x) => x.id === event.id);
      if (!m) return s;
      if (!event.gates || !Array.isArray(event.gates)) return s;
      s.spawnCount += event.gates.length; s.activations += event.gates.length;
      m.gates.push({ round: m.gateRounds, gates: event.gates });
      const allPass = event.gates.length > 0 && event.gates.every((g) => g.verdict === 'pass');
      if (allPass) {
        m.state = 'approved';
        if (s.currentMilestone === m.id) s.currentMilestone = null;
      } else {
        const blocking = event.gates.some((g) => g.verdict === 'reject' || g.verdict === 'revise');
        if (blocking && m.workerAttempts < s.policy.maxMilestoneRepairs + 1) {
          m.state = 'needs_revision';
        } else {
          m.state = 'needs_revision';
          if (m.workerAttempts >= s.policy.maxMilestoneRepairs + 1) { m.state = 'rejected'; s.currentMilestone = null; }
        }
      }
      return stamp(s);
    }
    case 'milestone_repair_started': {
      if (s.state !== 'orchestrating') return s;
      const m = s.milestones.find((x) => x.id === event.id);
      if (!m || m.state !== 'needs_revision') return s;
      m.state = 'repairing';
      m.workerAttempts += 1;
      s.spawnCount += 1; s.activations += 1;
      s.currentMilestone = m.id;
      return stamp(s);
    }
    case 'final_audit': {
      if (s.state !== 'orchestrating') return s;
      const audit = event.audit;
      if (!audit) return s;
      s.spawnCount += 1; s.activations += 1;
      s.finalAudits.push(audit);
      if (audit.verdict === 'pass') { s.state = 'completed'; return stamp(s); }
      if (s.finalAudits.length >= s.policy.maxFinalAudits) { s.state = 'awaiting_human'; s.humanReason = 'final_audit_budget_exhausted'; return stamp(s); }
      s.state = 'rejected';
      s.humanReason = 'victory_rejected';
      // reopen failed/rejected milestones for another repair round within budget
      for (const m of s.milestones) if (m.state === 'rejected' || m.state === 'needs_revision') m.state = 'needs_revision';
      return stamp(s);
    }
    case 'resume_after_rejection': {
      if (s.state !== 'rejected' && s.state !== 'awaiting_human') return s;
      s.state = 'orchestrating';
      s.humanReason = undefined;
      return stamp(s);
    }
    case 'milestone_retry': {
      // User-only retry (spec §5.8): worker_failed -> re-plan the active milestone;
      // an exhausted rejected milestone in orchestrating -> one more repair round.
      if (s.state === 'awaiting_human' && s.humanReason === 'worker_failed') {
        const target = (event.id && s.milestones.find((x) => x.id === event.id))
          || s.milestones.find((x) => x.id === s.currentMilestone)
          || s.milestones.find((x) => x.state === 'active');
        if (!target) return s;
        target.state = 'planned';
        s.state = 'orchestrating';
        s.humanReason = undefined;
        s.currentMilestone = undefined;
        return stamp(s);
      }
      if (s.state === 'orchestrating') {
        const target = (event.id && s.milestones.find((x) => x.id === event.id && x.state === 'rejected'))
          || s.milestones.find((x) => x.state === 'rejected');
        if (!target) return s;
        target.state = 'needs_revision';
        return stamp(s);
      }
      return s;
    }
    case 'protected_blocked': {
      if (s.state !== 'orchestrating' && s.state !== 'awaiting_human') return s;
      const m = s.milestones.find((x) => x.id === event.milestoneId);
      if (m) m.state = 'rejected';
      s.protectedFailure = { milestoneId: event.milestoneId || null };
      s.protectedViolations = Array.isArray(event.violations) ? event.violations : [];
      s.protectedOk = false;
      s.lastVerdict = 'refuted';
      s.state = 'awaiting_human';
      s.humanReason = 'protected_tests_changed';
      if (s.currentMilestone === event.milestoneId) s.currentMilestone = null;
      return stamp(s);
    }
    case 'protected_recheck_ok': {
      if (s.state !== 'awaiting_human' || s.humanReason !== 'protected_tests_changed') return s;
      const id = s.protectedFailure?.milestoneId;
      const m = id ? s.milestones.find((x) => x.id === id) : undefined;
      if (m) m.state = 'approved';
      s.state = 'orchestrating';
      s.humanReason = undefined;
      s.protectedOk = true;
      s.protectedViolations = [];
      s.protectedFailure = undefined;
      s.lastVerdict = 'unverified';
      return stamp(s);
    }
    case 'human_decision': {
      if (s.state === 'rejected' && event.decision === 'continue') {
        s.state = 'orchestrating';
        s.humanReason = undefined;
        return stamp(s);
      }
      if (s.state !== 'awaiting_human') return s;
      if (event.decision === 'continue' && s.humanReason === 'milestone_gate') {
        // Approve the milestone boundary: mark every approved-but-unconfirmed milestone.
        s.state = 'orchestrating';
        s.humanReason = undefined;
        for (const m of s.milestones) {
          if (m.state === 'approved' && !m.humanApproved) m.humanApproved = true;
        }
        s.awaitingMilestone = undefined;
        return stamp(s);
      }
      if (event.decision === 'abort') { s.state = 'aborted'; s.humanReason = event.reason || 'human_abort'; return stamp(s); }
      if (event.decision === 'continue') { s.state = 'orchestrating'; s.humanReason = undefined; return stamp(s); }
      if (event.decision === 'accept') { s.state = 'completed'; s.humanReason = undefined; s.acceptedByHuman = true; return stamp(s); }
      return s;
    }
    case 'cancel': { s.state = 'aborted'; s.humanReason = 'cancelled'; return stamp(s); }
    default: return s;
  }
}

/** What should happen next for a teamwork run. */
export function teamworkNextAction(s) {
  switch (s.state) {
    case 'requested': return { kind: 'start_interview', skip: s.skipInterview };
    case 'interviewing': return { kind: 'interview_question' };
    case 'awaiting_approval': return { kind: 'approval_gate' };
    case 'approved': return { kind: 'activate', role: 'teamwork_orchestrator', gen: s.generation + 1 };
    case 'orchestrating': {
      if (s.milestones.length === 0) return { kind: 'plan_milestones' };
      const rejected = s.milestones.find((m) => m.state === 'rejected');
      if (rejected) return { kind: 'human_gate', reason: `milestone ${rejected.id} exhausted repairs` };
      // Clean boundary (no milestone mid-flight): succession can happen between milestones/gates.
      const busy = s.milestones.some((m) => ['active', 'repairing', 'in_review', 'needs_revision'].includes(m.state));
      if (!busy && s.milestones.length > 0) {
        if (s.contextPressure) return { kind: 'successor', gen: s.generation + 1, reason: 'context_pressure' };
        if (s.policy.successionAfterSpawns > 0 && s.spawnCount >= s.policy.successionAfterSpawns && (s.pendingChildren || 0) === 0) {
          return { kind: 'successor', gen: s.generation + 1 };
        }
      }
      const active = s.milestones.find((m) => m.state === 'active' || m.state === 'repairing');
      if (active) return { kind: 'await_worker', milestone: active.id };
      const unplanned = s.milestones.find((m) => m.state === 'planned');
      if (unplanned) return { kind: 'activate', role: 'teamwork_worker', milestone: unplanned.id };
      const inReview = s.milestones.find((m) => m.state === 'in_review');
      if (inReview) return { kind: 'await_gates', milestone: inReview.id };
      const needsRevision = s.milestones.find((m) => m.state === 'needs_revision');
      if (needsRevision) return { kind: 'activate', role: 'teamwork_worker', milestone: needsRevision.id, repair: true };
      const allApproved = s.milestones.every((m) => m.state === 'approved');
      if (allApproved && s.milestones.length > 0) {
        return { kind: 'activate', role: 'teamwork_victory_auditor' };
      }
      return { kind: 'none' };
    }
    case 'rejected': return { kind: 'human_gate', reason: 'victory_rejected' };
    case 'awaiting_human': return { kind: 'human_gate', reason: s.humanReason };
    default: return { kind: 'none' };
  }
}

export function teamworkIsTerminal(s) { return ['completed', 'aborted', 'awaiting_human', 'rejected'].includes(s.state); }
