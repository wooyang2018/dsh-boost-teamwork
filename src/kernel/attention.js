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
    default:
      return { reason: 'boost-awaiting-human', params: { ...params, humanReason: String(s.humanReason || '') }, actions: [abort] };
  }
}

export function teamworkAttention(s) {
  if (!s || s.mode !== 'teamwork') return null;
  const abort = { verb: 'abort', tone: 'danger' };
  if (s.state === 'awaiting_approval') {
    return {
      reason: 'teamwork-draft-approval',
      params: { promptDraftHash: s.promptDraftHash || '' },
      actions: [{ verb: 'approve', tone: 'primary' }],
    };
  }
  if (s.state === 'awaiting_human') {
    switch (s.humanReason) {
      case 'milestone_gate':
        return {
          reason: 'teamwork-milestone-gate',
          params: { milestoneId: s.awaitingMilestone || '' },
          actions: [{ verb: 'continue', tone: 'primary' }, abort],
        };
      case 'worker_failed': {
        const m = s.milestones?.find((x) => x.id === s.currentMilestone)
          || s.milestones?.find((x) => x.state === 'active');
        return {
          reason: 'teamwork-worker-failed',
          params: { milestoneId: m?.id || '', title: m?.title || '' },
          actions: [{ verb: 'retryMilestone', tone: 'primary' }, abort],
        };
      }
      case 'protected_tests_changed':
        return {
          reason: 'teamwork-protected-tests-changed',
          params: {
            milestoneId: s.protectedFailure?.milestoneId || '',
            violations: Array.isArray(s.protectedViolations) ? s.protectedViolations.length : 0,
          },
          actions: [{ verb: 'recheckProtected', tone: 'primary' }, abort],
        };
      case 'final_audit_budget_exhausted':
        return {
          reason: 'teamwork-final-audit-budget-exhausted',
          params: { audits: (s.finalAudits || []).length },
          actions: [{ verb: 'continue', tone: 'primary' }, { verb: 'accept', tone: 'default' }, abort],
        };
      default:
        return {
          reason: 'teamwork-awaiting-human',
          params: { humanReason: String(s.humanReason || '') },
          actions: [abort],
        };
    }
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
  if (s.state === 'rejected') {
    return {
      reason: 'teamwork-victory-rejected',
      params: { audits: (s.finalAudits || []).length },
      actions: [{ verb: 'continue', tone: 'primary' }, abort],
    };
  }
  return null;
}

export function attentionOf(s) {
  if (!s) return null;
  return s.mode === 'boost' ? boostAttention(s) : teamworkAttention(s);
}
