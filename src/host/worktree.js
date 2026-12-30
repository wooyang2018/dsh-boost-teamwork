// Teamwork isolation: Git worktree only. Each Teamwork run gets its own branch and
// checkout created with `git worktree add`; there is no directory-copy fallback.
// The source repository must be a Git repository with at least one commit.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { ensureArtifactDirs } from './workspace.js';

const ARTIFACT_EXCLUDE = '.agents/teamwork/';

function git(cwd, args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  return {
    ok: r.status === 0,
    status: r.status,
    out: (r.stdout || '').trim(),
    err: (r.stderr || '').trim(),
    error: r.error,
  };
}

function firstLine(text) {
  return String(text || '').split(/\r?\n/).map((x) => x.trim()).find(Boolean) || '';
}

/**
 * Fingerprint of the tracked working-tree state (HEAD + tracked status + diff).
 * Untracked build/test artifacts are ignored. Two equal fingerprints mean no
 * tracked file changed; used to prove verification roles did not edit the tree.
 * Returns undefined when the directory is not a usable Git worktree.
 */
export function snapshotWorktreeFingerprint(cwd) {
  if (!cwd) return undefined;
  const head = git(cwd, ['rev-parse', 'HEAD']);
  const status = git(cwd, ['status', '--porcelain=v1', '--untracked-files=no']);
  const diff = git(cwd, ['diff', 'HEAD']);
  if (!head.ok || !status.ok || !diff.ok) return undefined;
  return createHash('sha256').update(`${head.out}\n${status.out}\n${diff.out}`).digest('hex');
}

/** Branch name for a Teamwork run: `teamwork/<short run id>`. */
export function teamworkBranchName(runId) {
  const short = String(runId || '').replace(/^teamwork-/, '').replace(/[^A-Za-z0-9._-]+/g, '-');
  return `teamwork/${short || 'run'}`;
}

/**
 * Create a Git worktree for a Teamwork run (default pool: <repo parent>/.teamwork-worktrees).
 *
 * @param {{ repositoryRoot: string, runId: string, poolRoot?: string }} options
 * @returns {{ path: string, branch: string, baseCommit: string, repositoryRoot: string, tw: string, dirs: object }}
 * @throws when the source is not a Git repository, has no commit, or the branch/path exists.
 *   Failures leave the run without isolation; callers must not fall back to a shared workspace or a copy.
 */
export function createTeamworkWorktree({ repositoryRoot, runId, poolRoot }) {
  if (!repositoryRoot) throw new Error('a source Git repository is required');
  const top = git(repositoryRoot, ['rev-parse', '--show-toplevel']);
  if (!top.ok || !top.out) {
    throw new Error(`source is not a Git repository: ${repositoryRoot}${top.err ? ` (${firstLine(top.err)})` : ''}`);
  }
  const repoRoot = top.out;
  const head = git(repoRoot, ['rev-parse', '--verify', 'HEAD^{commit}']);
  if (!head.ok) throw new Error(`Git repository has no commit to branch from: ${repoRoot}`);
  const baseCommit = head.out.trim();
  const headRef = git(repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const baseBranch = headRef.ok && headRef.out && headRef.out !== 'HEAD' ? headRef.out : null;
  const pool = path.resolve(poolRoot || path.join(path.dirname(repoRoot), '.teamwork-worktrees'));
  fs.mkdirSync(pool, { recursive: true });
  const id = String(runId).replace(/[^A-Za-z0-9._-]+/g, '-');
  const branch = teamworkBranchName(runId);
  const dir = path.join(pool, id);
  if (fs.existsSync(dir)) throw new Error(`worktree directory already exists: ${dir}`);
  const exists = git(repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]);
  if (exists.ok) throw new Error(`worktree branch already exists: ${branch}`);
  const add = git(repoRoot, ['worktree', 'add', '-b', branch, dir, baseCommit]);
  if (!add.ok) throw new Error(`git worktree add failed: ${firstLine(add.err) || `exit ${add.status}`}`);
  // Coordination artifacts live on disk but never in the branch; exclude them locally.
  const dirs = ensureArtifactDirs(dir);
  const common = git(dir, ['rev-parse', '--git-common-dir']);
  const commonDir = common.ok && common.out ? path.resolve(dir, common.out) : undefined;
  if (commonDir) {
    const infoDir = path.join(commonDir, 'info');
    if (fs.existsSync(infoDir)) {
      const exclude = path.join(infoDir, 'exclude');
      const cur = fs.existsSync(exclude) ? fs.readFileSync(exclude, 'utf8') : '';
      if (!cur.split(/\r?\n/).includes(ARTIFACT_EXCLUDE)) {
        fs.appendFileSync(exclude, (cur && !cur.endsWith('\n') ? '\n' : '') + ARTIFACT_EXCLUDE + '\n', 'utf8');
      }
    }
  }
  return { path: dir, branch, baseCommit, baseBranch, repositoryRoot: repoRoot, tw: dirs.tw, dirs };
}

