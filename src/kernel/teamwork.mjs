// Teamwork state machine. Pure functions; no host imports.
// Phases: requested -> interviewing -> awaiting_approval -> approved (no workers before approval)
//   -> orchestrating(gen k) -> completed | aborted | awaiting_human
export const TEAMWORK_PATHS = ['general', 'focused', 'review', 'proof', 'proof-large'];
export const IMPLEMENTED_PATHS = new Set(['general', 'focused']);
export const INTEGRITY_MODES = ['development', 'demo', 'benchmark'];
export const MILESTONE_STATES = [
  'planned', 'active', 'in_review', 'needs_revision', 'repairing', 'approved', 'rejected',
];

export const DEFAULT_TEAMWORK_POLICY = {
  maxRepairRounds: 32,        // run-level repair budget (official "at most 32 repair iterations")
  repairBudgetStep: 32,       // additional repair rounds granted by a human "continue"
  maxMilestonesPerRun: 12,
  maxActivationsPerRun: 400,  // total child activations across the run
  activationBudgetStep: 100,  // additional activations granted by a human "continue"
  maxContractRetries: 2,      // malformed/missing plan or gate reports before escalating to a human
  maxSpecRounds: 2,           // spec miner drafts before escalating a rejected spec review to a human
  specRoundStep: 2,           // additional spec rounds granted by a human "continue"
  specPhase: 'auto',          // 'auto' (benchmark or multi-milestone) | 'on' | 'off'
  victoryAudit: 'auto',       // 'auto' (benchmark/demo) | 'on' | 'off'
  gateCommandTimeoutMs: 300000, // timeout for host-recorded gate commands
  maxParallel: 4,
  successionAfterSpawns: 32,  // official 2.35 builtin: spawn count >= 32 AND all subagents complete
  maxMilestonesPerGen: 0,     // 0 = only the spawn threshold triggers succession
  artifactMode: 'full',       // 'full' writes the .agents/teamwork bus; 'minimal' keeps only prompt_draft.md (official Reminder)
};

function newMilestone(m) {
  return {
    id: m.id, title: m.title, dependsOn: m.dependsOn || [], ownedFiles: m.ownedFiles,
    state: 'planned', workerAttempts: 0, gateRounds: 0, gates: [],
    contractFailures: 0, invalidGates: [], workerSummary: null,
  };
}

export function createTeamworkRun({ id, goal, sessionId, policy = {}, mode = 'development', path = 'general', artifactMode }) {
  return {
    id,
    runVersion: 2,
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
    planContractFailures: 0,   // missing/invalid plan reports (bounded by policy.maxContractRetries)
    commandEvidenceSeq: 0,     // last issued command evidence id number
    commandEvidence: [],       // host-recorded gate commands: {evidenceId, cmd, exitCode, stdoutSha256, ...}
    specRequired: false,       // spec phase (specMiner -> specReviewer -> re-plan) decided after the first plan
    specApproved: false,
    specRounds: 0,             // spec miner drafts produced
    specReviewedRounds: 0,     // spec reviewer verdicts recorded
    specFindings: [],
    specContractFailures: 0,
    planRevalidated: false,    // plan refreshed against SPEC.md before any worker starts
    victoryRequired: false,    // final zero-trust audit required by policy / integrity mode
    victoryPassed: false,
    victoryRounds: 0,
    victoryContractFailures: 0,
    victoryFindings: [],
    repairRounds: 0,           // run-level repair cycles started (milestone + final tree)
    successorPending: false,   // a successor orchestrator still has to return a plan
    finalGatePassed: false,    // final tree verified by Gate 1/2 after all milestones approved
    finalGateRounds: 0,
    finalGateContractFailures: 0,
    finalGateFailures: [],
    finalRepairPending: false, // final-tree gate failed; a worker repair is required
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
}

function stamp(s) { s.updatedAt = Date.now(); return s; }

/** Parse leading bracket flags from a /teamwork input (spec §3). Returns { flags, body, errors }. */
export function parseTeamworkFlags(raw) {
  const errors = [];
  let rest = String(raw ?? '').trim();
  const flags = { skipInterview: false, mode: undefined, path: undefined, spec: undefined, victory: undefined };
  // bracket flags may appear in any order at the start
  for (;;) {
    const m = /^\[([^\]]+)\]\s*(.*)$/su.exec(rest);
    if (!m) break;
    const token = m[1].trim();
    if (token === 'skip-interview') flags.skipInterview = true;
    else if (token.startsWith('mode=')) flags.mode = token.slice(5);
    else if (token.startsWith('path=')) flags.path = token.slice(5);
    else if (token.startsWith('spec=')) flags.spec = token.slice(5);
    else if (token.startsWith('victory=')) flags.victory = token.slice(8);
    else { errors.push(`unknown flag [${token}]`); break; }
    rest = m[2];
  }
  if (flags.mode !== undefined && !INTEGRITY_MODES.includes(flags.mode)) errors.push(`invalid integrity mode "${flags.mode}"`);
  if (flags.path !== undefined && !TEAMWORK_PATHS.includes(flags.path)) errors.push(`invalid path "${flags.path}"`);
  if (flags.spec !== undefined && !['on', 'off'].includes(flags.spec)) errors.push(`invalid spec flag "${flags.spec}" (use on|off)`);
  if (flags.victory !== undefined && !['on', 'off'].includes(flags.victory)) errors.push(`invalid victory flag "${flags.victory}" (use on|off)`);
  if (flags.path === 'proof' || flags.path === 'proof-large') errors.push(`path "${flags.path}" is not supported yet (supported: general, focused)`);
  return { flags, body: rest.trim(), errors };
}

