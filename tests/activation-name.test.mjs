import test from 'node:test';
import assert from 'node:assert/strict';
import { activationName } from '../src/host/index.js';

const VALID = /^[a-z][a-z0-9-]{0,31}$/;

test('activationName satisfies the DSH subagent naming rule', () => {
  const cases = [
    ['boost_worker_l0', '0'],
    ['boost_improvement_worker', '1'],
    ['boost_falsifier_worker', '2'],
    ['boost_investigator_worker', '1'],
    ['teamwork_orchestrator', 'plan-successor'],
    ['teamwork_worker', 'implement'],
    ['teamwork_reviewer', 'audit'],
    ['teamwork_challenger', 'audit'],
    ['teamwork_auditor', 'audit'],
    ['teamwork_victory_auditor', 'step'],
  ];
  for (const [role, tag] of cases) {
    const name = activationName(role, tag);
    assert.match(name, VALID, `${role} -> ${name}`);
    assert.ok(name.length <= 32, `${name} is ${name.length} chars`);
    assert.notEqual(name, 'lead');
  }
});

test('activationName is unique per activation so retries never collide', () => {
  const a = activationName('boost_improvement_worker', '1');
  const b = activationName('boost_improvement_worker', '1');
  assert.notEqual(a, b);
  const names = new Set();
  for (let i = 0; i < 20; i++) names.add(activationName('teamwork_worker', 'implement'));
  assert.equal(names.size, 20);
});

test('activationName keeps distinct tags when a fixed nonce is supplied', () => {
  assert.notEqual(activationName('teamwork_orchestrator', 'plan', 'abc123'), activationName('teamwork_orchestrator', 'plan-successor', 'abc123'));
  assert.match(activationName('teamwork_victory_auditor', 'step', 'abc123'), /^victory-auditor-abc123-step$/);
});
