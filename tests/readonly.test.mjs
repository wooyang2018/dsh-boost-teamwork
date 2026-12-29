import test from 'node:test';
import assert from 'node:assert/strict';
import { isReadOnlyDispatch, READ_ONLY_ROLES, READ_ONLY_DENY_TOOLS } from '../src/host/adapter.js';

test('read-only dispatch detection by role prefix', () => {
  assert.equal(isReadOnlyDispatch('teamwork_reviewer'), true);
  assert.equal(isReadOnlyDispatch('teamwork_reviewer-teamwork-ab12-phase'), true);
  assert.equal(isReadOnlyDispatch('teamwork_explorer-abc'), true);
  assert.equal(isReadOnlyDispatch('boost_falsifier_worker-x'), true);
  assert.equal(isReadOnlyDispatch('teamwork_worker-x'), false);
  assert.equal(isReadOnlyDispatch('teamwork_orchestrator-x'), false);
  assert.equal(isReadOnlyDispatch('boost_improvement_worker-x'), false);
  assert.equal(isReadOnlyDispatch(undefined), false);
});

test('read-only dispatch detection by activation-name alias', () => {
  assert.equal(isReadOnlyDispatch('reviewer-abc123-audit'), true);
  assert.equal(isReadOnlyDispatch('challenger-abc123-audit'), true);
  assert.equal(isReadOnlyDispatch('auditor-abc123-audit'), true);
  assert.equal(isReadOnlyDispatch('victory-auditor-abc123-step'), true);
  assert.equal(isReadOnlyDispatch('explorer-abc123-impl'), true);
  assert.equal(isReadOnlyDispatch('falsifier-abc123-2'), true);
  assert.equal(isReadOnlyDispatch('orchestrator-abc123-plan'), false);
  assert.equal(isReadOnlyDispatch('worker-abc123-impl'), false);
  assert.equal(isReadOnlyDispatch('improver-abc123-1'), false);
  assert.equal(isReadOnlyDispatch('investigator-abc123-1'), false);
});

test('read-only deny set covers write, exec and delegation tools', () => {
  for (const t of ['write', 'edit', 'apply_patch', 'pwsh', 'bash', 'subagent', 'subagent_fork', 'send_message', 'plugin_manager']) {
    assert.equal(READ_ONLY_DENY_TOOLS.has(t), true, t);
  }
  for (const r of ['teamwork_explorer', 'teamwork_reviewer', 'teamwork_challenger', 'teamwork_auditor', 'teamwork_victory_auditor', 'boost_falsifier_worker']) {
    assert.equal(READ_ONLY_ROLES.has(r), true, r);
  }
});
