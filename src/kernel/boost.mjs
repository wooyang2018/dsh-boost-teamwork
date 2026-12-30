// Boost state machine (spec §4). Pure: every transition is a function of state + event.
// States: requested -> routed -> round0 -> improving -> verifying -> completed | awaiting_human | aborted
export const BOOST_STATES = [
  'requested', 'routed_solo', 'routed_coder', 'routed_investigator',
  'round0', 'improving', 'verifying', 'completed', 'awaiting_human', 'aborted',
];

export const DEFAULT_BOOST_POLICY = {
  maxImprovementRounds: 1,   // improvement worker passes after round 0
  maxImprovementsCap: 2,     // hard cap the user may configure up to
  maxActivations: 12,        // total child activations budget
  activationBudgetStep: 12,  // additional activations granted by a human "continue"
};

export function createBoostRun({ id, task, sessionId, policy = {} }) {
  return {
    id,
    runVersion: 2,
    mode: 'boost',
    task,
    sessionId,
    policy: { ...DEFAULT_BOOST_POLICY, ...policy },
    state: 'requested',
    route: null,
    round: 0,          // 0 = round0 not done; k = improvement round k
    improvements: 0,
    activations: 0,
    attempts: [],      // { role, round, activationId?, status, summary?, verdict? }
    verdicts: [],      // lead verify verdicts
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
}

function stamp(state) {
  state.updatedAt = Date.now();
  return state;
}

/** A model-facing tools call produced an event; reduce it into the run. Returns the same object. */
export function reduceBoost(state, event) {
  const s = state;
  if (s.state === 'completed' || s.state === 'aborted') return s;
  switch (event.type) {
    case 'route': {
      if (s.state !== 'requested') return s;
      const route = event.route;
      if (!['solo', 'coder', 'investigator'].includes(route)) return s;
      s.route = route;
      s.state = route === 'solo' ? 'routed_solo' : `routed_${route}`;
      return stamp(s);
    }
    case 'round0_done': {
      if (s.state !== 'routed_coder' && s.state !== 'routed_investigator') return s;
      s.activations += 1;
      s.round = 0;
      s.attempts.push({ role: event.role, round: 0, activationId: event.activationId, status: event.status, summary: event.summary });
      if (event.status !== 'completed') { s.state = 'awaiting_human'; s.humanReason = 'round0_failed'; return stamp(s); }
      s.state = 'improving';
      return stamp(s);
    }
    case 'improve_done': {
      if (s.state !== 'improving') return s;
      s.activations += 1;
      s.round += 1;
      s.improvements += 1;
      s.attempts.push({ role: event.role, round: s.round, activationId: event.activationId, status: event.status, summary: event.summary });
      if (event.status !== 'completed') { s.state = 'awaiting_human'; s.humanReason = 'improve_failed'; return stamp(s); }
      s.state = 'verifying';
      return stamp(s);
    }
    case 'lead_verify': {
      if (s.state !== 'verifying') return s;
      const verdict = event.verdict;
      if (!['pass', 'revise', 'reject'].includes(verdict)) return s;
      s.verdicts.push({ round: s.round, verdict, evidence: event.evidence || [], summary: event.summary });
      if (verdict === 'pass') { s.state = 'completed'; return stamp(s); }
      if (verdict === 'reject') { s.state = 'awaiting_human'; s.humanReason = 'lead_rejected'; return stamp(s); }
      // revise: continue with another improvement round when budget allows
      if (s.improvements < Math.min(s.policy.maxImprovementRounds, s.policy.maxImprovementsCap)) {
        // one more improvement pass at the current round index
        s.state = 'improving';
        return stamp(s);
      }
      s.state = 'awaiting_human';
      s.humanReason = 'improvement_budget_exhausted';
      return stamp(s);
    }
    case 'solo_done': {
      if (s.state !== 'routed_solo') return s;
      s.state = 'completed';
      return stamp(s);
    }
    case 'human_resume': {
      if (s.state !== 'awaiting_human') return s;
      if (event.decision === 'continue') {
        if (s.humanReason === 'activation_budget_exhausted') {
          s.policy = { ...s.policy, maxActivations: (s.activations || 0) + (s.policy.activationBudgetStep ?? 12) };
          const first = (s.attempts || []).length === 0;
          s.state = first ? (s.route === 'investigator' ? 'routed_investigator' : 'routed_coder') : 'improving';
        } else if (s.humanReason === 'round0_failed') s.state = s.route === 'investigator' ? 'routed_investigator' : 'routed_coder';
        else if (s.humanReason === 'improve_failed' || s.humanReason === 'lead_rejected' || s.humanReason === 'improvement_budget_exhausted') s.state = 'improving';
        s.humanReason = undefined;
        return stamp(s);
      }
      if (event.decision === 'abort') { s.state = 'aborted'; s.humanReason = event.reason || 'human_abort'; return stamp(s); }
      if (event.decision === 'accept') { s.state = 'completed'; s.humanReason = undefined; s.acceptedByHuman = true; return stamp(s); }
      return s;
    }
    case 'budget_exhausted': {
      if (!['routed_coder', 'routed_investigator', 'improving'].includes(s.state)) return s;
      s.state = 'awaiting_human';
      s.humanReason = 'activation_budget_exhausted';
      return stamp(s);
    }
    case 'cancel': { s.state = 'aborted'; s.humanReason = 'cancelled'; return stamp(s); }
    default: return s;
  }
}

/** What should happen next; the driver turns this into a subagent activation or a lead prompt. */
export function boostNextAction(s) {
  switch (s.state) {
    case 'requested': return { kind: 'triage', hint: 'Choose route: solo | coder | investigator' };
    case 'routed_solo': return { kind: 'lead_solo', hint: 'Answer directly in the main conversation' };
    case 'routed_coder': return { kind: 'activate', role: 'boost_worker_l0', round: 0 };
    case 'routed_investigator': return { kind: 'activate', role: 'boost_investigator_worker', round: 0 };
    case 'improving': return { kind: 'activate', role: s.route === 'investigator' ? 'boost_falsifier_worker' : 'boost_improvement_worker', round: s.round + 1 };
    case 'verifying': return { kind: 'wake_lead', hint: 'Lead verifies the last attempt against the original task' };
    case 'awaiting_human': return { kind: 'human_gate', reason: s.humanReason };
    default: return { kind: 'none' };
  }
}

/** True when no further automatic work is possible without new input. */
export function boostIsTerminal(s) {
  return s.state === 'completed' || s.state === 'aborted' || s.state === 'awaiting_human';
}