/**
 * Merge the run's worktree branch into its base branch in the source repository.
 * Explicit user action only: refuses on dirty repo or branch mismatch, aborts conflicts,
 * and never pushes. Returns { ok, commit?, mergedInto?, code?, message?, conflicts? }.
 */
export function mergeWorktree(run) {
  const wt = run?.worktree;
  if (!wt?.path) return { ok: false, code: 'no-worktree', message: 'run has no worktree' };
  if (wt.mergedAt) return { ok: false, code: 'already-merged', message: 'worktree branch was already merged' };
  const repo = wt.repositoryRoot;
  if (!repo) return { ok: false, code: 'no-repository', message: 'worktree has no recorded source repository' };
  const baseBranch = wt.baseBranch;
  if (!baseBranch) return { ok: false, code: 'no-base-branch', message: 'worktree has no recorded base branch (created from a detached HEAD); merge manually' };
  const cur = git(repo, ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (!cur.ok) return { ok: false, code: 'repo-error', message: `cannot read source repository HEAD: ${firstLine(cur.err)}` };
  if (cur.out !== baseBranch) return { ok: false, code: 'branch-mismatch', message: `source repository is on "${cur.out}", expected base branch "${baseBranch}"` };
  const st = git(repo, ['status', '--porcelain']);
  if (!st.ok) return { ok: false, code: 'repo-error', message: `cannot read source repository status: ${firstLine(st.err)}` };
  if (st.out) return { ok: false, code: 'repo-dirty', message: 'source repository has uncommitted or untracked changes; commit or stash them before merging' };
  const m = git(repo, ['merge', '--no-edit', wt.branch]);
  if (!m.ok) {
    let conflicts = git(repo, ['diff', '--name-only', '--diff-filter=U']).out.split(/\r?\n/).filter(Boolean);
    if (!conflicts.length) {
      // Some Git versions report an unmerged index without listing it through
      // `git diff`; `ls-files --unmerged` still names every conflicted path.
      const unmerged = git(repo, ['ls-files', '--unmerged']).out.split(/\r?\n/)
        .filter(Boolean)
        .map((line) => line.split('\t').slice(-1)[0]);
      conflicts = [...new Set(unmerged)];
    }
    const reason = firstLine(m.err) || firstLine(m.out);
    git(repo, ['merge', '--abort']);
    return {
      ok: false, code: 'merge-conflict',
      message: `git merge failed${reason ? `: ${reason}` : ''}${conflicts.length ? ` (conflicts: ${conflicts.join(', ')})` : ''}; merge aborted`,
      conflicts,
    };
  }
  const commit = git(repo, ['rev-parse', 'HEAD']).out || null;
  return { ok: true, commit, mergedInto: baseBranch };
}

/**
 * Remove a merged run worktree and safely delete its branch (`git branch -d` only).
 * Refuses when the worktree is dirty, the branch is not merged, or the worktree was
 * never merged through mergeWorktree.
 */
export function cleanupWorktree(run) {
  const wt = run?.worktree;
  if (!wt?.path) return { ok: false, code: 'no-worktree', message: 'run has no worktree' };
  if (wt.cleanedAt) return { ok: false, code: 'already-cleaned', message: 'worktree was already cleaned up' };
  if (!wt.mergedAt) return { ok: false, code: 'not-merged', message: 'only a merged worktree can be cleaned up' };
  const repo = wt.repositoryRoot;
  if (!repo) return { ok: false, code: 'no-repository', message: 'worktree has no recorded source repository' };
  if (fs.existsSync(wt.path)) {
    const st = git(wt.path, ['status', '--porcelain']);
    if (!st.ok) return { ok: false, code: 'worktree-error', message: `cannot read worktree status: ${firstLine(st.err)}` };
    if (st.out) return { ok: false, code: 'worktree-dirty', message: 'worktree has uncommitted or untracked files; refusing to remove it' };
  }
  const baseBranch = wt.baseBranch || wt.mergedInto;
  if (baseBranch) {
    const anc = git(repo, ['merge-base', '--is-ancestor', wt.branch, baseBranch]);
    if (!anc.ok) return { ok: false, code: 'not-merged', message: `branch ${wt.branch} is not merged into ${baseBranch}; refusing cleanup` };
  }
  if (fs.existsSync(wt.path)) {
    const rem = git(repo, ['worktree', 'remove', wt.path]);
    if (!rem.ok) return { ok: false, code: 'remove-failed', message: `git worktree remove failed: ${firstLine(rem.err) || `exit ${rem.status}`}` };
    git(repo, ['worktree', 'prune']);
  }
  let branchDeleted = false;
  let warning;
  if (baseBranch) {
    const del = git(repo, ['branch', '-d', wt.branch]);
    branchDeleted = del.ok;
    if (!del.ok) warning = `worktree removed but branch ${wt.branch} was not deleted: ${firstLine(del.err)}`;
  }
  return { ok: true, branchDeleted, warning };
}
