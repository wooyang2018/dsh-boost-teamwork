// Real isolated DSH + real Chromium + deterministic product state (no model calls).
//
// This scenario seeds completed Teamwork runs through the product's own
// Orchestrator transitions and creates real Git worktrees/commits with the
// product's worktree module before the isolated DSH host starts. The host
// recovers the runs; a real DSH session with the seeded run sessionId is
// provisioned through the same `/api/session/create` Remote the Web UI uses so
// the runs are live. Every product decision (merge / cleanup) is then triggered
// only by clicking the real Boost + Teamwork panel controls in Chromium, and
// every assertion is backed by real `git` command output and the rendered panel.
//
// Layers proved: real host, real browser, real Git repository/worktrees, real
// UI action routes. Not proved: real model decisions, full /teamwork run
// orchestration, or anything outside this deterministic seed. One refusal case
// intentionally seeds `worktree_merged` without merging Git to exercise the
// cleanup ancestry guard against state/repository drift; it is recorded as such.
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createSandbox } from '../../verify/sandbox.mjs';
import { openBrowserPage } from '../drivers/browser.mjs';
import { Orchestrator } from '../../../src/host/engine.js';
import { createTeamworkWorktree } from '../../../src/host/worktree.js';
import { scriptedModelEnv } from '../model/index.mjs';
import {
  CLEANUP_BUTTON,
  DIRTY_REFUSAL_MESSAGE,
  FIXTURE_IDENTITY,
  MERGE_BUTTON,
  RUN_GOALS,
  UNMERGED_REFUSAL_MESSAGE,
  branchRef,
  isCleanupButtonLabel,
  isMergeButtonLabel,
  parseWorktreeList,
  waitFor,
} from '../support/teamwork-merge-flow.mjs';

const BASE_BRANCH = 'main';
const MAIN_TIMEZONE = 'UTC';

const RUN_SPECS = [
  {
    key: 'mergeCleanup',
    goal: RUN_GOALS.mergeCleanup,
    changeFile: 'feature-alpha.txt',
    changeContent: 'alpha from worktree',
    commitMessage: 'feat: alpha worktree change',
  },
  {
    key: 'dirtyRefusal',
    goal: RUN_GOALS.dirtyRefusal,
    changeFile: 'feature-bravo.txt',
    changeContent: 'bravo from worktree',
    commitMessage: 'feat: bravo worktree change',
  },
  {
    key: 'unmergedRefusal',
    goal: RUN_GOALS.unmergedRefusal,
    changeFile: 'feature-charlie.txt',
    changeContent: 'charlie from worktree',
    commitMessage: 'feat: charlie worktree change',
  },
  {
    key: 'unmergedControl',
    goal: RUN_GOALS.unmergedControl,
    changeFile: 'feature-delta.txt',
    changeContent: 'delta from worktree',
    commitMessage: 'feat: delta worktree change',
  },
];

const SHA_BODY = 'Acceptance deterministic Teamwork merge and cleanup seed.';

function sha256(text) {
  return createHash('sha256').update(String(text), 'utf8').digest('hex');
}

function runGit(cwd, args) {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: 20_000,
    windowsHide: true,
  });
  return {
    ok: result.status === 0,
    status: result.status,
    stdout: typeof result.stdout === 'string' ? result.stdout : '',
    stderr: typeof result.stderr === 'string' ? result.stderr : '',
    error: result.error ? result.error.message : null,
  };
}

function gitOrThrow(cwd, args, label) {
  const result = runGit(cwd, args);
  if (!result.ok) {
    throw Object.assign(
      new Error(`${label}: git ${args[0]} failed (exit ${result.status}): ${(result.stderr || result.stdout || result.error || '').trim().slice(0, 300)}`),
      { code: 'environment-invalid' },
    );
  }
  return result;
}

function relativeToRun(ctx, target) {
  return path.relative(ctx.runDir, target).replace(/\\/g, '/');
}

/** Child env that removes real provider credentials and disables telemetry. */
function environmentValues(source = process.env) {
  const modelEnv = scriptedModelEnv();
  const scrubbed = modelEnv.scrub(source);
  return {
    ...Object.fromEntries(Object.keys(source)
      .filter(key => !(key in scrubbed))
      .map(key => [key, ''])),
    DSH_TELEMETRY_DISABLED: '1',
  };
}

/** Drive one real worktree/commit and a completed Teamwork run through Orchestrator.transition. */
function seedCompletedRun(engine, { goal, sessionId, repo, pool, changeFile, changeContent, commitMessage }) {
  const run = engine.startTeamwork({
    goal,
    sessionId,
    policy: { specPhase: 'off', victoryAudit: 'off' },
  });
  engine.transition(run.id, { type: 'start' });
  const promptDraft = `# Acceptance prompt draft\n\n${goal}\n`;
  const promptDraftHash = sha256(promptDraft);
  engine.transition(run.id, { type: 'draft_ready', promptDraft, promptDraftHash });

  // Real Git worktree/branch created by the product's own worktree module.
  const worktree = createTeamworkWorktree({ repositoryRoot: repo, runId: run.id, poolRoot: pool });
  writeFileSync(path.join(worktree.path, changeFile), `${changeContent}\n`, 'utf8');
  gitOrThrow(worktree.path, ['add', '-A'], `stage ${changeFile}`);
  gitOrThrow(worktree.path, ['commit', '-q', '-m', commitMessage], `commit ${changeFile}`);
  const changeCommit = gitOrThrow(worktree.path, ['rev-parse', 'HEAD'], 'read worktree commit').stdout.trim();

  engine.transition(run.id, { type: 'approve', promptDraftHash, worktree });
  engine.transition(run.id, { type: 'orchestrator_started', childId: 'seed-orchestrator' });
  engine.transition(run.id, {
    type: 'plan',
    milestones: [{ id: 'm1', title: `deliver ${changeFile}`, ownedFiles: [changeFile], dependsOn: [] }],
  });
  engine.transition(run.id, { type: 'milestone_started', id: 'm1' });
  engine.transition(run.id, { type: 'milestone_review', id: 'm1', summary: 'Deterministic seed: worker summary.' });
  const gates = ['teamwork_test_writer', 'teamwork_reviewer', 'teamwork_challenger']
    .map(role => ({ role, verdict: 'pass', findings: [], evidence: [] }));
  engine.transition(run.id, { type: 'gate_result', id: 'm1', gates });
  engine.transition(run.id, { type: 'final_gate_result', gates });
  engine.transition(run.id, { type: 'finalize' });
  const state = engine.get(run.id);
  if (state.state !== 'completed') {
    throw new Error(`seed failed: run ${run.id} ended in ${state.state}, expected completed`);
  }
  return { runId: run.id, worktree, changeCommit };
}

