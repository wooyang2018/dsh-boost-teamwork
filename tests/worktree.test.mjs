import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createTeamworkWorktree, teamworkBranchName, mergeWorktree, cleanupWorktree } from '../src/host/worktree.js';
import { Orchestrator } from '../src/host/engine.js';

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'bt-wt-')); }

function makeGitRepo() {
  const src = tmpDir();
  fs.writeFileSync(path.join(src, 'a.txt'), 'original', 'utf8');
  fs.mkdirSync(path.join(src, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(src, 'tests', 'a.test.js'), 'assert(true)', 'utf8');
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: src });
  execFileSync('git', ['config', 'user.name', 't'], { cwd: src });
  execFileSync('git', ['config', 'user.email', 't@t'], { cwd: src });
  execFileSync('git', ['add', '-A'], { cwd: src });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init'], { cwd: src });
  return src;
}

test('worktree: creates an isolated checkout on a new branch; source untouched; artifacts excluded', () => {
  const src = makeGitRepo();
  const pool = tmpDir();
  const wt = createTeamworkWorktree({ repositoryRoot: src, runId: 'teamwork-ab12cd34', poolRoot: pool });
  assert.equal(wt.branch, 'teamwork/ab12cd34');
  assert.equal(fs.realpathSync.native(wt.repositoryRoot).toLowerCase(), fs.realpathSync.native(src).toLowerCase());
  assert.equal(wt.path, path.join(pool, 'teamwork-ab12cd34'));
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: src, encoding: 'utf8' }).trim();
  assert.equal(wt.baseCommit, head);
  // worktree is a real checkout of the same commit
  assert.equal(fs.readFileSync(path.join(wt.path, 'a.txt'), 'utf8'), 'original');
  assert.equal(execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: wt.path, encoding: 'utf8' }).trim(), 'teamwork/ab12cd34');
  // editing the worktree never touches the source checkout
  fs.writeFileSync(path.join(wt.path, 'a.txt'), 'changed');
  assert.equal(fs.readFileSync(path.join(src, 'a.txt'), 'utf8'), 'original');
  assert.match(execFileSync('git', ['status', '--short'], { cwd: wt.path, encoding: 'utf8' }), /M a\.txt/);
  assert.equal(execFileSync('git', ['status', '--short'], { cwd: src, encoding: 'utf8' }).trim(), '');
  // artifact bus lives in the worktree but is excluded from git status
  assert.ok(fs.existsSync(wt.dirs.tw));
  fs.writeFileSync(path.join(wt.dirs.tw, 'ORIGINAL_REQUEST.md'), '# req');
  const status = execFileSync('git', ['status', '--short'], { cwd: wt.path, encoding: 'utf8' });
  assert.ok(!status.includes('.agents'), `git status should not show .agents/teamwork: ${status}`);
  assert.equal(wt.baseBranch, 'main');
});

function gitCommit(cwd, message) {
  execFileSync('git', ['add', '-A'], { cwd });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', message], { cwd });
}

test('worktree: explicit merge into the base branch then safe cleanup', () => {
  const src = makeGitRepo();
  const wt = createTeamworkWorktree({ repositoryRoot: src, runId: 'teamwork-merge001', poolRoot: tmpDir() });
  fs.writeFileSync(path.join(wt.path, 'a.txt'), 'from-worktree');
  gitCommit(wt.path, 'worktree change');
  const merged = mergeWorktree({ worktree: wt });
  assert.equal(merged.ok, true, JSON.stringify(merged));
  assert.equal(merged.mergedInto, 'main');
  assert.equal(fs.readFileSync(path.join(src, 'a.txt'), 'utf8'), 'from-worktree');
  // cleanup is refused until the merge is recorded
  assert.equal(cleanupWorktree({ worktree: wt }).code, 'not-merged');
  const recorded = { worktree: { ...wt, mergedAt: Date.now(), mergedInto: 'main', mergeCommit: merged.commit } };
  const cleaned = cleanupWorktree(recorded);
  assert.equal(cleaned.ok, true, JSON.stringify(cleaned));
  assert.equal(cleaned.branchDeleted, true);
  assert.equal(fs.existsSync(wt.path), false);
  assert.throws(() => execFileSync('git', ['show-ref', '--verify', '--quiet', `refs/heads/${wt.branch}`], { cwd: src }));
});

