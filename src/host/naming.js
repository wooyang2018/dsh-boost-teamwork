// DSH subagent naming helpers shared by the host entry and the auto runner.
// DSH child names are 1-32 chars of lower-case letters, digits and hyphens,
// start with a letter, never "lead", and are unique per parent.

const ROLE_ALIAS = {
  boost_worker_l0: 'worker',
  boost_improvement_worker: 'improver',
  boost_falsifier_worker: 'falsifier',
  boost_investigator_worker: 'investigator',
  teamwork_orchestrator: 'orchestrator',
  teamwork_worker: 'worker',
  teamwork_reviewer: 'reviewer',
  teamwork_challenger: 'challenger',
  teamwork_test_writer: 'test-writer',
  teamwork_spec_miner: 'spec-miner',
  teamwork_spec_reviewer: 'spec-reviewer',
  teamwork_victory_auditor: 'victory-auditor',
};
const PHASE_ALIAS = {
  plan: 'plan', implement: 'impl', repair: 'repair', handoff: 'handoff', 'plan-successor': 'succ',
  replan: 'replan', spec: 'spec', 'spec-revise': 'sprev', 'spec-review': 'srev',
  final: 'final', final_repair: 'frepair', victory_audit: 'victory',
};

let nonceCounter = 0;
export function freshNonce() {
  nonceCounter = (nonceCounter + 1) % 46656;
  const time = Date.now().toString(36).slice(-4);
  const seq = nonceCounter.toString(36).padStart(3, '0');
  const salt = Math.random().toString(36).slice(2, 3);
  return (time + seq + salt).toLowerCase();
}

export function activationName(role, tag = '', nonce = freshNonce()) {
  const alias = ROLE_ALIAS[role] || String(role).replace(/_/g, '-');
  const tagShort = PHASE_ALIAS[tag] || String(tag).replace(/[^a-z0-9]/gi, '').toLowerCase().slice(0, 6);
  const n = String(nonce).replace(/[^a-z0-9]/gi, '').toLowerCase().slice(0, 8) || freshNonce();
  let name = [alias, n, tagShort].filter(Boolean).join('-');
  name = name.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/-+/g, '-').replace(/^-+|-+$/g, '');
  if (!/^[a-z]/.test(name)) name = `bt-${name}`;
  if (name === 'lead') name = 'bt-lead';
  if (name.length > 32) name = name.slice(0, 32).replace(/-+$/g, '');
  return name;
}