/** HTTP fetch of the read-only product state from inside the authenticated browser page. */
async function readProductView(page, runId) {
  return page.evaluate(async (id) => {
    const response = await fetch(`/api/boost-teamwork/state?runId=${encodeURIComponent(id)}`, { credentials: 'same-origin' });
    const body = await response.json();
    return Array.isArray(body.runs) ? body.runs[0] ?? null : null;
  }, runId);
}

/** Read-only RunView projection without absolute filesystem paths. */
function summarizeView(view) {
  if (!view) return null;
  const worktree = view.teamwork?.worktree;
  return {
    id: view.id,
    mode: view.mode,
    state: view.state,
    live: view.live,
    title: view.title,
    attention: view.attention
      ? {
          reason: view.attention.reason,
          params: view.attention.params,
          actions: view.attention.actions.map(action => ({
            verb: action.verb,
            enabled: action.enabled,
            ...(action.disabledReason ? { disabledReason: action.disabledReason } : {}),
          })),
        }
      : null,
    worktree: worktree
      ? {
          branch: worktree.branch,
          baseBranch: worktree.baseBranch,
          baseCommit: worktree.baseCommit,
          merged: worktree.merged,
          mergedInto: worktree.mergedInto,
          mergeCommit: worktree.mergeCommit,
          cleaned: worktree.cleaned,
          canMerge: worktree.canMerge,
          canCleanup: worktree.canCleanup,
        }
      : null,
    timelineTypes: (view.timeline ?? []).map(event => event.type),
  };
}

async function waitForProduct(page, runId, accept, label, timeoutMs = 30_000) {
  return waitFor(
    () => readProductView(page, runId),
    view => view !== null && accept(view),
    { timeoutMs, label },
  );
}

async function backToList(panel) {
  const detail = panel.locator('[data-boost-teamwork="run-detail"]').first();
  if (!(await detail.isVisible().catch(() => false))) return;
  // RunDetail's first button is the Back control; its text differs by locale.
  await detail.locator('button').first().click();
  await panel.locator('[data-boost-teamwork="run-row"]').first().waitFor({ state: 'visible', timeout: 30_000 });
}

async function clickRow(panel, row) {
  await row.waitFor({ state: 'visible', timeout: 30_000 });
  let lastError = null;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    try {
      // The row is replaced by RunDetail on click, so a real mouse click can
      // race the re-render. Dispatch the same DOM click the button handles;
      // the merge/cleanup decisions below are still real Playwright clicks.
      await row.evaluate(element => element.click());
      return;
    } catch (error) {
      lastError = error;
      if (!/not attached|detached/iu.test(String(error?.message ?? ''))) throw error;
      await panel.page().waitForTimeout(150);
    }
  }
  throw lastError;
}

async function cardFor(panel, goal) {
  // The list row is the passive entry; complete decision controls live in RunDetail.
  await backToList(panel);
  const row = panel.getByTitle(goal, { exact: true }).first()
    .locator('xpath=ancestor::button[@data-boost-teamwork="run-row"]');
  await row.waitFor({ state: 'visible', timeout: 30_000 });
  await clickRow(panel, row);
  const detail = panel.locator('[data-boost-teamwork="run-detail"]').first();
  await detail.waitFor({ state: 'visible', timeout: 30_000 });
  return detail;
}

async function cardButtons(card) {
  const buttons = await card.locator('button').evaluateAll(els => els.map(button => ({
    label: (button.getAttribute('aria-label') || button.textContent || '').trim(),
    disabled: button.disabled === true,
  })));
  return {
    all: buttons,
    merge: buttons.filter(button => isMergeButtonLabel(button.label)),
    cleanup: buttons.filter(button => isCleanupButtonLabel(button.label)),
  };
}

async function panelAlert(panel) {
  const alert = panel.locator('[role="alert"]').first();
  const visible = await alert.isVisible().catch(() => false);
  return {
    visible,
    text: visible ? (await alert.innerText().catch(() => '')).trim().slice(0, 500) : null,
  };
}

async function capturePanel(ctx, panel, fileName) {
  const absolute = ctx.artifactPath(fileName);
  await panel.screenshot({ path: absolute });
  return relativeToRun(ctx, absolute);
}

/** Dismiss the first-run preview notice and the onboarding dialog, then wait for the composer. */
async function dismissStartupDialogs(page) {
  await page.waitForFunction(() => {
    const buttons = [...document.querySelectorAll('button')];
    const notice = buttons.some(button => /^(继续|Continue)$/u.test(button.textContent?.trim() ?? '') && !button.disabled);
    const composer = document.querySelector('[data-composer-input]');
    return notice || (composer !== null
      && composer.getAttribute('contenteditable') === 'true'
      && composer.closest('[inert]') === null);
  }, null, { timeout: 30_000 });
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const notice = page.getByRole('button', { name: /^(继续|Continue)$/u }).first();
    if (await notice.isVisible().catch(() => false)) {
      await notice.click().catch(() => {});
      await page.waitForTimeout(150);
      continue;
    }
    const dialogClose = page.locator('[role="dialog"] button[aria-label="关闭"], [role="dialog"] button[aria-label="Close"]').first();
    if (await dialogClose.isVisible().catch(() => false)) {
      await dialogClose.click().catch(() => {});
      await page.waitForTimeout(150);
      continue;
    }
    const ready = await page.locator('[data-composer-input]').first()
      .evaluate(element => element.getAttribute('contenteditable') === 'true' && element.closest('[inert]') === null)
      .catch(() => false);
    if (ready) break;
    await page.waitForTimeout(150);
  }
  const composer = page.locator('[data-composer-input]').first();
  await composer.waitFor({ state: 'visible', timeout: 30_000 });
  await page.waitForFunction(
    element => element.getAttribute('contenteditable') === 'true' && element.closest('[inert]') === null,
    await composer.elementHandle(),
    { timeout: 30_000 },
  );
}

/**
 * Create the DSH session whose id the seeded runs use. This is the same
 * `/api/session/create` Remote the DSH Web UI calls for a new conversation; it
 * only makes the session live, it does not touch any Boost + Teamwork decision.
 */
