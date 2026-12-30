// Unit checks for the deterministic Teamwork merge/cleanup acceptance scenario
// helpers and definition. The real-DSH/browser/Git layer is exercised by
// `node tools/acceptance/run.mjs --scenario teamwork-merge-cleanup`.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CLEANUP_BUTTON,
  DIRTY_REFUSAL_MESSAGE,
  MERGE_BUTTON,
  RUN_GOALS,
  UNMERGED_REFUSAL_MESSAGE,
  branchRef,
  isCleanupButtonLabel,
  isMergeButtonLabel,
  parseWorktreeList,
  waitFor,
} from '../tools/acceptance/support/teamwork-merge-flow.mjs';
import scenario from '../tools/acceptance/scenarios/teamwork-merge-cleanup.mjs';

test('scenario definition declares the deterministic layer, no model and real DSH requirement', () => {
  assert.equal(scenario.id, 'teamwork-merge-cleanup');
  assert.equal(scenario.layer, 'deterministic');
  assert.equal(scenario.model.kind, 'none');
  assert.equal(scenario.requires.dsh, true);
  assert.equal(typeof scenario.run, 'function');
});

test('run goals are distinct and usable as UI title anchors', () => {
  const goals = Object.values(RUN_GOALS);
  assert.equal(new Set(goals).size, goals.length);
  for (const goal of goals) assert.match(goal, /^ACCEPTANCE-[A-Z-]+$/u);
});

test('merge and cleanup labels are recognized in both supported locales only', () => {
  assert.equal(isMergeButtonLabel('合并到基线分支'), true);
  assert.equal(isMergeButtonLabel('Merge into base branch'), true);
  assert.equal(isMergeButtonLabel('清理工作树与分支'), false);
  assert.equal(isMergeButtonLabel('Merge into base branch now'), false);
  assert.equal(isCleanupButtonLabel('清理工作树与分支'), true);
  assert.equal(isCleanupButtonLabel('Clean up worktree & branch'), true);
  assert.equal(isCleanupButtonLabel('合并到基线分支'), false);
  assert.equal(isCleanupButtonLabel('Details'), false);
  assert.ok(MERGE_BUTTON instanceof RegExp);
  assert.ok(CLEANUP_BUTTON instanceof RegExp);
});

test('refusal message patterns match the product worktree guard wording', () => {
  assert.equal(DIRTY_REFUSAL_MESSAGE.test('worktree has uncommitted or untracked files; refusing to remove it'), true);
  assert.equal(UNMERGED_REFUSAL_MESSAGE.test('branch teamwork/abc is not merged into main; refusing cleanup'), true);
  assert.equal(UNMERGED_REFUSAL_MESSAGE.test('branch teamwork/abc is not merged into main; refusing cleanup later'), true);
  assert.equal(DIRTY_REFUSAL_MESSAGE.test('branch teamwork/abc is not merged into main; refusing cleanup'), false);
});

test('parseWorktreeList separates main, linked, detached and bare entries', () => {
  const porcelain = [
    'worktree /repo/main',
    'HEAD aaaa',
    'branch refs/heads/main',
    '',
    'worktree /repo/worktrees/teamwork-1',
    'HEAD bbbb',
    'branch refs/heads/teamwork/1',
    '',
    'worktree /repo/worktrees/detached',
    'HEAD cccc',
    'detached',
    '',
  ].join('\n');
  assert.deepEqual(parseWorktreeList(porcelain), [
    { path: '/repo/main', head: 'aaaa', branch: 'refs/heads/main', detached: false, bare: false },
    { path: '/repo/worktrees/teamwork-1', head: 'bbbb', branch: 'refs/heads/teamwork/1', detached: false, bare: false },
    { path: '/repo/worktrees/detached', head: 'cccc', branch: null, detached: true, bare: false },
  ]);
  assert.deepEqual(parseWorktreeList('worktree /repo/bare\nbare\n'), [
    { path: '/repo/bare', head: null, branch: null, detached: false, bare: true },
  ]);
  assert.deepEqual(parseWorktreeList(''), []);
});

test('branchRef keeps the full refs/heads namespace', () => {
  assert.equal(branchRef('teamwork/abc'), 'refs/heads/teamwork/abc');
  assert.equal(branchRef('main'), 'refs/heads/main');
});

test('waitFor resolves with the first accepted value and times out with a stable code', async () => {
  let calls = 0;
  const value = await waitFor(() => ++calls, count => count === 3, { timeoutMs: 1000, intervalMs: 1, label: 'third poll' });
  assert.equal(value, 3);
  assert.equal(calls, 3);
  await assert.rejects(
    waitFor(() => false, () => false, { timeoutMs: 20, intervalMs: 5, label: 'never' }),
    error => error.code === 'ACCEPTANCE_WAIT_TIMEOUT' && /never/.test(error.message),
  );
});
