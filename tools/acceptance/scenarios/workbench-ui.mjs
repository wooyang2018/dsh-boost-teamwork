// Real isolated DSH + real Chromium + deterministic product state (no model calls).
//
// This scenario seeds five runs into one live session (two waiting, one running,
// two finished) plus one quiet running session, then checks the workbench shell:
// monochrome sidebar icon, exclusive groups, passive list rows, the single-line
// attention pointer, opening detail from that pointer, and a real user action
// moving a run from waiting to finished. It does not prove model behavior.
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createSandbox } from '../../verify/sandbox.mjs';
import { openBrowserPage } from '../drivers/browser.mjs';
import { Orchestrator } from '../../../src/host/engine.js';
import { createTeamworkWorktree } from '../../../src/host/worktree.js';
import { scriptedModelEnv } from '../model/index.mjs';
import { FIXTURE_IDENTITY, waitFor } from '../support/teamwork-merge-flow.mjs';

const BASE_BRANCH = 'main';
const VIEW_LABEL = /^(查看|View)$/u;
const ACCEPT_LABEL = /^(接受当前结果|Accept result)$/u;
const BACK_LABEL = /^(?:← )?(返回列表|Back)$/u;
const OPEN_SESSION_LABEL = /^(打开会话|Open session)$/u;
const MERGE_ATTENTION = /运行已完成，等待合并|Run completed — ready to merge/u;
const WAITING_HEADING = /待我处理|Needs you/u;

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
    throw new Error(`${label}: git ${args[0]} failed (exit ${result.status}): ${(result.stderr || result.stdout || result.error || '').trim().slice(0, 300)}`);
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

function seedBoostRequested(engine, { task, sessionId }) {
  return engine.startBoost({ task, sessionId, policy: {} }).id;
}

function seedBoostImproveFailed(engine, { task, sessionId }) {
  const run = engine.startBoost({ task, sessionId, policy: {} });
  engine.transition(run.id, { type: 'route', route: 'coder', reasoning: 'seed' });
  engine.transition(run.id, { type: 'round0_done', role: 'boost_worker_l0', status: 'completed', summary: 'Deterministic workbench seed: round 0.' });
  engine.transition(run.id, { type: 'improve_done', role: 'boost_improvement_worker', status: 'failed', summary: 'Deterministic workbench seed: improvement failed for a human gate.' });
  return run.id;
}

function seedBoostCompleted(engine, { task, sessionId }) {
  const run = engine.startBoost({ task, sessionId, policy: {} });
  engine.transition(run.id, { type: 'route', route: 'solo', reasoning: 'seed' });
  engine.transition(run.id, { type: 'solo_done' });
  return run.id;
}

function seedBoostAborted(engine, { task, sessionId }) {
  const run = engine.startBoost({ task, sessionId, policy: {} });
  engine.transition(run.id, { type: 'cancel' });
  return run.id;
}

/** Seed a completed Teamwork run with a real worktree, so merge attention is terminal-but-waiting. */
function seedTeamworkMerge(engine, { goal, sessionId, repo, pool }) {
  const run = engine.startTeamwork({ goal, sessionId, policy: { specPhase: 'off', victoryAudit: 'off' } });
  engine.transition(run.id, { type: 'start' });
  const promptDraft = `# Acceptance prompt draft\n\n${goal}\n`;
  const promptDraftHash = sha256(promptDraft);
  engine.transition(run.id, { type: 'draft_ready', promptDraft, promptDraftHash });
  const worktree = createTeamworkWorktree({ repositoryRoot: repo, runId: run.id, poolRoot: pool });
  writeFileSync(path.join(worktree.path, 'workbench-feature.txt'), 'workbench feature from the seeded worktree\n', 'utf8');
  gitOrThrow(worktree.path, ['add', '-A'], 'stage workbench feature');
  gitOrThrow(worktree.path, ['commit', '-q', '-m', 'feat: workbench seeded change'], 'commit workbench feature');
  engine.transition(run.id, { type: 'approve', promptDraftHash, worktree });
  engine.transition(run.id, { type: 'orchestrator_started', childId: 'seed-workbench-orchestrator' });
  engine.transition(run.id, { type: 'plan', milestones: [{ id: 'm1', title: 'deliver workbench feature', ownedFiles: ['workbench-feature.txt'], dependsOn: [] }] });
  engine.transition(run.id, { type: 'milestone_started', id: 'm1' });
  engine.transition(run.id, { type: 'milestone_review', id: 'm1', summary: 'Deterministic workbench seed: worker summary.' });
  const gates = ['teamwork_test_writer', 'teamwork_reviewer', 'teamwork_challenger'].map(role => ({ role, verdict: 'pass', findings: [], evidence: [] }));
  engine.transition(run.id, { type: 'gate_result', id: 'm1', gates });
  engine.transition(run.id, { type: 'final_gate_result', gates });
  engine.transition(run.id, { type: 'finalize' });
  const state = engine.get(run.id);
  if (state.state !== 'completed') throw new Error(`seed failed: teamwork run ended in ${state.state}, expected completed`);
  return { runId: run.id, worktree };
}