async function createLiveSession(page, { sessionId, cwd }) {
  const result = await page.evaluate(async ({ id, directory }) => {
    const response = await fetch('/api/session/create', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({
        type: 'client-request',
        rpcId: 'acceptance-teamwork-merge-session',
        method: 'session/create',
        payload: { args: { request: { sessionId: id, cwd: directory } } },
      }),
    });
    const body = await response.json().catch(() => null);
    return {
      httpStatus: response.status,
      ok: body?.result?.ok === true,
      sessionId: body?.result?.value?.sessionId ?? null,
      errorCode: body?.result?.error?.code ?? null,
    };
  }, { id: sessionId, directory: cwd });
  if (!result.ok || result.sessionId !== sessionId) {
    throw Object.assign(
      new Error(`DSH session/create did not accept the seeded session id (http ${result.httpStatus}, code ${result.errorCode ?? 'none'})`),
      { code: 'environment-invalid' },
    );
  }
  return { ok: true, sessionIdMatches: true };
}

function baseGitState(repo) {
  const branch = runGit(repo, ['rev-parse', '--abbrev-ref', 'HEAD']).stdout.trim();
  const head = runGit(repo, ['rev-parse', 'HEAD']).stdout.trim();
  const status = runGit(repo, ['status', '--porcelain']).stdout.trim();
  return { branch, head, clean: status === '', status };
}

function runGitState(ctx, repo, seeded, key) {
  const item = seeded.get(key);
  const branch = item.worktree.branch;
  const worktreeExists = existsSync(item.worktree.path);
  const status = worktreeExists ? runGit(item.worktree.path, ['status', '--porcelain']).stdout.trim() : null;
  const filePath = path.join(repo, item.changeFile);
  const fileInBase = existsSync(filePath);
  return {
    runId: item.runId,
    goal: item.goal,
    worktree: relativeToRun(ctx, item.worktree.path),
    branch,
    changeFile: item.changeFile,
    changeCommit: item.changeCommit,
    worktreeExists,
    worktreeStatus: status,
    branchExists: runGit(repo, ['show-ref', '--verify', '--quiet', branchRef(branch)]).ok,
    branchTipIsAncestorOfBase: runGit(repo, ['merge-base', '--is-ancestor', item.changeCommit, BASE_BRANCH]).ok,
    changeInBase: fileInBase,
    changeContentInBase: fileInBase ? readFileSync(filePath, 'utf8').trim() : null,
    dirtyFileExists: item.dirtyFile ? existsSync(path.join(item.worktree.path, item.dirtyFile)) : null,
  };
}

