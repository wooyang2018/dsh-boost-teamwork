// Pure helpers and shared constants for the deterministic Teamwork merge/cleanup
// acceptance scenario. No DSH, Git, or browser access happens here, so these
// helpers are unit-testable without a running host.

/** Git identity configured only inside the disposable fixture repository. */
export const FIXTURE_IDENTITY = Object.freeze({
  name: 'Acceptance Fixture',
  email: 'fixture@example.invalid',
});

/** Goal/title of each seeded completed Teamwork run; titles are the UI anchors. */
export const RUN_GOALS = Object.freeze({
  mergeCleanup: 'ACCEPTANCE-MERGE-ALPHA',
  dirtyRefusal: 'ACCEPTANCE-DIRTY-BRAVO',
  unmergedRefusal: 'ACCEPTANCE-UNMERGED-CHARLIE',
  unmergedControl: 'ACCEPTANCE-CONTROL-DELTA',
});

/** Localized labels of the two user-only worktree actions rendered by the panel. */
export const MERGE_BUTTON = /^(合并到基线分支|Merge into base branch)$/u;
export const CLEANUP_BUTTON = /^(清理工作树与分支|Clean up worktree & branch)$/u;

/** Raw server message fragments shown in the panel's alert when cleanup is refused. */
export const DIRTY_REFUSAL_MESSAGE = /refusing to remove it/u;
export const UNMERGED_REFUSAL_MESSAGE = /is not merged into .*; refusing cleanup/u;

export function isMergeButtonLabel(label) {
  return MERGE_BUTTON.test(String(label ?? '').trim());
}

export function isCleanupButtonLabel(label) {
  return CLEANUP_BUTTON.test(String(label ?? '').trim());
}

/**
 * Parse `git worktree list --porcelain` output. Each block starts with
 * `worktree <path>` and may carry `HEAD <oid>`, `branch refs/heads/<name>`, or
 * `detached`; a bare block is reported as such. Blank lines separate blocks.
 */
export function parseWorktreeList(porcelain) {
  const worktrees = [];
  let current = null;
  for (const rawLine of String(porcelain ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === '') {
      current = null;
      continue;
    }
    if (line.startsWith('worktree ')) {
      current = { path: line.slice('worktree '.length), head: null, branch: null, detached: false, bare: false };
      worktrees.push(current);
      continue;
    }
    if (current === null) continue;
    if (line.startsWith('HEAD ')) current.head = line.slice('HEAD '.length);
    else if (line.startsWith('branch ')) current.branch = line.slice('branch '.length);
    else if (line === 'detached') current.detached = true;
    else if (line === 'bare') current.bare = true;
  }
  return worktrees;
}

/** Canonical branch ref for a `git branch` name. */
export function branchRef(branch) {
  return `refs/heads/${String(branch ?? '')}`;
}

/**
 * Poll a synchronous or asynchronous reader until the predicate accepts the
 * value. Bounded by `timeoutMs`; throws a labelled error on expiry.
 */
export async function waitFor(read, accept, { timeoutMs = 30_000, intervalMs = 100, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let value;
    try {
      value = await read();
    } catch {
      value = undefined;
    }
    if (accept(value)) return value;
    if (Date.now() >= deadline) {
      const error = new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
      error.code = 'ACCEPTANCE_WAIT_TIMEOUT';
      throw error;
    }
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
}