/** Read-only RunView projection from inside the authenticated browser page. */
async function readProductView(page, runId) {
  return page.evaluate(async (id) => {
    const response = await fetch(`/api/boost-teamwork/state?runId=${encodeURIComponent(id)}`, { credentials: 'same-origin' });
    const body = await response.json();
    return Array.isArray(body.runs) ? body.runs[0] ?? null : null;
  }, runId);
}

async function readAllRuns(page) {
  return page.evaluate(async () => {
    const response = await fetch('/api/boost-teamwork/state', { credentials: 'same-origin' });
    const body = await response.json();
    return Array.isArray(body.runs) ? body.runs : [];
  });
}

async function waitForProduct(page, runId, accept, label, timeoutMs = 30_000) {
  return waitFor(
    () => readProductView(page, runId),
    view => view !== null && accept(view),
    { timeoutMs, label },
  );
}

/** Dismiss the first-run preview notice and onboarding dialog, then wait for the composer. */
async function dismissStartupDialogs(page) {
  await page.waitForFunction(() => {
    const buttons = [...document.querySelectorAll('button')];
    const notice = buttons.some(button => /^(继续|Continue)$/u.test(button.textContent?.trim() ?? '') && !button.disabled);
    const composer = document.querySelector('[data-composer-input]');
    return notice || (composer !== null
      && composer.getAttribute('contenteditable') === 'true'
      && composer.closest('[inert]') === null);
  }, null, { timeout: 30_000 });
  let quietRounds = 0;
  for (let attempt = 0; attempt < 30; attempt += 1) {
    const notice = page.getByRole('button', { name: /^(继续|Continue)$/u }).first();
    if (await notice.isVisible().catch(() => false)) {
      await notice.click().catch(() => {});
      quietRounds = 0;
      await page.waitForTimeout(150);
      continue;
    }
    const dialogClose = page.locator('[role="dialog"] button[aria-label="关闭"], [role="dialog"] button[aria-label="Close"]').first();
    if (await dialogClose.isVisible().catch(() => false)) {
      await dialogClose.click().catch(() => {});
      quietRounds = 0;
      await page.waitForTimeout(150);
      continue;
    }
    const dialogDismiss = page.getByRole('dialog').getByRole('button', { name: /^(知道了|Got it)$/u }).first();
    if (await dialogDismiss.isVisible().catch(() => false)) {
      await dialogDismiss.click().catch(() => {});
      quietRounds = 0;
      await page.waitForTimeout(150);
      continue;
    }
    const ready = await page.locator('[data-composer-input]').first()
      .evaluate(element => element.getAttribute('contenteditable') === 'true' && element.closest('[inert]') === null)
      .catch(() => false);
    if (ready) {
      quietRounds += 1;
      if (quietRounds >= 4) break;
    } else {
      quietRounds = 0;
    }
    await page.waitForTimeout(200);
  }
  const composer = page.locator('[data-composer-input]').first();
  await composer.waitFor({ state: 'visible', timeout: 30_000 });
  await page.waitForFunction(
    element => element.getAttribute('contenteditable') === 'true' && element.closest('[inert]') === null,
    await composer.elementHandle(),
    { timeout: 30_000 },
  );
}