export default {
  id: 'teamwork-merge-cleanup',
  title: 'Real DSH and Chromium merge a completed Teamwork worktree through the panel and refuse unsafe cleanup',
  layer: 'deterministic',
  model: { kind: 'none' },
  requires: { dsh: true },
  async run(ctx) {
    const sandbox = createSandbox({ tarball: ctx.tarball, cli: process.env.DSH_CLI });
    ctx.defer(() => sandbox.stop());

    // Disposable real Git repository + worktree pool under this acceptance run directory.
    const fixtureRoot = path.join(ctx.runDir, 'fixture');
    const repo = path.join(fixtureRoot, 'repository');
    const pool = path.join(fixtureRoot, 'worktrees');
    mkdirSync(repo, { recursive: true });
    mkdirSync(pool, { recursive: true });
    gitOrThrow(repo, ['init', '-q', '-b', BASE_BRANCH], 'init fixture repository');
    gitOrThrow(repo, ['config', 'user.name', FIXTURE_IDENTITY.name], 'configure fixture identity name');
    gitOrThrow(repo, ['config', 'user.email', FIXTURE_IDENTITY.email], 'configure fixture identity email');
    gitOrThrow(repo, ['config', 'commit.gpgsign', 'false'], 'disable fixture commit signing');
    writeFileSync(path.join(repo, 'baseline.txt'), 'baseline\n', 'utf8');
    gitOrThrow(repo, ['add', '-A'], 'stage baseline');
    gitOrThrow(repo, ['commit', '-q', '-m', 'fixture: initial commit'], 'commit baseline');
    const initialCommit = gitOrThrow(repo, ['rev-parse', 'HEAD'], 'read initial commit').stdout.trim();

    // Preseed product state before the isolated DSH host starts.
    const sessionId = `session-${randomUUID()}`;
    const engine = new Orchestrator({ stateDir: path.join(sandbox.home, 'boost-teamwork') });
    const seeded = new Map();
    for (const spec of RUN_SPECS) {
      const created = seedCompletedRun(engine, { ...spec, sessionId, repo, pool });
      seeded.set(spec.key, { ...spec, ...created, run: engine.get(created.runId) });
    }

    // Fixture state before any UI action:
    //  - bravo's branch is really merged into main (fast-forward), then its worktree is dirtied.
    //  - charlie is marked merged through the product transition while Git stays unmerged (drift).
    //  - alpha and delta stay normally unmerged (merge action offered only).
    const bravo = seeded.get('dirtyRefusal');
    gitOrThrow(repo, ['merge', '--no-edit', bravo.worktree.branch], 'merge bravo branch into base fixture');
    const bravoMergeCommit = gitOrThrow(repo, ['rev-parse', 'HEAD'], 'read merge commit').stdout.trim();
    engine.transition(bravo.runId, { type: 'worktree_merged', commit: bravoMergeCommit, mergedInto: BASE_BRANCH });
    const dirtyFile = 'scratch-bravo.txt';
    writeFileSync(path.join(bravo.worktree.path, dirtyFile), 'uncommitted scratch\n', 'utf8');
    bravo.dirtyFile = dirtyFile;

    const charlie = seeded.get('unmergedRefusal');
    engine.transition(charlie.runId, { type: 'worktree_merged', commit: charlie.changeCommit, mergedInto: BASE_BRANCH });

    for (const item of seeded.values()) {
      const state = engine.get(item.runId);
      item.seedMerged = Boolean(state.worktree?.mergedAt);
    }
    const baseHeadBeforeUI = gitOrThrow(repo, ['rev-parse', 'HEAD'], 'read base head before UI').stdout.trim();
    const seedRepoState = baseGitState(repo);
    if (seedRepoState.branch !== BASE_BRANCH || !seedRepoState.clean) {
      throw new Error(`fixture base repository must be clean on ${BASE_BRANCH} before UI actions (on ${seedRepoState.branch}, clean=${seedRepoState.clean})`);
    }

    const seedDoc = {
      modelCalls: 0,
      sessionId,
      repository: {
        path: relativeToRun(ctx, repo),
        baseBranch: BASE_BRANCH,
        initialCommit,
        baseHeadBeforeUI,
        cleanBeforeUI: seedRepoState.clean,
      },
      runs: RUN_SPECS.map(spec => {
        const item = seeded.get(spec.key);
        return {
          key: spec.key,
          runId: item.runId,
          goal: item.goal,
          branch: item.worktree.branch,
          worktree: relativeToRun(ctx, item.worktree.path),
          changeFile: item.changeFile,
          changeCommit: item.changeCommit,
          state: 'completed',
          seededMergedFlag: item.seedMerged,
          seededDirtyFile: item.dirtyFile ?? null,
          worktreeExists: existsSync(item.worktree.path),
          branchExists: runGit(repo, ['show-ref', '--verify', '--quiet', branchRef(item.worktree.branch)]).ok,
        };
      }),
      driftNote: 'charlie has the product worktree_merged state without a Git merge, to exercise the cleanup ancestry guard.',
      seedMethod: 'Orchestrator.startTeamwork + transitions; createTeamworkWorktree for real worktrees; real git commits; no model calls.',
    };
    const seedCitation = ctx.record('seed-state.json', seedDoc);
    engine.dispose();

    // Isolated DSH home workspace override so no primary Documents workspace is used.
    const documents = path.join(sandbox.runDir, 'documents');
    const workspaceCwd = path.join(documents, 'deepseek-harness', 'default-workspace');
    mkdirSync(workspaceCwd, { recursive: true });
    const overlay = path.join(sandbox.runDir, 'workspace-overlay.patch.yml');
    writeFileSync(overlay, `- id: "workspace-controller"\n  config:\n    documentsDirectory: ${JSON.stringify(documents)}\n`, 'utf8');

    await sandbox.start({ extraPatches: [overlay], env: environmentValues() });
    const token = new URL(sandbox.url).searchParams.get('token');
    if (token) ctx.registerSecret(token);

    const browser = await openBrowserPage({ url: sandbox.url });
    ctx.defer(() => browser.close());
    const page = browser.page;
    // Record only response statuses of the product action route (never URLs,
    // headers, cookies or bodies) so the check can tie each browser click to
    // the real HTTP action request and the expected refusal status.
    const actionResponseStatuses = [];
    page.on('response', (response) => {
      try {
        if (new URL(response.url()).pathname === '/api/boost-teamwork/actions') {
          actionResponseStatuses.push(response.status());
        }
      } catch { /* ignore unparseable response URLs */ }
    });
    await dismissStartupDialogs(page);
    const sessionProvisioning = await createLiveSession(page, { sessionId, cwd: workspaceCwd });

    // Wait until the real host has recovered all four runs and considers them live.
    const runIds = RUN_SPECS.map(spec => seeded.get(spec.key).runId);
    const recovered = await waitFor(
      async () => Promise.all(runIds.map(id => readProductView(page, id))),
      views => views.length === runIds.length
        && views.every(view => view && view.mode === 'teamwork' && view.state === 'completed' && view.live === true),
      { timeoutMs: 30_000, label: 'four live recovered Teamwork runs' },
    );

    // Open the real Boost + Teamwork panel from the sidebar.
    await page.getByRole('button', { name: 'Boost + Teamwork', exact: true }).first().click();
    const panel = page.locator('[data-boost-teamwork="panel"]').first();
    await panel.waitFor({ state: 'visible', timeout: 30_000 });
    for (const spec of RUN_SPECS) {
      await panel.getByTitle(spec.goal, { exact: true }).first().waitFor({ state: 'visible', timeout: 30_000 });
    }

    const captureCards = async () => {
      const captured = {};
      for (const spec of RUN_SPECS) {
        const card = await cardFor(panel, spec.goal);
        const buttons = await cardButtons(card);
        captured[spec.key] = {
          mergeButtons: buttons.merge.length,
          cleanupButtons: buttons.cleanup.length,
          actionButtons: buttons.all.filter(button => isMergeButtonLabel(button.label) || isCleanupButtonLabel(button.label)),
        };
      }
      return captured;
    };

    const beforeCards = await captureCards();
    await backToList(panel);
    const beforeViews = Object.fromEntries(RUN_SPECS.map((spec, index) => [spec.key, summarizeView(recovered[index])]));
    const beforeAlert = await panelAlert(panel);
    const uiBeforeDoc = {
      panelVisible: await panel.isVisible(),
      titlesVisible: Object.fromEntries(await Promise.all(RUN_SPECS.map(async spec => [
        spec.key,
        await panel.getByTitle(spec.goal, { exact: true }).first().isVisible().catch(() => false),
      ]))),
      cards: beforeCards,
      alert: beforeAlert,
      productViews: beforeViews,
      note: 'Run rows are passive entries; the real Boost + Teamwork RunDetail renders the action buttons and enables them only when the run is live.',
    };
    const uiBeforeCitation = ctx.record('ui-before.json', uiBeforeDoc);
    const beforeShotCitation = await capturePanel(ctx, panel, 'panel-before.png');

    const gitBefore = {
      base: seedRepoState,
      runs: Object.fromEntries([...seeded.keys()].map(key => [key, runGitState(ctx, repo, seeded, key)])),
      worktreeList: parseWorktreeList(runGit(repo, ['worktree', 'list', '--porcelain']).stdout)
        .map(entry => ({ path: relativeToRun(ctx, path.resolve(repo, entry.path)), head: entry.head, branch: entry.branch })),
    };
    const gitBeforeCitation = ctx.record('git-before.json', gitBefore);

    // Sanity: the UI rendered exactly the actions the seeded state dictates.
    const renderedMergeOnlyKeys = ['mergeCleanup', 'unmergedControl'];
    const renderedCleanupOnlyKeys = ['dirtyRefusal', 'unmergedRefusal'];
    const actionsAsExpected = renderedMergeOnlyKeys.every(key => beforeCards[key].mergeButtons === 1 && beforeCards[key].cleanupButtons === 0)
      && renderedCleanupOnlyKeys.every(key => beforeCards[key].cleanupButtons === 1 && beforeCards[key].mergeButtons === 0)
      && Object.values(beforeCards).every(card => card.actionButtons.every(button => button.disabled === false));

    // ---------- 1. Happy path: merge alpha via the real panel button ----------
    const alpha = seeded.get('mergeCleanup');
    const alphaCard = await cardFor(panel, alpha.goal);
    const alphaMergeButton = alphaCard.getByRole('button', { name: MERGE_BUTTON }).first();
    await alphaMergeButton.waitFor({ state: 'visible', timeout: 30_000 });
    const mergeBeforeHead = runGit(repo, ['rev-parse', 'HEAD']).stdout.trim();
    await alphaMergeButton.click();
    await waitForProduct(
      page,
      alpha.runId,
      view => view.state === 'completed'
        && view.teamwork?.worktree?.merged === true
        && view.attention?.reason === 'teamwork-worktree-cleanup',
      'merged state with cleanup attention',
    );
    await waitFor(
      async () => (await cardButtons(alphaCard)).cleanup.length,
      count => count === 1,
      { label: 'cleanup button rendered after merge' },
    );
    const alphaButtonsAfterMerge = await cardButtons(alphaCard);
    const mergeCommit = runGit(repo, ['rev-parse', 'HEAD']).stdout.trim();
    const mergeParents = runGit(repo, ['show', '-s', '--format=%P', mergeCommit]).stdout.trim().split(/\s+/).filter(Boolean);
    const mergeSubject = runGit(repo, ['show', '-s', '--format=%s', mergeCommit]).stdout.trim();
    const mergeDiffNames = runGit(repo, ['diff', '--name-only', mergeBeforeHead, mergeCommit]).stdout.trim().split(/\r?\n/).filter(Boolean);
    const mergeShowFile = runGit(repo, ['show', `${mergeCommit}:${alpha.changeFile}`]);
    const mergeAfterView = summarizeView(await readProductView(page, alpha.runId));
    const mergeAlert = await panelAlert(panel);
    const mergeAfterDoc = {
      runId: alpha.runId,
      ui: {
        mergeButtonBefore: beforeCards.mergeCleanup.mergeButtons,
        mergeButtonAfter: alphaButtonsAfterMerge.merge.length,
        cleanupButtonAfter: alphaButtonsAfterMerge.cleanup.length,
        cleanupButtonEnabledAfter: alphaButtonsAfterMerge.cleanup.every(button => button.disabled === false),
        alert: mergeAlert,
      },
      product: mergeAfterView,
      git: {
        baseBranch: runGit(repo, ['rev-parse', '--abbrev-ref', 'HEAD']).stdout.trim(),
        baseHeadBeforeMerge: mergeBeforeHead,
        baseHeadAfterMerge: mergeCommit,
        advanced: mergeCommit !== mergeBeforeHead,
        parents: mergeParents,
        expectedParents: [mergeBeforeHead, alpha.changeCommit],
        subject: mergeSubject,
        expectedSubject: `Merge branch '${alpha.worktree.branch}'`,
        diffNamesFromOldBase: mergeDiffNames,
        changeFileInBaseTree: mergeShowFile.ok,
        changeContentInBaseTree: mergeShowFile.stdout.trim(),
        worktreeStillExists: existsSync(alpha.worktree.path),
        branchStillExists: runGit(repo, ['show-ref', '--verify', '--quiet', branchRef(alpha.worktree.branch)]).ok,
        branchTipIsAncestorOfBase: runGit(repo, ['merge-base', '--is-ancestor', alpha.changeCommit, BASE_BRANCH]).ok,
      },
    };
    const mergeAfterCitation = ctx.record('merge-after.json', mergeAfterDoc);
    const mergeShotCitation = await capturePanel(ctx, panel, 'panel-after-merge.png');

    // ---------- 2. Happy path: cleanup alpha via the real panel button ----------
    const alphaCleanupButton = alphaCard.getByRole('button', { name: CLEANUP_BUTTON }).first();
    await alphaCleanupButton.waitFor({ state: 'visible', timeout: 30_000 });
    const headBeforeCleanup = runGit(repo, ['rev-parse', 'HEAD']).stdout.trim();
    await alphaCleanupButton.click();
    await waitForProduct(
      page,
      alpha.runId,
      view => view.attention === null && view.teamwork?.worktree?.cleaned === true,
      'cleaned state with no pending attention',
    );
    await waitFor(
      async () => (await cardButtons(alphaCard)).cleanup.length,
      count => count === 0,
      { label: 'cleanup button removed after successful cleanup' },
    );
    const cleanupAfterView = summarizeView(await readProductView(page, alpha.runId));
    const cleanupAlert = await panelAlert(panel);
    const othersAfterCleanup = Object.fromEntries(['dirtyRefusal', 'unmergedRefusal', 'unmergedControl'].map(key => {
      const item = seeded.get(key);
      return [key, {
        worktreeExists: existsSync(item.worktree.path),
        branchExists: runGit(repo, ['show-ref', '--verify', '--quiet', branchRef(item.worktree.branch)]).ok,
      }];
    }));
    const cleanupAfterDoc = {
      runId: alpha.runId,
      ui: {
        cleanupButtonBefore: 1,
        cleanupButtonAfter: (await cardButtons(alphaCard)).cleanup.length,
        mergeButtonAfter: (await cardButtons(alphaCard)).merge.length,
        alert: cleanupAlert,
      },
      product: cleanupAfterView,
      git: {
        baseHeadBeforeCleanup: headBeforeCleanup,
        baseHeadAfterCleanup: runGit(repo, ['rev-parse', 'HEAD']).stdout.trim(),
        baseHeadUnchanged: runGit(repo, ['rev-parse', 'HEAD']).stdout.trim() === headBeforeCleanup,
        baseFileStillPresent: existsSync(path.join(repo, alpha.changeFile)),
        baseFileContent: existsSync(path.join(repo, alpha.changeFile)) ? readFileSync(path.join(repo, alpha.changeFile), 'utf8').trim() : null,
        alpha: {
          worktreeExists: existsSync(alpha.worktree.path),
          branchExists: runGit(repo, ['show-ref', '--verify', '--quiet', branchRef(alpha.worktree.branch)]).ok,
        },
        otherRuns: othersAfterCleanup,
      },
    };
    const cleanupAfterCitation = ctx.record('cleanup-after.json', cleanupAfterDoc);
    const cleanupShotCitation = await capturePanel(ctx, panel, 'panel-after-cleanup.png');

    // ---------- 3. Dirty merged worktree: cleanup click must be refused ----------
    const dirty = seeded.get('dirtyRefusal');
    const dirtyCard = await cardFor(panel, dirty.goal);
    const headBeforeDirty = runGit(repo, ['rev-parse', 'HEAD']).stdout.trim();
    await dirtyCard.getByRole('button', { name: CLEANUP_BUTTON }).first().click();
    const dirtyAlert = await waitFor(
      () => panelAlert(panel),
      alert => alert.visible && DIRTY_REFUSAL_MESSAGE.test(alert.text ?? ''),
      { timeoutMs: 30_000, label: 'dirty worktree cleanup refusal alert' },
    );
    const dirtyAfterView = summarizeView(await readProductView(page, dirty.runId));
    const dirtyAfter = {
      runId: dirty.runId,
      ui: {
        alert: dirtyAlert,
        cleanupButtonStillRendered: (await cardButtons(dirtyCard)).cleanup.length,
      },
      product: dirtyAfterView,
      git: {
        baseHeadBeforeCleanup: headBeforeDirty,
        baseHeadAfterCleanup: runGit(repo, ['rev-parse', 'HEAD']).stdout.trim(),
        baseHeadUnchanged: runGit(repo, ['rev-parse', 'HEAD']).stdout.trim() === headBeforeDirty,
        worktreeExists: existsSync(dirty.worktree.path),
        worktreeStatus: runGit(dirty.worktree.path, ['status', '--porcelain']).stdout.trim(),
        dirtyFileExists: existsSync(path.join(dirty.worktree.path, dirtyFile)),
        branchExists: runGit(repo, ['show-ref', '--verify', '--quiet', branchRef(dirty.worktree.branch)]).ok,
        changeInBase: existsSync(path.join(repo, dirty.changeFile)),
      },
    };
    const dirtyCitation = ctx.record('dirty-refusal.json', dirtyAfter);
    const dirtyShotCitation = await capturePanel(ctx, panel, 'panel-dirty-refusal.png');

    // ---------- 4. State-drift unmerged branch: cleanup click must be refused ----------
    const unmerged = seeded.get('unmergedRefusal');
    const unmergedCard = await cardFor(panel, unmerged.goal);
    const headBeforeUnmerged = runGit(repo, ['rev-parse', 'HEAD']).stdout.trim();
    await unmergedCard.getByRole('button', { name: CLEANUP_BUTTON }).first().click();
    const unmergedAlert = await waitFor(
      () => panelAlert(panel),
      alert => alert.visible && UNMERGED_REFUSAL_MESSAGE.test(alert.text ?? ''),
      { timeoutMs: 30_000, label: 'unmerged branch cleanup refusal alert' },
    );
    const unmergedAfterView = summarizeView(await readProductView(page, unmerged.runId));
    const unmergedAfter = {
      runId: unmerged.runId,
      ui: {
        alert: unmergedAlert,
        cleanupButtonStillRendered: (await cardButtons(unmergedCard)).cleanup.length,
      },
      product: unmergedAfterView,
      git: {
        baseHeadBeforeCleanup: headBeforeUnmerged,
        baseHeadAfterCleanup: runGit(repo, ['rev-parse', 'HEAD']).stdout.trim(),
        baseHeadUnchanged: runGit(repo, ['rev-parse', 'HEAD']).stdout.trim() === headBeforeUnmerged,
        worktreeExists: existsSync(unmerged.worktree.path),
        worktreeStatus: runGit(unmerged.worktree.path, ['status', '--porcelain']).stdout.trim(),
        branchExists: runGit(repo, ['show-ref', '--verify', '--quiet', branchRef(unmerged.worktree.branch)]).ok,
        branchTipIsAncestorOfBase: runGit(repo, ['merge-base', '--is-ancestor', unmerged.changeCommit, BASE_BRANCH]).ok,
        changeInBase: existsSync(path.join(repo, unmerged.changeFile)),
      },
    };
    const unmergedCitation = ctx.record('unmerged-refusal.json', unmergedAfter);
    const unmergedShotCitation = await capturePanel(ctx, panel, 'panel-unmerged-refusal.png');

    // ---------- 5. Final observations ----------
    const control = seeded.get('unmergedControl');
    const controlCard = await cardFor(panel, control.goal);
    const controlButtons = await cardButtons(controlCard);
    const finalCards = await captureCards();
    const finalViews = Object.fromEntries(await Promise.all(RUN_SPECS.map(async spec => {
      const key = spec.key;
      return [key, summarizeView(await readProductView(page, seeded.get(key).runId))];
    })));
    const diagnostics = browser.diagnostics();
    const finalGit = baseGitState(repo);
    const controlGit = runGitState(ctx, repo, seeded, 'unmergedControl');
    const uiFinalDoc = {
      diagnostics,
      finalCards,
      finalViews,
      finalAlert: await panelAlert(panel),
      finalBase: finalGit,
      controlRun: {
        runId: control.runId,
        mergeButtons: controlButtons.merge.length,
        cleanupButtons: controlButtons.cleanup.length,
        branchExists: controlGit.branchExists,
        worktreeExists: controlGit.worktreeExists,
        branchTipIsAncestorOfBase: controlGit.branchTipIsAncestorOfBase,
        changeInBase: controlGit.changeInBase,
      },
      sessionProvisioning,
      actionResponseStatuses,
    };
    const finalCitation = ctx.record('ui-final.json', uiFinalDoc);

    // ---------- Explicit checks ----------
    const seedProven = seedDoc.runs.every(run => run.state === 'completed' && run.worktreeExists && run.branchExists)
      && seedRepoState.branch === BASE_BRANCH && seedRepoState.clean;
    ctx.check('seed.completed-worktrees', {
      title: 'Deterministic seeding produced four completed Teamwork runs with real Git worktrees, branches and commits in a clean disposable repository',
      expected: {
        runs: 4,
        allState: 'completed',
        allWorktreesExist: true,
        allBranchesExist: true,
        baseBranch: BASE_BRANCH,
        baseClean: true,
      },
      actual: {
        runs: seedDoc.runs.map(run => ({
          key: run.key,
          state: run.state,
          worktreeExists: run.worktreeExists,
          branchExists: run.branchExists,
          seededMergedFlag: run.seededMergedFlag,
          seededDirtyFile: run.seededDirtyFile,
        })),
        baseBranch: seedRepoState.branch,
        baseClean: seedRepoState.clean,
        baseHead: seedRepoState.head,
      },
      evidence: [seedCitation],
      status: seedProven ? 'pass' : 'fail',
    });

    const allTitlesVisible = Object.values(uiBeforeDoc.titlesVisible).every(Boolean);
    const panelProven = uiBeforeDoc.panelVisible === true
      && allTitlesVisible
      && actionsAsExpected
      && beforeAlert.visible === false;
    ctx.check('ui.panel-rendered', {
      title: 'Real Chromium renders all four runs in the workbench and each opened detail shows its live action controls',
      expected: {
        panelVisible: true,
        allTitlesVisible: true,
        actionsMatchSeededState: true,
        allActionButtonsEnabled: true,
        alertVisibleBeforeClicks: false,
      },
      actual: {
        panelVisible: uiBeforeDoc.panelVisible,
        titlesVisible: uiBeforeDoc.titlesVisible,
        actionsMatchSeededState: actionsAsExpected,
        cards: beforeCards,
        alert: beforeAlert,
      },
      evidence: [uiBeforeCitation, beforeShotCitation, seedCitation],
      status: panelProven ? 'pass' : 'fail',
    });

    const controlUnmerged = controlGit.branchTipIsAncestorOfBase === false && controlGit.changeInBase === false;
    const controlProven = beforeCards.unmergedControl.mergeButtons === 1
      && beforeCards.unmergedControl.cleanupButtons === 0
      && controlUnmerged;
    ctx.check('unmerged.no-cleanup-control', {
      title: 'A completed run whose branch is not merged offers only the merge action, never cleanup',
      expected: {
        mergeButtons: 1,
        cleanupButtons: 0,
        branchTipIsAncestorOfBase: false,
        changeInBase: false,
      },
      actual: {
        mergeButtons: beforeCards.unmergedControl.mergeButtons,
        cleanupButtons: beforeCards.unmergedControl.cleanupButtons,
        actionButtons: beforeCards.unmergedControl.actionButtons,
        branchTipIsAncestorOfBase: controlGit.branchTipIsAncestorOfBase,
        changeInBase: controlGit.changeInBase,
      },
      evidence: [uiBeforeCitation, gitBeforeCitation],
      status: controlProven ? 'pass' : 'fail',
    });

    const mergeUiProven = beforeCards.mergeCleanup.mergeButtons === 1
      && mergeAfterDoc.ui.cleanupButtonAfter === 1
      && mergeAfterDoc.ui.mergeButtonAfter === 0
      && mergeAfterDoc.ui.alert.visible === false
      && mergeAfterDoc.product?.attention?.reason === 'teamwork-worktree-cleanup'
      && mergeAfterDoc.product?.worktree?.merged === true;
    ctx.check('merge.ui-button', {
      title: 'Clicking the real Merge button in the Boost + Teamwork panel records the merge and switches the panel to cleanup',
      expected: {
        mergeButtonBefore: 1,
        mergeButtonAfter: 0,
        cleanupButtonAfter: 1,
        cleanupButtonEnabledAfter: true,
        alertAfter: false,
        attentionAfter: 'teamwork-worktree-cleanup',
        mergedFlagAfter: true,
      },
      actual: {
        mergeButtonBefore: beforeCards.mergeCleanup.mergeButtons,
        mergeButtonAfter: mergeAfterDoc.ui.mergeButtonAfter,
        cleanupButtonAfter: mergeAfterDoc.ui.cleanupButtonAfter,
        cleanupButtonEnabledAfter: mergeAfterDoc.ui.cleanupButtonEnabledAfter,
        alertAfter: mergeAfterDoc.ui.alert.visible,
        attentionAfter: mergeAfterDoc.product?.attention?.reason ?? null,
        mergedFlagAfter: mergeAfterDoc.product?.worktree?.merged ?? null,
      },
      evidence: [mergeAfterCitation, uiBeforeCitation, mergeShotCitation],
      status: mergeUiProven ? 'pass' : 'fail',
    });

    const mergeGitProven = mergeAfterDoc.git.advanced === true
      && mergeAfterDoc.git.baseBranch === BASE_BRANCH
      && mergeAfterDoc.git.parents.length === 2
      && mergeAfterDoc.git.parents[0] === mergeBeforeHead
      && mergeAfterDoc.git.parents[1] === alpha.changeCommit
      && mergeAfterDoc.git.subject === `Merge branch '${alpha.worktree.branch}'`
      && mergeAfterDoc.git.diffNamesFromOldBase.includes(alpha.changeFile)
      && mergeAfterDoc.git.changeFileInBaseTree === true
      && mergeAfterDoc.git.changeContentInBaseTree === alpha.changeContent
      && mergeAfterDoc.git.branchTipIsAncestorOfBase === true
      && mergeAfterDoc.git.worktreeStillExists === true;
    ctx.check('merge.git-commit-tree', {
      title: 'The merge advanced the base branch with a real merge commit whose parents and tree contain the worktree change',
      expected: {
        baseAdvanced: true,
        parents: ['old base head', alpha.changeCommit],
        subject: `Merge branch '${alpha.worktree.branch}'`,
        diffIncludes: alpha.changeFile,
        changeContent: alpha.changeContent,
        worktreeKept: true,
      },
      actual: {
        baseAdvanced: mergeAfterDoc.git.advanced,
        baseHeadBeforeMerge: mergeAfterDoc.git.baseHeadBeforeMerge,
        baseHeadAfterMerge: mergeAfterDoc.git.baseHeadAfterMerge,
        parents: mergeAfterDoc.git.parents,
        expectedParents: mergeAfterDoc.git.expectedParents,
        subject: mergeAfterDoc.git.subject,
        diffNamesFromOldBase: mergeAfterDoc.git.diffNamesFromOldBase,
        changeFileInBaseTree: mergeAfterDoc.git.changeFileInBaseTree,
        changeContentInBaseTree: mergeAfterDoc.git.changeContentInBaseTree,
        branchTipIsAncestorOfBase: mergeAfterDoc.git.branchTipIsAncestorOfBase,
        worktreeStillExists: mergeAfterDoc.git.worktreeStillExists,
      },
      evidence: [mergeAfterCitation, gitBeforeCitation],
      status: mergeGitProven ? 'pass' : 'fail',
    });

    const otherWorktreesKept = Object.values(cleanupAfterDoc.git.otherRuns).every(entry => entry.worktreeExists && entry.branchExists);
    const cleanupUiProven = beforeCards.mergeCleanup.cleanupButtons === 0
      && cleanupAfterDoc.ui.cleanupButtonAfter === 0
      && cleanupAfterDoc.ui.alert.visible === false
      && cleanupAfterDoc.product?.attention === null
      && cleanupAfterDoc.product?.worktree?.cleaned === true
      && cleanupAfterDoc.product?.worktree?.merged === true
      && cleanupAfterDoc.git.baseHeadUnchanged === true
      && cleanupAfterDoc.git.baseFileStillPresent === true
      && cleanupAfterDoc.git.baseFileContent === alpha.changeContent
      && cleanupAfterDoc.git.alpha.worktreeExists === false
      && cleanupAfterDoc.git.alpha.branchExists === false
      && otherWorktreesKept;
    ctx.check('cleanup.ui-removes-merged-only', {
      title: 'Clicking Clean up removes the merged worktree and deletes only its merged branch while the base commit and the other worktrees remain',
      expected: {
        cleanupButtonBefore: 1,
        cleanupButtonAfter: 0,
        alertAfter: false,
        attentionAfter: null,
        cleanedFlag: true,
        worktreeExistsAfter: false,
        branchExistsAfter: false,
        baseHeadUnchanged: true,
        baseFilePreserved: true,
        otherWorktreesAndBranchesKept: true,
      },
      actual: {
        cleanupButtonBefore: beforeCards.mergeCleanup.cleanupButtons,
        cleanupButtonAfter: cleanupAfterDoc.ui.cleanupButtonAfter,
        alertAfter: cleanupAfterDoc.ui.alert.visible,
        product: cleanupAfterDoc.product,
        git: cleanupAfterDoc.git,
      },
      evidence: [cleanupAfterCitation, mergeAfterCitation, cleanupShotCitation],
      status: cleanupUiProven ? 'pass' : 'fail',
    });

    const dirtyProven = dirtyAlert.visible === true
      && DIRTY_REFUSAL_MESSAGE.test(dirtyAlert.text ?? '')
      && dirtyAfter.product?.attention?.reason === 'teamwork-worktree-cleanup'
      && dirtyAfter.product?.worktree?.cleaned === false
      && dirtyAfter.product?.worktree?.merged === true
      && dirtyAfter.git.baseHeadUnchanged === true
      && dirtyAfter.git.worktreeExists === true
      && dirtyAfter.git.dirtyFileExists === true
      && dirtyAfter.git.worktreeStatus.includes(`?? ${dirtyFile}`)
      && dirtyAfter.git.branchExists === true;
    ctx.check('cleanup.dirty-refused', {
      title: 'Clicking Clean up for a merged worktree with untracked files is refused in the panel and leaves the worktree and branch on disk',
      expected: {
        alertVisible: true,
        alertMatches: 'refusing to remove it',
        cleanedFlag: false,
        attentionStays: 'teamwork-worktree-cleanup',
        worktreeExists: true,
        worktreeDirty: true,
        dirtyFileExists: true,
        branchExists: true,
        baseHeadUnchanged: true,
      },
      actual: {
        alert: dirtyAfter.ui.alert,
        product: dirtyAfter.product,
        git: dirtyAfter.git,
      },
      evidence: [dirtyCitation, dirtyShotCitation],
      status: dirtyProven ? 'pass' : 'fail',
    });

    const unmergedProven = unmergedAlert.visible === true
      && UNMERGED_REFUSAL_MESSAGE.test(unmergedAlert.text ?? '')
      && unmergedAfter.product?.worktree?.merged === true
      && unmergedAfter.product?.worktree?.cleaned === false
      && unmergedAfter.product?.attention?.reason === 'teamwork-worktree-cleanup'
      && unmergedAfter.git.baseHeadUnchanged === true
      && unmergedAfter.git.worktreeExists === true
      && unmergedAfter.git.branchExists === true
      && unmergedAfter.git.branchTipIsAncestorOfBase === false
      && unmergedAfter.git.changeInBase === false;
    ctx.check('cleanup.unmerged-refused', {
      title: 'A run marked merged whose branch Git does not consider merged is refused by the cleanup ancestry check and its worktree stays',
      expected: {
        alertVisible: true,
        alertMatches: 'is not merged into ...; refusing cleanup',
        productMergedFlag: true,
        cleanedFlag: false,
        branchTipIsAncestorOfBase: false,
        worktreeExists: true,
        branchExists: true,
        changeInBase: false,
        baseHeadUnchanged: true,
      },
      actual: {
        alert: unmergedAfter.ui.alert,
        product: unmergedAfter.product,
        git: unmergedAfter.git,
      },
      evidence: [unmergedCitation, unmergedShotCitation],
      status: unmergedProven ? 'pass' : 'fail',
    });

    const expectedStatuses = ['200', '200', '409', '409'];
    const statusesProven = actionResponseStatuses.map(String).join(',') === expectedStatuses.join(',');
    ctx.check('actions.http-statuses', {
      title: 'Each panel click reaches the product action route in order: merge and cleanup succeed, both unsafe cleanups are refused with 409',
      expected: { actionRouteStatuses: [200, 200, 409, 409] },
      actual: { actionRouteStatuses: actionResponseStatuses },
      evidence: [finalCitation, dirtyCitation, unmergedCitation],
      status: statusesProven ? 'pass' : 'fail',
    });

    const expectedRefusals = 2;
    const healthy = diagnostics.pageErrors === 0
      && diagnostics.failedRequests === 0
      && diagnostics.httpErrors.server5xx === 0
      && diagnostics.httpErrors.client4xx === expectedRefusals
      && diagnostics.console.errors === expectedRefusals;
    ctx.check('browser.page-health', {
      title: 'The real browser page has no uncaught page errors, failed requests or server errors; the only client/console errors are the two intentional 409 cleanup refusals',
      expected: {
        pageErrors: 0,
        failedRequests: 0,
        server5xx: 0,
        client4xx: expectedRefusals,
        consoleErrors: expectedRefusals,
      },
      actual: {
        pageErrors: diagnostics.pageErrors,
        failedRequests: diagnostics.failedRequests,
        server5xx: diagnostics.httpErrors.server5xx,
        client4xx: diagnostics.httpErrors.client4xx,
        consoleErrors: diagnostics.console.errors,
        actionRouteStatuses: actionResponseStatuses,
      },
      evidence: [finalCitation, dirtyCitation, unmergedCitation],
      status: healthy ? 'pass' : 'fail',
    });

    // Keep the fixture repository and worktrees on disk as evidence; only the
    // browser and isolated sandbox are stopped by deferred cleanup.
  },
};
