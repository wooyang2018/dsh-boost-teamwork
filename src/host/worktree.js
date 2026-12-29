// Teamwork isolation: Git worktree only. Each Teamwork run gets its own branch and
// checkout created with `git worktree add`; there is no directory-copy fallback.
// The source repository must be a Git repository with at least one commit.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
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
  return { path: dir, branch, baseCommit, repositoryRoot: repoRoot, tw: dirs.tw, dirs };
}
