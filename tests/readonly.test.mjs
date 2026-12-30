import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isReadOnlyDispatch, restrictedRoleOf, ROLE_POLICIES, denyToolsForRole, NO_WRITE_TOOLS, NO_EXEC_TOOLS,
} from '../src/host/adapter.js';

test('restricted role detection by role prefix and alias', () => {
  assert.equal(restrictedRoleOf('teamwork_reviewer'), 'teamwork_reviewer');
  assert.equal(restrictedRoleOf('teamwork_reviewer-teamwork-ab12-phase'), 'teamwork_reviewer');
  assert.equal(restrictedRoleOf('boost_falsifier_worker-x'), 'boost_falsifier_worker');
  assert.equal(restrictedRoleOf('teamwork_worker-x'), undefined);
  assert.equal(restrictedRoleOf('teamwork_orchestrator-x'), undefined);
  assert.equal(isReadOnlyDispatch('teamwork_test_writer-x'), true);
  assert.equal(isReadOnlyDispatch('reviewer-abc123-audit'), true);
  assert.equal(isReadOnlyDispatch('challenger-abc123-audit'), true);
  assert.equal(isReadOnlyDispatch('test-writer-abc123-gate'), true);
  assert.equal(isReadOnlyDispatch('falsifier-abc123-2'), true);
  assert.equal(isReadOnlyDispatch('orchestrator-abc123-plan'), false);
  assert.equal(isReadOnlyDispatch('worker-abc123-impl'), false);
  assert.equal(isReadOnlyDispatch(undefined), false);
});

test('verification roles may execute commands but may not write or delegate', () => {
  for (const role of ['teamwork_test_writer', 'teamwork_challenger', 'boost_falsifier_worker']) {
    assert.equal(ROLE_POLICIES[role].exec, true, role);
    const deny = denyToolsForRole(role);
    for (const t of ['write', 'edit', 'apply_patch', 'subagent', 'subagent_fork', 'send_message', 'plugin_manager']) {
      assert.equal(deny.has(t), true, `${role} must deny ${t}`);
    }
    for (const t of NO_EXEC_TOOLS) {
      assert.equal(deny.has(t), false, `${role} must be allowed ${t}`);
    }
  }
});

test('pure review role may not write, execute or delegate', () => {
  const deny = denyToolsForRole('teamwork_reviewer');
  for (const t of ['write', 'edit', 'apply_patch', 'pwsh', 'bash', 'shell', 'terminal_send', 'terminal_open', 'subagent', 'subagent_fork', 'send_message']) {
    assert.equal(deny.has(t), true, t);
  }
  assert.equal(ROLE_POLICIES.teamwork_reviewer.exec, false);
  for (const t of NO_WRITE_TOOLS) assert.equal(deny.has(t), true, t);
  assert.equal(denyToolsForRole('teamwork_worker').size, 0);
  // The removed explorer role no longer has a policy.
  assert.equal(ROLE_POLICIES.teamwork_explorer, undefined);
});

test('spec reviewer is read-only and victory auditor may execute but not write', () => {
  const sr = denyToolsForRole('teamwork_spec_reviewer');
  for (const t of ['write', 'edit', 'apply_patch', 'pwsh', 'bash', 'subagent', 'send_message']) assert.equal(sr.has(t), true, `spec reviewer must deny ${t}`);
  assert.equal(ROLE_POLICIES.teamwork_spec_reviewer.exec, false);
  const va = denyToolsForRole('teamwork_victory_auditor');
  for (const t of ['write', 'edit', 'apply_patch', 'subagent', 'subagent_fork']) assert.equal(va.has(t), true, `victory auditor must deny ${t}`);
  assert.equal(va.has('pwsh'), false);
  assert.equal(ROLE_POLICIES.teamwork_victory_auditor.exec, true);
  assert.equal(restrictedRoleOf('victory-auditor-abcd1234-victory'), 'teamwork_victory_auditor');
  assert.equal(restrictedRoleOf('spec-reviewer-abcd1234-srev'), 'teamwork_spec_reviewer');
});
