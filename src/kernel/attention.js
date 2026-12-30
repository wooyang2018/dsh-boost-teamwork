// Pure derivation of the user's attention point from a run state (spec §5.10).
// No host imports so kernel tests and the host read model share the same rules.

export function boostAttention(s) {
  if (!s || s.mode !== 'boost' || s.state !== 'awaiting_human') return null;
  const params = { round: s.round ?? 0, improvements: s.improvements ?? 0 };
  const abort = { verb: 'abort', tone: 'danger' };
  const accept = { verb: 'accept', tone: 'default' };
  const cont = { verb: 'continue', tone: 'primary' };
  switch (s.humanReason) {
    case 'round0_failed':
      return { reason: 'boost-round0-failed', params, actions: [cont, abort] };
    case 'improve_failed':
      return { reason: 'boost-improve-failed', params, actions: [cont, accept, abort] };
    case 'lead_rejected':
      return { reason: 'boost-lead-rejected', params, actions: [cont, accept, abort] };
    case 'improvement_budget_exhausted':
      return { reason: 'boost-budget-exhausted', params, actions: [cont, accept, abort] };
    case 'activation_budget_exhausted':
      return { reason: 'boost-activation-budget', params, actions: [cont, abort] };
    default:
      return { reason: 'boost-awaiting-human', params: { ...params, humanReason: String(s.humanReason || '') }, actions: [abort] };
  }
}

export function teamworkAttention(s) {
  if (!s || s.mode !== 'teamwork') return null;
  const abort = { verb: 'abort', tone: 'danger' };
  const cont = { verb: 'continue', tone: 'primary' };
  if (s.state === 'awaiting_approval') {
    return {
      reason: 'teamwork-draft-approval',
      params: { promptDraftHash: s.promptDraftHash || '' },
      actions: [{ verb: 'approve', tone: 'primary' }],
    };
  }
  if (s.state === 'awaiting_human') {
    switch (s.humanReason) {
      case 'worker_failed': {
        const m = s.milestones?.find((x) => x.id === s.currentMilestone)
          || s.milestones?.find((x) => x.state === 'active');
        return {
          reason: 'teamwork-worker-failed',
          params: { milestoneId: m?.id || '', title: m?.title || '' },
          actions: [{ verb: 'retryMilestone', tone: 'primary' }, abort],
        };
      }
      case 'repair_budget_exhausted':
        return {
          reason: 'teamwork-repair-budget',
          params: { repairRounds: s.repairRounds || 0, maxRepairRounds: s.policy?.maxRepairRounds ?? 32 },
          actions: [cont, abort],
        };
      case 'activation_budget_exhausted':
        return {
          reason: 'teamwork-activation-budget',
          params: { activations: s.activations || 0, maxActivations: s.policy?.maxActivationsPerRun ?? 400 },
          actions: [cont, abort],
        };
      case 'plan_contract_failed':
      case 'gate_contract_failed':
      case 'final_gate_contract_failed':
      case 'spec_contract_failed':
      case 'victory_audit_contract_failed':
        return {
          reason: 'teamwork-contract-failed',
          params: { humanReason: s.humanReason },
          actions: [cont, abort],
        };
      case 'spec_review_failed':
        return {
          reason: 'teamwork-spec-failed',
          params: { specRounds: s.specRounds || 0, maxSpecRounds: s.policy?.maxSpecRounds ?? 2 },
          actions: [cont, abort],
        };
      default:
        return {
          reason: 'teamwork-awaiting-human',
          params: { humanReason: String(s.humanReason || '') },
          actions: [abort],
        };
    }
  }
  if (s.state === 'completed' && s.worktree?.path && !s.worktree.cleanedAt) {
    const params = { branch: s.worktree.branch || '', baseBranch: s.worktree.baseBranch || '' };
    if (!s.worktree.mergedAt) {
      return { reason: 'teamwork-worktree-merge', params, actions: [{ verb: 'mergeWorktree', tone: 'primary' }] };
    }
    return { reason: 'teamwork-worktree-cleanup', params, actions: [{ verb: 'cleanupWorktree', tone: 'primary' }] };
  }
  if (s.state === 'orchestrating') {
    const rejected = s.milestones?.find((m) => m.state === 'rejected');
    if (rejected) {
      return {
        reason: 'teamwork-milestone-rejected',
        params: { milestoneId: rejected.id, title: rejected.title, attempts: rejected.workerAttempts },
        actions: [{ verb: 'retryMilestone', tone: 'primary' }, abort],
      };
    }
    return null;
  }
  return null;
}

export function attentionOf(s) {
  if (!s) return null;
  return s.mode === 'boost' ? boostAttention(s) : teamworkAttention(s);
}