/** Spec phase is triggered for benchmark runs and multi-milestone plans unless overridden. */
export function needsSpecPhase(s) {
  const mode = s.policy?.specPhase ?? 'auto';
  if (mode === 'on') return true;
  if (mode === 'off') return false;
  return s.integrityMode === 'benchmark' || (Array.isArray(s.milestones) && s.milestones.length > 1);
}

/** Final zero-trust audit is required for demo/benchmark unless overridden. */
export function needsVictoryAudit(s) {
  const mode = s.policy?.victoryAudit ?? 'auto';
  if (mode === 'on') return true;
  if (mode === 'off') return false;
  return s.integrityMode === 'demo' || s.integrityMode === 'benchmark';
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
  // Post-completion delivery actions (explicit user actions) stay allowed on finished runs.
  if (event.type === 'worktree_merged') {
    if (s.state !== 'completed' || !s.worktree || s.worktree.mergedAt) return s;
    s.worktree = {
      ...s.worktree, mergedAt: Date.now(), mergeCommit: event.commit || null,
      mergedInto: event.mergedInto || s.worktree.baseBranch || null,
    };
    return stamp(s);
  }
  if (event.type === 'worktree_cleaned') {
    if (s.state !== 'completed' || !s.worktree || !s.worktree.mergedAt || s.worktree.cleanedAt) return s;
    s.worktree = { ...s.worktree, cleanedAt: Date.now(), branchDeleted: event.branchDeleted !== false };
    return stamp(s);
  }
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
    case 'child_started': {
      s.pendingChildren = (s.pendingChildren || 0) + 1;
      return stamp(s);
    }
    case 'command_evidence': {
      // Host-recorded execution of a gate command. Append-only evidence ledger; the
      // issued evidenceId is cited by gate reports and validated against this ledger.
      s.commandEvidenceSeq = (s.commandEvidenceSeq || 0) + 1;
      s.commandEvidence = Array.isArray(s.commandEvidence) ? s.commandEvidence : [];
      s.commandEvidence.push({
        evidenceId: `ev-${s.commandEvidenceSeq}`,
        cmd: String(event.cmd ?? ''),
        role: event.role || null,
        milestone: event.milestone || null,
        phase: event.phase || null,
        exitCode: Number.isInteger(event.exitCode) ? event.exitCode : null,
        timedOut: event.timedOut === true,
        stdoutSha256: event.stdoutSha256 || null,
        stderrSha256: event.stderrSha256 || null,
        stdoutExcerpt: typeof event.stdoutExcerpt === 'string' ? event.stdoutExcerpt : '',
        stderrExcerpt: typeof event.stderrExcerpt === 'string' ? event.stderrExcerpt : '',
      });
      if (s.commandEvidence.length > 200) s.commandEvidence = s.commandEvidence.slice(-200);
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
    case 'successor_started': {
      if (s.state !== 'orchestrating') return s;
      s.generation += 1;
      s.spawnCount = 0;
      // the successor orchestrator itself counts toward total activations, not the per-generation spawn count
      s.activations += 1;
      s.generationSessionId = event.childId;
      s.successorPending = true;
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
      s.planContractFailures = 0;
      s.milestones = event.milestones.map(newMilestone);
      // Spec phase: decided once the initial plan (and its milestone count) is known.
      s.specRequired = needsSpecPhase(s);
      s.specApproved = !s.specRequired;
      s.planRevalidated = !s.specRequired;
      s.specRounds = 0; s.specReviewedRounds = 0; s.specFindings = [];
      return stamp(s);
    }
    case 'plan_revalidated': {
      // Re-plan against the approved SPEC.md, before any worker has started.
      if (s.state !== 'orchestrating' || !s.specApproved) return s;
      if (!s.milestones.every((m) => m.state === 'planned')) return s;
      const errs = validateMilestones(event.milestones);
      if (errs.length > 0) { s.planErrors = errs; return stamp(s); }
      s.planErrors = undefined;
      s.planContractFailures = 0;
      s.milestones = event.milestones.map(newMilestone);
      s.planRevalidated = true;
      s.spawnCount += 1; s.activations += 1;
      return stamp(s);
    }
    case 'spec_drafted': {
      if (s.state !== 'orchestrating' || !s.specRequired || s.specApproved) return s;
      s.specRounds = Math.max((s.specRounds || 0) + 1, Number.isInteger(event.round) ? event.round : 0);
      s.specContractFailures = 0;
      s.spawnCount += 1; s.activations += 1;
      return stamp(s);
    }
    case 'spec_review_result': {
      if (s.state !== 'orchestrating' || !s.specRequired || s.specApproved) return s;
      if (!['pass', 'revise', 'reject'].includes(event.verdict)) return s;
      s.specReviewedRounds = (s.specReviewedRounds || 0) + 1;
      s.specFindings = Array.isArray(event.findings) ? event.findings : [];
      s.specContractFailures = 0;
      s.spawnCount += 1; s.activations += 1;
      if (event.verdict === 'pass') {
        s.specApproved = true;
        s.specFindings = [];
      } else if ((s.specRounds || 0) >= (s.policy.maxSpecRounds ?? 2)) {
        s.state = 'awaiting_human';
        s.humanReason = 'spec_review_failed';
      }
      return stamp(s);
    }
    case 'spec_invalid': {
      if (s.state !== 'orchestrating' || !s.specRequired || s.specApproved) return s;
      s.specContractFailures = (s.specContractFailures || 0) + 1;
      s.specErrors = Array.isArray(event.errors) ? event.errors : [];
      s.spawnCount += 1; s.activations += 1;
      if (s.specContractFailures > (s.policy.maxContractRetries ?? 2)) {
        s.state = 'awaiting_human';
        s.humanReason = 'spec_contract_failed';
      }
      return stamp(s);
    }
    case 'plan_successor': {
      // Successor orchestrators return the remaining/new milestones. Merge them purely:
      // existing milestones keep their state; new ones are appended as planned.
      if (s.state !== 'orchestrating') return s;
      const existingIds = new Set(s.milestones.map((m) => m.id));
      const incoming = Array.isArray(event.milestones) ? event.milestones : [];
      const fresh = incoming.filter((m) => m && !existingIds.has(m.id));
      const merged = [
        ...s.milestones.map((m) => ({ id: m.id, title: m.title, ownedFiles: m.ownedFiles, dependsOn: m.dependsOn || [] })),
        ...fresh,
      ];
      const errs = validateMilestones(merged);
      if (errs.length > 0) { s.planErrors = errs; return stamp(s); }
      s.planErrors = undefined;
      s.planContractFailures = 0;
      s.successorPending = false;
      for (const m of fresh) s.milestones.push(newMilestone(m));
      return stamp(s);
    }
    case 'plan_invalid': {
      // The orchestrator returned no structured plan or an invalid one. Retry a bounded
      // number of times, then escalate to a human; never treat this as progress.
      if (s.state !== 'approved' && s.state !== 'orchestrating') return s;
      s.planContractFailures = (s.planContractFailures || 0) + 1;
      s.planErrors = Array.isArray(event.errors) ? event.errors : [];
      if (s.planContractFailures > (s.policy.maxContractRetries ?? 2)) {
        s.state = 'awaiting_human';
        s.humanReason = 'plan_contract_failed';
      }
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
      if (typeof event.summary === 'string') m.workerSummary = event.summary.slice(0, 20000);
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
        if ((s.repairRounds || 0) >= (s.policy.maxRepairRounds ?? 32)) {
          m.state = 'rejected';
          s.currentMilestone = m.id;
          s.state = 'awaiting_human';
          s.humanReason = 'repair_budget_exhausted';
        } else {
          m.state = 'needs_revision';
        }
      }
      return stamp(s);
    }
    case 'gate_invalid': {
      // Gate reports were missing/malformed or a gate broke isolation. Retry the gates
      // (no worker repair and no repair-budget consumption), bounded, then escalate.
      if (s.state !== 'orchestrating') return s;
      const failures = Array.isArray(event.failures) ? event.failures : [];
      const m = s.milestones.find((x) => x.id === event.id);
      if (!m) return s;
      m.contractFailures = (m.contractFailures || 0) + 1;
      m.invalidGates = Array.isArray(m.invalidGates) ? m.invalidGates : [];
      m.invalidGates.push({ round: m.gateRounds, failures });
      if (m.invalidGates.length > 20) m.invalidGates = m.invalidGates.slice(-20);
      s.spawnCount += failures.length; s.activations += failures.length;
      if (m.contractFailures > (s.policy.maxContractRetries ?? 2)) {
        m.state = 'rejected';
        s.currentMilestone = m.id;
        s.state = 'awaiting_human';
        s.humanReason = 'gate_contract_failed';
      }
      return stamp(s);
    }
    case 'final_gate_result': {
      if (s.state !== 'orchestrating') return s;
      if (s.milestones.length === 0 || !s.milestones.every((m) => m.state === 'approved')) return s;
      if (!Array.isArray(event.gates) || event.gates.length === 0) return s;
      s.finalGateRounds = (s.finalGateRounds || 0) + 1;
      s.spawnCount += event.gates.length; s.activations += event.gates.length;
      const allPass = event.gates.every((g) => g.verdict === 'pass');
      if (allPass) {
        s.finalGatePassed = true;
        s.finalRepairPending = false;
        s.finalGateFailures = [];
        s.victoryRequired = needsVictoryAudit(s);
        s.victoryPassed = !s.victoryRequired;
        s.victoryFindings = [];
        return stamp(s);
      }
      s.finalGatePassed = false;
      s.victoryPassed = false;
      s.finalGateFailures = event.gates.filter((g) => g.verdict !== 'pass');
      if ((s.repairRounds || 0) >= (s.policy.maxRepairRounds ?? 32)) {
        s.finalRepairPending = true;
        s.state = 'awaiting_human';
        s.humanReason = 'repair_budget_exhausted';
        return stamp(s);
      }
      s.finalRepairPending = true;
      return stamp(s);
    }
    case 'final_gate_invalid': {
      if (s.state !== 'orchestrating') return s;
      const failures = Array.isArray(event.failures) ? event.failures : [];
      s.finalGateContractFailures = (s.finalGateContractFailures || 0) + 1;
      s.finalGateErrors = Array.isArray(event.errors) ? event.errors : [];
      s.spawnCount += failures.length; s.activations += failures.length;
      if (s.finalGateContractFailures > (s.policy.maxContractRetries ?? 2)) {
        s.state = 'awaiting_human';
        s.humanReason = 'final_gate_contract_failed';
      }
      return stamp(s);
    }
    case 'final_repair_started': {
      if (s.state !== 'orchestrating' || !s.finalRepairPending) return s;
      s.repairRounds = (s.repairRounds || 0) + 1;
      s.spawnCount += 1; s.activations += 1;
      s.finalRepairPending = false;
      s.finalGatePassed = false;
      s.victoryPassed = false;
      s.victoryFindings = [];
      s.currentMilestone = 'FINAL';
      return stamp(s);
    }
    case 'victory_audit_result': {
      if (s.state !== 'orchestrating') return s;
      if (s.milestones.length === 0 || !s.milestones.every((m) => m.state === 'approved')) return s;
      if (!s.finalGatePassed || !s.victoryRequired || s.victoryPassed) return s;
      if (!['pass', 'revise', 'reject'].includes(event.verdict)) return s;
      s.victoryRounds = (s.victoryRounds || 0) + 1;
      s.spawnCount += 1; s.activations += 1;
      s.victoryContractFailures = 0;
      if (event.verdict === 'pass') {
        s.victoryPassed = true;
        s.victoryFindings = [];
        return stamp(s);
      }
      s.victoryPassed = false;
      s.victoryFindings = Array.isArray(event.findings) ? event.findings : [];
      s.finalGatePassed = false;
      s.finalRepairPending = true;
      if ((s.repairRounds || 0) >= (s.policy.maxRepairRounds ?? 32)) {
        s.state = 'awaiting_human';
        s.humanReason = 'repair_budget_exhausted';
      }
      return stamp(s);
    }
    case 'victory_audit_invalid': {
      if (s.state !== 'orchestrating') return s;
      if (!s.finalGatePassed || !s.victoryRequired || s.victoryPassed) return s;
      const failures = Array.isArray(event.failures) ? event.failures : [];
      s.victoryContractFailures = (s.victoryContractFailures || 0) + 1;
      s.victoryErrors = Array.isArray(event.errors) ? event.errors : [];
      s.spawnCount += failures.length; s.activations += failures.length;
      if (s.victoryContractFailures > (s.policy.maxContractRetries ?? 2)) {
        s.state = 'awaiting_human';
        s.humanReason = 'victory_audit_contract_failed';
      }
      return stamp(s);
    }
    case 'final_repair_done': {
      if (s.state !== 'orchestrating') return s;
      s.currentMilestone = null;
      return stamp(s);
    }
    case 'milestone_repair_started': {
      if (s.state !== 'orchestrating') return s;
      const m = s.milestones.find((x) => x.id === event.id);
      if (!m || m.state !== 'needs_revision') return s;
      m.state = 'repairing';
      m.workerAttempts += 1;
      s.repairRounds = (s.repairRounds || 0) + 1;
      s.spawnCount += 1; s.activations += 1;
      s.currentMilestone = m.id;
      return stamp(s);
    }
    case 'finalize': {
      // Official General path: Gate 1 (test writer) and Gate 2 (reviewer + challenger)
      // must pass on the final tree after every milestone is approved; no victory auditor.
      if (s.state !== 'orchestrating' || s.milestones.length === 0) return s;
      if (!s.milestones.every((m) => m.state === 'approved')) return s;
      if (!s.finalGatePassed) return s;
      if (s.victoryRequired && !s.victoryPassed) return s;
      s.state = 'completed';
      s.completedAt = Date.now();
      return stamp(s);
    }
    case 'milestone_retry': {
      // User-only retry (spec §5.8): worker_failed -> re-plan the active milestone;
      // an exhausted rejected milestone in orchestrating -> one more repair round.
      if (s.state === 'awaiting_human' && s.humanReason === 'worker_failed') {
        if (s.currentMilestone === 'FINAL') {
          // The final-repair worker failed: retry the final repair (never reopen a milestone).
          s.finalRepairPending = true;
          s.state = 'orchestrating';
          s.humanReason = undefined;
          s.currentMilestone = undefined;
          return stamp(s);
        }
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
    case 'human_decision': {
      if (s.state !== 'awaiting_human') return s;
      if (event.decision === 'abort') { s.state = 'aborted'; s.humanReason = event.reason || 'human_abort'; return stamp(s); }
      if (event.decision === 'continue') {
        const reason = s.humanReason;
        if (reason === 'repair_budget_exhausted') {
          s.policy = { ...s.policy, maxRepairRounds: (s.repairRounds || 0) + (s.policy.repairBudgetStep ?? 32) };
          if (!s.finalRepairPending) {
            const target = s.milestones.find((m) => m.id === s.currentMilestone && m.state === 'rejected')
              || s.milestones.find((m) => m.state === 'rejected');
            if (target) target.state = 'needs_revision';
          }
        } else if (reason === 'activation_budget_exhausted') {
          s.policy = { ...s.policy, maxActivationsPerRun: (s.activations || 0) + (s.policy.activationBudgetStep ?? 100) };
        } else if (reason === 'plan_contract_failed') {
          s.planContractFailures = 0;
          s.planErrors = undefined;
        } else if (reason === 'gate_contract_failed') {
          const m = s.milestones.find((x) => x.id === s.currentMilestone)
            || s.milestones.find((x) => x.state === 'rejected');
          if (m) { m.contractFailures = 0; m.state = 'in_review'; s.currentMilestone = null; }
        } else if (reason === 'final_gate_contract_failed') {
          s.finalGateContractFailures = 0;
        } else if (reason === 'victory_audit_contract_failed') {
          s.victoryContractFailures = 0;
        } else if (reason === 'spec_review_failed') {
          s.policy = { ...s.policy, maxSpecRounds: (s.specRounds || 0) + (s.policy.specRoundStep ?? 2) };
        } else if (reason === 'spec_contract_failed') {
          s.specContractFailures = 0;
        }
        s.state = 'orchestrating';
        s.humanReason = undefined;
        return stamp(s);
      }
      if (event.decision === 'accept') { s.state = 'completed'; s.humanReason = undefined; s.acceptedByHuman = true; return stamp(s); }
      return s;
    }
    case 'budget_exhausted': {
      if (s.state !== 'approved' && s.state !== 'orchestrating') return s;
      s.state = 'awaiting_human';
      s.humanReason = 'activation_budget_exhausted';
      return stamp(s);
    }
    case 'stalled': {
      // Catch-all: the driver found no valid next action in a non-terminal state.
      if (s.state !== 'orchestrating') return s;
      s.state = 'awaiting_human';
      s.humanReason = 'orchestrator_stalled';
      return stamp(s);
    }
    case 'worker_failed': {
      if (s.state !== 'orchestrating') return s;
      s.state = 'awaiting_human';
      s.humanReason = 'worker_failed';
      return stamp(s);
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
    case 'approved': return { kind: 'plan', gen: s.generation + 1 };
    case 'orchestrating': {
      if (s.milestones.length === 0) return { kind: 'plan', gen: s.generation + 1 };
      if (s.successorPending) return { kind: 'plan_successor', gen: s.generation };
      // Spec phase runs after the initial plan and before any worker starts.
      if (s.specRequired && !s.specApproved) {
        if ((s.specRounds || 0) > (s.specReviewedRounds || 0)) return { kind: 'spec_review' };
        return { kind: 'spec_mining', revise: (s.specRounds || 0) > 0, round: (s.specRounds || 0) + 1 };
      }
      if (s.specApproved && !s.planRevalidated && s.milestones.every((m) => m.state === 'planned')) {
        return { kind: 'plan_revalidate' };
      }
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
      const inReview = s.milestones.find((m) => m.state === 'in_review');
      if (inReview) return { kind: 'await_gates', milestone: inReview.id };
      const needsRevision = s.milestones.find((m) => m.state === 'needs_revision');
      if (needsRevision) return { kind: 'activate', role: 'teamwork_worker', milestone: needsRevision.id, repair: true };
      const unplanned = s.milestones.find((m) => m.state === 'planned'
        && (m.dependsOn || []).every((dep) => s.milestones.find((x) => x.id === dep)?.state === 'approved'));
      if (unplanned) return { kind: 'activate', role: 'teamwork_worker', milestone: unplanned.id };
      const allApproved = s.milestones.every((m) => m.state === 'approved');
      if (allApproved && s.milestones.length > 0) {
        if (s.finalRepairPending) return { kind: 'final_repair' };
        if (!s.finalGatePassed) return { kind: 'final_gate' };
        if (s.victoryRequired && !s.victoryPassed) return { kind: 'victory_audit' };
        return { kind: 'finalize' };
      }
      return { kind: 'stalled' };
    }
    case 'awaiting_human': return { kind: 'human_gate', reason: s.humanReason };
    default: return { kind: 'none' };
  }
}

export function teamworkIsTerminal(s) { return ['completed', 'aborted', 'awaiting_human'].includes(s.state); }