/** Create one live DSH session through the same Remote the Web UI uses. */
async function createLiveSession(page, { sessionId, cwd }) {
  const result = await page.evaluate(async ({ id, directory }) => {
    const response = await fetch('/api/session/create', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({
        type: 'client-request',
        rpcId: `acceptance-workbench-session-${id}`,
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

async function captureElement(ctx, locator, fileName) {
  const absolute = ctx.artifactPath(fileName);
  await locator.screenshot({ path: absolute });
  return relativeToRun(ctx, absolute);
}

async function sectionInfo(panel) {
  return panel.locator('[data-boost-teamwork="panel-section"]').evaluateAll(sections => sections.map(section => ({
    key: section.getAttribute('data-section'),
    heading: (section.firstElementChild?.textContent ?? '').trim(),
    runIds: [...section.querySelectorAll('[data-boost-teamwork="run-row"]')].map(row => row.getAttribute('data-run-id')),
  })));
}

async function rowInfo(panel) {
  return panel.locator('[data-boost-teamwork="run-row"]').evaluateAll(rows => rows.map(row => ({
    id: row.getAttribute('data-run-id'),
    tag: row.tagName.toLowerCase(),
    nestedButtons: row.querySelectorAll('button').length,
    title: row.querySelector('strong')?.getAttribute('title') ?? null,
    status: row.querySelector('[data-boost-teamwork="run-status"]')?.textContent ?? null,
    timeText: row.querySelector('time')?.textContent ?? null,
    timeTitle: row.querySelector('time')?.getAttribute('title') ?? null,
    text: (row.textContent ?? '').trim(),
  })));
}

async function backToList(panel) {
  const detail = panel.locator('[data-boost-teamwork="run-detail"]').first();
  if (!(await detail.isVisible().catch(() => false))) return;
  const back = detail.getByRole('button', { name: BACK_LABEL }).first();
  await back.click();
  await panel.locator('[data-boost-teamwork="run-row"]').first().waitFor({ state: 'visible', timeout: 30_000 });
}

async function clickRow(panel, row) {
  await row.waitFor({ state: 'visible', timeout: 30_000 });
  await row.scrollIntoViewIfNeeded();
  const box = await row.boundingBox();
  if (!box) throw new Error('run row has no layout box');
  await panel.page().mouse.click(box.x + box.width / 2, box.y + box.height / 2);
}

/** Switch the conversation through the real detail action, without requiring a sidebar session row. */
async function openSessionFromPanel(page, panel, runId) {
  const row = panel.locator(`[data-boost-teamwork="run-row"][data-run-id="${runId}"]`).first();
  await row.waitFor({ state: 'visible', timeout: 30_000 });
  await clickRow(panel, row);
  const detail = panel.locator('[data-boost-teamwork="run-detail"]').first();
  await detail.waitFor({ state: 'visible', timeout: 30_000 });
  await detail.getByRole('button', { name: OPEN_SESSION_LABEL }).first().click();
  await panel.waitFor({ state: 'hidden', timeout: 30_000 }).catch(() => {});
}

function byAttentionAge(a, b) {
  return (b.updatedAt ?? 0) - (a.updatedAt ?? 0);
}

export default {
  id: 'workbench-ui',
  title: 'Real DSH and Chromium render the workbench icon, exclusive groups, passive rows and a single-line attention pointer',
  layer: 'deterministic',
  model: { kind: 'none' },
  requires: { dsh: true },
  async run(ctx) {
    const sandbox = createSandbox({ tarball: ctx.tarball, cli: process.env.DSH_CLI });
    ctx.defer(() => sandbox.stop());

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

    const mainSessionId = `session-${randomUUID()}`;
    const quietSessionId = `session-${randomUUID()}`;
    const engine = new Orchestrator({ stateDir: path.join(sandbox.home, 'boost-teamwork') });

    const boostRunning = seedBoostRequested(engine, { task: 'ACCEPTANCE-WORKBENCH-RUNNING', sessionId: mainSessionId });
    const boostDone = seedBoostCompleted(engine, { task: 'ACCEPTANCE-WORKBENCH-DONE', sessionId: mainSessionId });
    const boostAborted = seedBoostAborted(engine, { task: 'ACCEPTANCE-WORKBENCH-ABORTED', sessionId: mainSessionId });
    const boostGate = seedBoostImproveFailed(engine, { task: 'ACCEPTANCE-WORKBENCH-GATE', sessionId: mainSessionId });
    const teamworkMerge = seedTeamworkMerge(engine, { goal: 'ACCEPTANCE-WORKBENCH-MERGE', sessionId: mainSessionId, repo, pool });
    const quietRun = seedBoostRequested(engine, { task: 'ACCEPTANCE-WORKBENCH-QUIET', sessionId: quietSessionId });

    const mainRuns = [boostRunning, boostDone, boostAborted, boostGate, teamworkMerge.runId];
    const seedDoc = {
      modelCalls: 0,
      mainSessionId,
      quietSessionId,
      runs: {
        boostRunning,
        boostDone,
        boostAborted,
        boostGate,
        teamworkMerge: teamworkMerge.runId,
        quietRun,
      },
      seedMethod: 'Orchestrator Boost/Teamwork transitions; one real worktree/commit; no model calls.',
      expected: {
        waiting: [boostGate, teamworkMerge.runId],
        running: [boostRunning, quietRun],
        finished: [boostDone, boostAborted],
      },
    };
    const seedCitation = ctx.record('seed-state.json', seedDoc);
    engine.dispose();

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
    await page.setViewportSize({ width: 1440, height: 900 });
    await dismissStartupDialogs(page);

    const sessionProvisioning = {
      main: await createLiveSession(page, { sessionId: mainSessionId, cwd: workspaceCwd }),
      quiet: await createLiveSession(page, { sessionId: quietSessionId, cwd: workspaceCwd }),
    };
    await page.reload();
    await dismissStartupDialogs(page);

    // Recovered runs must all be live before the UI workbench reads them.
    await waitFor(
      async () => Promise.all(mainRuns.map(id => readProductView(page, id))),
      views => views.length === mainRuns.length
        && views.every(view => view && view.live === true),
      { timeoutMs: 30_000, label: 'six seeded runs recovered live' },
    );
    await dismissStartupDialogs(page);

    // The sidebar entry is the passive workbench entry; its icon must be the inline monochrome glyph.
    const sidebarEntry = page.getByRole('button', { name: 'Boost + Teamwork', exact: true }).first();
    await sidebarEntry.waitFor({ state: 'visible', timeout: 30_000 });
    const icon = await sidebarEntry.evaluate((element) => {
      const svg = element.querySelector('svg');
      const text = (element.textContent ?? '').trim();
      return {
        tag: svg ? svg.tagName.toLowerCase() : null,
        width: svg?.getAttribute('width') ?? null,
        height: svg?.getAttribute('height') ?? null,
        viewBox: svg?.getAttribute('viewBox') ?? null,
        fill: svg?.getAttribute('fill') ?? null,
        stroke: svg?.getAttribute('stroke') ?? null,
        strokeWidth: svg?.getAttribute('stroke-width') ?? null,
        ariaHidden: svg?.getAttribute('aria-hidden') ?? null,
        shapeCount: svg ? svg.querySelectorAll('path,circle').length : 0,
        hasTileOrGradient: svg ? svg.querySelectorAll('rect,linearGradient,radialGradient,image').length > 0 : false,
        hasEmoji: /⚡/u.test(text),
        label: text,
      };
    });
    const sidebarShot = await captureElement(ctx, sidebarEntry, 'sidebar-icon.png');
    const iconDoc = { icon, sidebarShot, sidebarEntryVisible: await sidebarEntry.isVisible() };
    const iconCitation = ctx.record('sidebar-icon.json', iconDoc);

    // The sidebar entry opens the workbench even when no seeded session is listed yet.
    await sidebarEntry.click();
    const panel = page.locator('[data-boost-teamwork="panel"]').first();
    await panel.waitFor({ state: 'visible', timeout: 30_000 });
    await panel.locator('[data-boost-teamwork="run-row"]').first().waitFor({ state: 'visible', timeout: 30_000 });
    // Switch to the main seeded conversation through the real detail action.
    await openSessionFromPanel(page, panel, boostRunning);

    const runbar = page.locator('[data-boost-teamwork="runbar"]').first();
    await runbar.waitFor({ state: 'visible', timeout: 30_000 });
    const allViews = await readAllRuns(page);
    const liveMain = allViews.filter(view => view.sessionId === mainSessionId);
    const ended = view => view.state === 'completed' || view.state === 'aborted';
    const expectedAttention = liveMain.filter(view => view.attention && view.sessionId === mainSessionId).sort(byAttentionAge);
    const expectedPrimary = expectedAttention[0]?.id ?? null;
    const runbarInfo = {
      rows: await runbar.locator('[data-boost-teamwork="runbar-row"]').evaluateAll(rows => rows.map(row => ({
        id: row.getAttribute('data-run-id'),
        text: (row.textContent ?? '').trim(),
      }))),
      buttons: await runbar.locator('button').evaluateAll(buttons => buttons.map(button => ({
        label: (button.getAttribute('aria-label') || button.textContent || '').trim(),
      }))),
      hasTimeline: await runbar.locator('ol').count() > 0,
      hasExpandControl: await runbar.locator('[aria-expanded]').count() > 0,
      expectedPrimary,
      expectedAttentionIds: expectedAttention.map(view => view.id),
    };
    const runbarShot = await captureElement(ctx, runbar, 'runbar-attention.png');
    const runbarCitation = ctx.record('runbar-attention.json', runbarInfo);

    // Clicking View must open the workbench and focus the same run.
    await runbar.getByRole('button', { name: VIEW_LABEL }).first().click();
    await panel.waitFor({ state: 'visible', timeout: 30_000 });
    const focusedDetail = panel.locator('[data-boost-teamwork="run-detail"]').first();
    await focusedDetail.waitFor({ state: 'visible', timeout: 30_000 });
    const focusedRunId = await focusedDetail.getAttribute('data-run-id');
    const detailShot = await captureElement(ctx, panel, 'detail-focused.png');
    const focusCitation = ctx.record('detail-focused.json', { focusedRunId, expectedPrimary, detailShot });

    await backToList(panel);

    // Workbench list: exclusive groups and passive rows.
    const sections = await sectionInfo(panel);
    const rows = await rowInfo(panel);
    const panelProbe = await panel.evaluate((element) => ({
      maxWidth: getComputedStyle(element).maxWidth,
      width: element.getBoundingClientRect().width,
      scrollWidth: element.scrollWidth,
      clientWidth: element.clientWidth,
    }));
    const listShot = await captureElement(ctx, panel, 'workbench-list.png');
    const listDoc = {
      sections,
      rows,
      panelProbe,
      expected: { waiting: seedDoc.expected.waiting, running: seedDoc.expected.running, finished: seedDoc.expected.finished },
    };
    const listCitation = ctx.record('workbench-list.json', listDoc);

    const groupedIds = sections.flatMap(section => section.runIds);
    const mergedRow = rows.find(row => row.id === teamworkMerge.runId);
    const groupingProven = sections.length === 3
      && sections[0].key === 'panel.section.waiting' && sections[0].runIds.length === 2
      && sections[1].key === 'panel.section.running' && sections[1].runIds.length === 2
      && sections[2].key === 'panel.section.ended' && sections[2].runIds.length === 2
      && new Set(groupedIds).size === 6 && groupedIds.length === 6
      && groupedIds.includes(boostRunning) && groupedIds.includes(quietRun)
      && groupedIds.includes(boostDone) && groupedIds.includes(boostAborted)
      && sections.every(section => WAITING_HEADING.test(section.heading) || section.key !== 'panel.section.waiting')
      && panelProbe.maxWidth === '1040px'
      && sections[0].runIds.includes(teamworkMerge.runId);
    const passiveProven = rows.every(row => row.tag === 'button' && row.nestedButtons === 0 && !/(批准并开始|继续改进|接受当前结果|终止运行|重试|合并到基线分支|清理工作树|Approve|Accept result|Stop run|Merge into base|Clean up)/u.test(row.text))
      && rows.every(row => typeof row.title === 'string' && row.title.length > 0)
      && rows.every(row => typeof row.timeText === 'string' && row.timeText.length > 0 && !/\d{2}:\d{2}:\d{2}/u.test(row.timeText))
      && rows.every(row => typeof row.timeTitle === 'string' && row.timeTitle.length > 0)
      && mergedRow?.status !== null && MERGE_ATTENTION.test(mergedRow?.status ?? '');
    const uiBeforeShot = listShot;

    // Narrow viewport: the workbench stays within the main column and does not overflow horizontally.
    await page.setViewportSize({ width: 1024, height: 800 });
    await page.waitForTimeout(250);
    const narrowProbe = await panel.evaluate((element) => ({
      width: element.getBoundingClientRect().width,
      scrollWidth: element.scrollWidth,
      clientWidth: element.clientWidth,
      overflowX: getComputedStyle(element).overflowX,
    }));
    const narrowShot = await captureElement(ctx, panel, 'workbench-list-1024.png');
    const narrowCitation = ctx.record('narrow-viewport.json', { narrowProbe, narrowShot });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.waitForTimeout(150);

    // Real action from detail: accepting the Boost improvement gate moves that run to Finished.
    const gateRow = panel.locator(`[data-boost-teamwork="run-row"][data-run-id="${boostGate}"]`).first();
    await clickRow(panel, gateRow);
    const gateDetail = panel.locator('[data-boost-teamwork="run-detail"]').first();
    await gateDetail.waitFor({ state: 'visible', timeout: 30_000 });
    const gateDetailBefore = await gateDetail.innerText();
    const gateShotBefore = await captureElement(ctx, panel, 'detail-gate-before-accept.png');
    await gateDetail.getByRole('button', { name: ACCEPT_LABEL }).first().click();
    const acceptedView = await waitForProduct(
      page,
      boostGate,
      view => view.state === 'completed' && view.attention === null,
      'accepted Boost gate completed with no attention',
    );
    await gateDetail.getByRole('button', { name: ACCEPT_LABEL }).waitFor({ state: 'detached', timeout: 30_000 }).catch(() => {});
    await backToList(panel);
    const sectionsAfter = await sectionInfo(panel);
    const rowsAfter = await rowInfo(panel);
    const acceptShot = await captureElement(ctx, panel, 'workbench-list-after-accept.png');
    const acceptDoc = {
      runId: boostGate,
      detailBeforeHadAccept: ACCEPT_LABEL.test(gateDetailBefore.match(/(?:接受当前结果|Accept result)/u)?.[0] ?? ''),
      detailShotBeforeAccept: gateShotBefore,
      productAfter: { state: acceptedView.state, attention: acceptedView.attention },
      sections: sectionsAfter,
      rows: rowsAfter,
      screenshot: acceptShot,
    };
    const acceptCitation = ctx.record('accept-from-detail.json', acceptDoc);
    const afterWaiting = sectionsAfter.find(section => section.key === 'panel.section.waiting')?.runIds ?? [];
    const afterFinished = sectionsAfter.find(section => section.key === 'panel.section.ended')?.runIds ?? [];
    const actionProven = acceptedView.state === 'completed' && acceptedView.attention === null
      && sectionsAfter.find(section => section.key === 'panel.section.waiting')?.runIds.length === 1
      && !afterWaiting.includes(boostGate)
      && afterFinished.includes(boostGate)
      && sectionsAfter.find(section => section.key === 'panel.section.running')?.runIds.length === 2;

    // Quiet session: without attention, the composer shows one quiet running pointer.
    await openSessionFromPanel(page, panel, quietRun);
    const quietBar = page.locator('[data-boost-teamwork="runbar"]').first();
    await quietBar.waitFor({ state: 'visible', timeout: 30_000 });
    const quietInfo = {
      rows: await quietBar.locator('[data-boost-teamwork="runbar-row"]').evaluateAll(rows => rows.map(row => ({
        id: row.getAttribute('data-run-id'),
        text: (row.textContent ?? '').trim(),
      }))),
      buttons: await quietBar.locator('button').evaluateAll(buttons => buttons.map(button => (button.getAttribute('aria-label') || button.textContent || '').trim())),
      hasTimeline: await quietBar.locator('ol').count() > 0,
      hasExpandControl: await quietBar.locator('[aria-expanded]').count() > 0,
      expected: quietRun,
    };
    const quietShot = await captureElement(ctx, quietBar, 'runbar-quiet.png');
    const quietCitation = ctx.record('runbar-quiet.json', quietInfo);

    const quietProven = quietInfo.rows.length === 1
      && quietInfo.rows[0].id === quietRun
      && quietInfo.buttons.length === 1
      && /^(查看|View)$/u.test(quietInfo.buttons[0])
      && quietInfo.hasTimeline === false && quietInfo.hasExpandControl === false
      && !/(待我处理|另有 \d+ 项|more waiting|Approve|Accept result|Stop run|Merge into base|Clean up)/u.test(quietInfo.rows[0].text)
      && /等待路由|Routing/u.test(quietInfo.rows[0].text);

    // Dark theme: the sidebar glyph keeps currentColor and follows the host's dark-token color.
    const lightIconColor = await sidebarEntry.locator('svg').evaluate(svg => getComputedStyle(svg).color);
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.waitForTimeout(700);
    const darkTheme = await page.evaluate(() => ({
      dark: document.body.hasAttribute('data-ds-dark-theme'),
      bodyBackground: getComputedStyle(document.body).backgroundColor,
    }));
    const darkIconColor = await sidebarEntry.locator('svg').evaluate(svg => getComputedStyle(svg).color);
    const darkShot = await captureElement(ctx, sidebarEntry, 'sidebar-icon-dark.png');
    const darkCitation = ctx.record('sidebar-icon-dark.json', {
      lightIconColor, darkIconColor, darkTheme, darkShot,
    });
    await page.emulateMedia({ colorScheme: null });

    // Probe the installed plugin's Plugin Manager entry if this profile exposes it.
    const pluginManagerProbe = { attempted: false };
    try {
      const pluginsEntry = page.getByRole('button', { name: /^(插件|Plugins)$/u }).first();
      if (await pluginsEntry.isVisible().catch(() => false)) {
        pluginManagerProbe.attempted = true;
        await pluginsEntry.click();
        const entry = page.locator('[data-plugin-package="dsh-boost-teamwork"]').first();
        await entry.waitFor({ state: 'visible', timeout: 15_000 });
        pluginManagerProbe.entryVisible = true;
        pluginManagerProbe.icon = await entry.evaluate((element) => {
          const img = element.querySelector('img');
          return {
            hasImage: img !== null,
            src: img?.getAttribute('src') ?? null,
            complete: img?.complete ?? null,
            naturalWidth: img?.naturalWidth ?? null,
            naturalHeight: img?.naturalHeight ?? null,
          };
        });
        pluginManagerProbe.screenshot = await captureElement(ctx, entry, 'plugin-manager-entry.png');
      }
    } catch (error) {
      pluginManagerProbe.error = String(error?.message ?? error).slice(0, 300);
    }
    const pluginManagerCitation = ctx.record('plugin-manager-probe.json', pluginManagerProbe);

    const diagnostics = browser.diagnostics();

    ctx.check('ui.icon-sidebar', {
      title: 'The sidebar entry renders the inline monochrome merge glyph, not an emoji or a tile',
      expected: {
        svg: true, width: '16', height: '16', fill: 'none', stroke: 'currentColor', strokeWidth: '1.7',
        ariaHidden: 'true', shapeCount: 5, tileOrGradient: false, emoji: false, label: 'Boost + Teamwork',
      },
      actual: icon,
      evidence: [iconCitation, sidebarShot, seedCitation],
      status: icon.tag === 'svg' && icon.width === '16' && icon.height === '16' && icon.fill === 'none'
        && icon.stroke === 'currentColor' && icon.strokeWidth === '1.7' && icon.ariaHidden === 'true'
        && icon.shapeCount === 5 && icon.hasTileOrGradient === false && icon.hasEmoji === false
        && icon.label === 'Boost + Teamwork' && iconDoc.sidebarEntryVisible ? 'pass' : 'fail',
    });

    ctx.check('ui.groups-exclusive', {
      title: 'Waiting, Running and Finished are an exclusive partition of the six seeded runs, including terminal merge attention only in Waiting',
      expected: {
        waiting: seedDoc.expected.waiting,
        running: seedDoc.expected.running,
        finished: seedDoc.expected.finished,
        allRunIdsOnce: true,
      },
      actual: { sections, rows: rows.map(row => ({ id: row.id, title: row.title, status: row.status })), panelProbe },
      evidence: [listCitation, uiBeforeShot, seedCitation],
      status: groupingProven ? 'pass' : 'fail',
    });

    ctx.check('ui.rows-passive', {
      title: 'Workbench rows are passive full-row buttons with relative time and attention status, without inline decision controls',
      expected: {
        rowTag: 'button', nestedButtons: 0, inlineActionButtons: 0,
        mergeRowStatusMatchesAttention: true, relativeTimeWithoutSeconds: true, panelMaxWidth: '1040px',
      },
      actual: { rows, mergedRow, groupedIdCount: new Set(groupedIds).size, totalGroupedIds: groupedIds.length },
      evidence: [listCitation, uiBeforeShot],
      status: passiveProven ? 'pass' : 'fail',
    });

    ctx.check('ui.runbar-single-attention', {
      title: 'The composer dock shows one attention pointer for the newest waiting run, summarizes the rest, and has no actions, timeline or expander',
      expected: { rows: 1, primary: expectedPrimary, moreWaiting: 1, buttons: ['查看 or View'], actions: 0, timeline: false, expand: false },
      actual: runbarInfo,
      evidence: [runbarCitation, runbarShot],
      status: runbarInfo.rows.length === 1
        && runbarInfo.rows[0].id === expectedPrimary
        && runbarInfo.buttons.length === 1 && VIEW_LABEL.test(runbarInfo.buttons[0].label)
        && /另有 1 项待处理|1 more waiting/u.test(runbarInfo.rows[0].text)
        && runbarInfo.hasTimeline === false && runbarInfo.hasExpandControl === false
        && !/(批准并开始|继续改进|接受当前结果|终止运行|重试|合并到基线分支|清理工作树|Approve & start|Accept result|Stop run|Retry|Merge into base|Clean up)/u.test(runbarInfo.rows[0].text)
        ? 'pass' : 'fail',
    });

    ctx.check('ui.runbar-opens-detail', {
      title: 'Clicking the composer pointer opens the workbench and focuses the same run detail',
      expected: { focusedRunId: expectedPrimary, detailVisible: true },
      actual: { focusedRunId, expectedPrimary, detailShot },
      evidence: [focusCitation, detailShot],
      status: focusedRunId === expectedPrimary && focusedRunId !== null ? 'pass' : 'fail',
    });

    ctx.check('ui.detail-action-moves-group', {
      title: 'Accepting the Boost gate from the run detail reaches the Host, clears attention, and moves the run from Waiting to Finished',
      expected: {
        state: 'completed', attention: null, waitingCount: 1, runningCount: 2, finishedCount: 3,
        movedOutOfWaiting: true, movedIntoFinished: true,
      },
      actual: { productAfter: acceptDoc.productAfter, sections: sectionsAfter, rows: rowsAfter.map(row => ({ id: row.id, status: row.status })) },
      evidence: [acceptCitation, acceptShot, seedCitation],
      status: actionProven && acceptDoc.detailBeforeHadAccept ? 'pass' : 'fail',
    });

    ctx.check('ui.quiet-running-pointer', {
      title: 'A session with only a running run shows one quiet pointer without attention, extra count, actions, timeline or expander',
      expected: { rows: 1, runId: quietRun, buttons: ['查看 or View'], attention: false, actions: 0, timeline: false },
      actual: quietInfo,
      evidence: [quietCitation, quietShot],
      status: quietProven ? 'pass' : 'fail',
    });

    ctx.check('ui.icon-dark', {
      title: 'The sidebar glyph follows the host dark theme through currentColor',
      expected: { darkTheme: true, iconColorChanged: true },
      actual: { darkTheme, lightIconColor, darkIconColor, darkShot },
      evidence: [darkCitation, darkShot],
      status: darkTheme.dark === true && darkIconColor !== lightIconColor ? 'pass' : 'fail',
    });

    ctx.check('ui.plugin-manager-icon', {
      title: 'Plugin Manager lists the installed plugin with the 36px SVG icon loaded',
      expected: { entryVisible: true, hasImage: true, complete: true, naturalWidth: 36, naturalHeight: 36 },
      actual: pluginManagerProbe,
      evidence: [pluginManagerCitation, ...(pluginManagerProbe.screenshot ? [pluginManagerProbe.screenshot] : [])],
      status: pluginManagerProbe.attempted === true && pluginManagerProbe.entryVisible === true
        && pluginManagerProbe.icon?.hasImage === true && pluginManagerProbe.icon?.complete === true
        && pluginManagerProbe.icon?.naturalWidth === 36 && pluginManagerProbe.icon?.naturalHeight === 36 ? 'pass' : 'fail',
    });

    ctx.check('ui.narrow-viewport', {
      title: 'At 1024px the workbench fits its content column without horizontal overflow',
      expected: { widthAtMost: 1024, scrollWidthAtMost: 1024, overflowX: 'auto' },
      actual: narrowProbe,
      evidence: [narrowCitation, narrowShot],
      status: narrowProbe.width <= 1024 && narrowProbe.scrollWidth <= narrowProbe.clientWidth + 1 ? 'pass' : 'fail',
    });

    const summary = {
      icon, runbar: runbarInfo, focus: { focusedRunId, expectedPrimary },
      sections, sectionsAfter, quiet: quietInfo, narrowProbe,
      diagnostics,
      sessionProvisioning,
      checks: {
        icon: icon.tag === 'svg' && !icon.hasEmoji,
        grouping: groupingProven,
        passiveRows: passiveProven,
        quiet: quietProven,
      },
    };
    ctx.record('workbench-summary.json', summary);
  },
};