test('worktree: merge refuses dirty source, wrong branch and conflicts (conflict is aborted)', () => {
  // dirty source
  let src = makeGitRepo();
  let wt = createTeamworkWorktree({ repositoryRoot: src, runId: 'teamwork-dirty01', poolRoot: tmpDir() });
  fs.writeFileSync(path.join(wt.path, 'a.txt'), 'wt');
  gitCommit(wt.path, 'wt change');
  fs.writeFileSync(path.join(src, 'a.txt'), 'uncommitted');
  assert.equal(mergeWorktree({ worktree: wt }).code, 'repo-dirty');
  // wrong current branch
  execFileSync('git', ['checkout', '-q', '--', 'a.txt'], { cwd: src });
  execFileSync('git', ['checkout', '-q', '-b', 'other'], { cwd: src });
  assert.equal(mergeWorktree({ worktree: wt }).code, 'branch-mismatch');
  execFileSync('git', ['checkout', '-q', 'main'], { cwd: src });
  // conflict: main changes the same file, merge is aborted
  fs.writeFileSync(path.join(src, 'a.txt'), 'main change');
  gitCommit(src, 'main change');
  const conflict = mergeWorktree({ worktree: wt });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, 'merge-conflict');
  assert.ok(conflict.conflicts.includes('a.txt'), `expected a.txt in conflicts: ${JSON.stringify(conflict)}`);
  assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: src, encoding: 'utf8' }).trim(), '', 'merge aborted, source clean');
  // cleanup refuses a dirty worktree even after merge
  src = makeGitRepo();
  wt = createTeamworkWorktree({ repositoryRoot: src, runId: 'teamwork-dirty02', poolRoot: tmpDir() });
  fs.writeFileSync(path.join(wt.path, 'a.txt'), 'wt');
  gitCommit(wt.path, 'wt change');
  const merged = mergeWorktree({ worktree: wt });
  assert.equal(merged.ok, true);
  fs.writeFileSync(path.join(wt.path, 'scratch.txt'), 'untracked');
  const dirtyClean = cleanupWorktree({ worktree: { ...wt, mergedAt: Date.now(), mergedInto: 'main' } });
  assert.equal(dirtyClean.ok, false);
  assert.equal(dirtyClean.code, 'worktree-dirty');
});

test('worktree: non-Git source fails — there is no copy fallback', () => {
  const plain = tmpDir();
  fs.writeFileSync(path.join(plain, 'x.js'), '1');
  assert.throws(() => createTeamworkWorktree({ repositoryRoot: plain, runId: 'teamwork-1', poolRoot: tmpDir() }), /not a Git repository/);
  assert.equal(fs.readdirSync(plain).join(','), 'x.js');
});

test('worktree: a Git repository with no commit fails', () => {
  const src = tmpDir();
  execFileSync('git', ['init', '-q'], { cwd: src });
  assert.throws(() => createTeamworkWorktree({ repositoryRoot: src, runId: 'teamwork-2', poolRoot: tmpDir() }), /no commit/);
});

test('worktree: the same run never reuses or overwrites an existing worktree', () => {
  const src = makeGitRepo();
  const pool = tmpDir();
  createTeamworkWorktree({ repositoryRoot: src, runId: 'teamwork-dup', poolRoot: pool });
  assert.throws(() => createTeamworkWorktree({ repositoryRoot: src, runId: 'teamwork-dup', poolRoot: pool }), /already exists/);
  assert.throws(() => createTeamworkWorktree({ repositoryRoot: src, runId: 'teamwork-dup', poolRoot: tmpDir() }), /branch already exists/);
});

test('worktree: branch name is derived from the run id', () => {
  assert.equal(teamworkBranchName('teamwork-1b8cc192'), 'teamwork/1b8cc192');
  assert.equal(teamworkBranchName('teamwork-bad id'), 'teamwork/bad-id');
});

test('engine: worktree recorded at approve and survives recovery', () => {
  const dir = tmpDir();
  const o = new Orchestrator({ stateDir: dir });
  const run = o.startTeamwork({ goal: 'g', sessionId: 'sess' });
  o.transition(run.id, { type: 'start' });
  o.transition(run.id, { type: 'draft_ready', promptDraft: '# spec' });
  assert.equal(o.get(run.id).state, 'awaiting_approval');
  // not allowed before approval
  o.transition(run.id, { type: 'worktree_ready', worktree: { path: tmpDir(), branch: 'x' } });
  assert.equal(o.get(run.id).worktree, null);
  // fake worktree checkout
  const wtRoot = tmpDir();
  const wt = { path: wtRoot, branch: 'teamwork/abc', baseCommit: 'deadbeef', repositoryRoot: wtRoot };
  o.transition(run.id, { type: 'approve', promptDraft: '# spec', worktree: wt });
  const s = o.get(run.id);
  assert.equal(s.worktree.branch, 'teamwork/abc');
  assert.equal(o.status(run.id).detail.worktree.path, wtRoot);
  // restart recovery replays the worktree from the journal
  const o2 = new Orchestrator({ stateDir: dir });
  o2.recoverAll();
  const r = o2.get(run.id);
  assert.equal(r.worktree.path, wtRoot);
  assert.equal(o2.journals.get(run.id).verify(), true);
});

test('engine: worktree_ready after [skip-interview] approval records the worktree', () => {
  const dir = tmpDir();
  const o = new Orchestrator({ stateDir: dir });
  const run = o.startTeamwork({ goal: 'g', sessionId: 'sess', skipInterview: true });
  o.transition(run.id, { type: 'start', skipInterview: true });
  assert.equal(o.get(run.id).state, 'approved');
  const wtRoot = tmpDir();
  o.transition(run.id, { type: 'worktree_ready', worktree: { path: wtRoot, branch: 'teamwork/skip' } });
  const s = o.get(run.id);
  assert.equal(s.worktree.branch, 'teamwork/skip');
});
