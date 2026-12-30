// Real isolated DSH + real Chromium + loopback scripted model.
// Exercises the approved /teamwork path: the browser submits /teamwork, the
// scripted model answers with the run id returned by bt_status and submits a
// draft through bt_teamwork_draft, the real Action Card is clicked in Chromium,
// the host creates a Git worktree and ORIGINAL_REQUEST.md, then real subagent
// dispatches run the spec phase (SPEC.md written through the native write tool)
// and the gate verification role records a host command in the product ledger.
//
// This is the scripted layer: it proves the real host, browser, worktree and
// artifact pipeline, not that a real model would make these decisions.
import path from 'node:path';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createSandbox } from '../../verify/sandbox.mjs';
import { openBrowserPage } from '../drivers/browser.mjs';
import { startScriptedModel, scriptedOverlayYaml, scriptedModelEnv } from '../model/index.mjs';
import {
  DRAFT_MARKER,
  DRAFT_TEXT,
  GATE_COMMAND,
  GOAL,
  GREETING_MODULE,
  GREETING_TEST,
  SPEC_MARKER,
  SPEC_TEXT,
  actionCardText,
  environmentValues,
  gateReportJson,
  lastToolResults,
  parseCommandEvidence,
  parseDraftResult,
  parseRunIdFromStatus,
  planReportJson,
  waitFor,
  waitForComposer,
} from '../support/teamwork-spec-flow.mjs';

function runGit(cwd, args) {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: 15_000,
    windowsHide: true,
  });
  return {
    status: result.status,
    stdout: typeof result.stdout === 'string' ? result.stdout : '',
    stderr: typeof result.stderr === 'string' ? result.stderr : '',
    error: result.error ? result.error.message : null,
  };
}

function normalizedPath(value) {
  return String(value ?? '').replace(/\\/g, '/').toLowerCase();
}

export default {
  id: 'teamwork-spec-ledger',
  title: 'Real DSH and Chromium approve a scripted Teamwork draft and produce a worktree SPEC.md and gate command ledger',
  layer: 'scripted',
  model: { kind: 'scripted', name: 'acceptance-scripted' },
  requires: { dsh: true },
  async run(ctx) {
    const modelEnv = scriptedModelEnv();
    const tracePath = ctx.artifactPath('scripted-flow-trace.jsonl');
    writeFileSync(tracePath, '', 'utf8');
    const traceCitation = path.relative(ctx.runDir, tracePath).replace(/\\/g, '/');
    const trace = (entry) => {
      try {
        appendFileSync(tracePath, `${JSON.stringify({ at: Date.now(), ...entry })}\n`, 'utf8');
      } catch { /* tracing never breaks the scenario */ }
    };

    // Mutable state owned by the scripted model for this run. It stores only
    // structural facts (run id, chosen tool call, phase), never prompt text.
    const flow = {
      stage: 'lead',
      runId: null,
      draftHash: null,
      idCounter: 0,
      retries: { plan: 0, report: 0, cmd: 0, specWrite: 0, worker: 0 },
      reportEvidence: new Map(),
    };
    let sandbox = null;
    const nextId = (tag) => `toolu_accept_${String(++flow.idCounter).padStart(3, '0')}_${tag}`;
    const hasTag = (id, tag) => typeof id === 'string'
      && id.startsWith('toolu_accept_')
      && id.endsWith(`_${tag}`);

    const runDirectory = () => (flow.runId && sandbox
      ? path.join(sandbox.home, 'boost-teamwork', 'runs', flow.runId)
      : null);
    const readRunState = () => {
      const directory = runDirectory();
      if (!directory) return null;
      try { return JSON.parse(readFileSync(path.join(directory, 'state.json'), 'utf8')); } catch { return null; }
    };
    const readRunJournal = () => {
      const directory = runDirectory();
      if (!directory) return [];
      try {
        return readFileSync(path.join(directory, 'journal.jsonl'), 'utf8')
          .split(/\r?\n/)
          .filter(Boolean)
          .map(line => JSON.parse(line));
      } catch { return []; }
    };

    const planTool = () => ({
      kind: 'tool',
      id: nextId('plan_report'),
      name: 'bt_submit_report',
      input: { run_id: flow.runId, json: planReportJson() },
      expectResultContains: 'report accepted',
    });
    const gateReportTool = (evidence, label) => {
      const id = nextId('gate_report');
      if (evidence) flow.reportEvidence.set(id, evidence);
      return {
        kind: 'tool',
        id,
        name: 'bt_submit_report',
        input: { run_id: flow.runId, json: gateReportJson(evidence, label) },
        expectResultContains: 'report accepted',
      };
    };
    const commandTool = () => ({
      kind: 'tool',
      id: nextId('gate_cmd'),
      name: 'bt_run_command',
      input: { run_id: flow.runId, cmd: GATE_COMMAND },
      expectResultContains: 'evidenceId=ev-',
    });
    const writeTool = (tag, filePath, content) => ({
      kind: 'tool',
      id: nextId(tag),
      name: 'write',
      input: { file_path: filePath, content },
    });
    const specWriteTool = (state) => {
      const artifactDir = state.worktree?.tw || path.join(state.worktree.path, '.agents', 'teamwork');
      return writeTool('spec_write', path.join(artifactDir, 'SPEC.md'), SPEC_TEXT);
    };
    const workerGreetTool = (state) => writeTool('worker_greet', path.join(state.worktree.path, 'greet.mjs'), GREETING_MODULE);
    const workerTestTool = (state) => writeTool('worker_test', path.join(state.worktree.path, 'greet.test.mjs'), GREETING_TEST);

    const decideLead = (pending) => {
      const statusResult = pending.find(result => hasTag(result.toolUseId, 'lead_status'));
      const draftResult = pending.find(result => hasTag(result.toolUseId, 'lead_draft'));
      if (pending.length === 0) {
        if (flow.stage === 'lead') {
          return { kind: 'tool', id: nextId('lead_status'), name: 'bt_status', input: {}, expectResultContains: 'teamwork-' };
        }
        // A host progress notice after the draft turn: short text, no tools.
        return { kind: 'text', text: 'Progress noted.' };
      }
      if (statusResult) {
        const runId = parseRunIdFromStatus(statusResult.text);
        if (runId) {
          flow.runId = runId;
          trace({ event: 'lead-run-id', runId, isError: statusResult.isError });
        }
      }
      if (!draftResult) {
        if (!flow.runId) return { kind: 'text', text: 'No Teamwork run is visible yet.' };
        return {
          kind: 'tool',
          id: nextId('lead_draft'),
          name: 'bt_teamwork_draft',
          input: { run_id: flow.runId, promptDraft: DRAFT_TEXT },
          expectResultContains: 'state=awaiting_approval',
        };
      }
      const { hash, state } = parseDraftResult(draftResult.text);
      if (state === 'awaiting_approval' && hash) {
        flow.draftHash = hash;
        flow.stage = 'awaiting-approval';
        return {
          kind: 'text',
          text: actionCardText({
            summary: 'I drafted the Teamwork prompt. The approval card is ready for you.',
            runId: flow.runId,
            promptDraftHash: hash,
          }),
        };
      }
      trace({ event: 'lead-draft-not-accepted', state, hasHash: !!hash, isError: draftResult.isError });
      return { kind: 'text', text: 'The Teamwork draft could not be submitted; waiting for review.' };
    };

    const decideRestricted = (pending, hasExec) => {
      const report = pending.find(result => hasTag(result.toolUseId, 'gate_report'));
      if (!hasExec) {
        if (!report) return gateReportTool(null, 'read-only review');
        if (!report.isError && /report accepted/i.test(report.text)) {
          return { kind: 'text', text: 'Read-only review submitted.' };
        }
        if (flow.retries.report < 3) {
          flow.retries.report += 1;
          trace({ event: 'retry-readonly-report', retry: flow.retries.report });
          return gateReportTool(null, 'read-only review');
        }
        return { kind: 'text', text: 'Read-only review report was rejected.' };
      }
      if (report) {
        if (!report.isError && /report accepted/i.test(report.text)) {
          return { kind: 'text', text: 'Verification submitted.' };
        }
        const evidence = flow.reportEvidence.get(report.toolUseId) || null;
        if (!evidence) {
          // A gate roles that requires command evidence rejected an evidence-free
          // report; record a real host command before submitting again.
          if (flow.retries.cmd < 3) {
            flow.retries.cmd += 1;
            trace({ event: 'gate-command-after-rejected-report', retry: flow.retries.cmd });
            return commandTool();
          }
          return { kind: 'text', text: 'Verification report was rejected without command evidence.' };
        }
        if (flow.retries.report < 3) {
          flow.retries.report += 1;
          trace({ event: 'retry-verification-report', retry: flow.retries.report });
          return gateReportTool(evidence, 'verification');
        }
        return { kind: 'text', text: 'Verification report was rejected.' };
      }
      const command = pending.find(result => hasTag(result.toolUseId, 'gate_cmd'));
      if (command) {
        const evidence = parseCommandEvidence(command.text);
        if (!command.isError && evidence && evidence.exitCode === 0) {
          return gateReportTool({
            evidenceId: evidence.evidenceId,
            summary: `${GATE_COMMAND} exited 0`,
            cmd: GATE_COMMAND,
            exitCode: 0,
          }, 'verification');
        }
        if (flow.retries.cmd < 3) {
          flow.retries.cmd += 1;
          trace({ event: 'retry-gate-command', retry: flow.retries.cmd });
          return commandTool();
        }
        return { kind: 'text', text: 'The gate command did not succeed.' };
      }
      return commandTool();
    };

    // A restricted child's first model request can race the host applying
    // tools.restrict, so it may advertise write/exec while the run is already in
    // the spec-review or gate phase. Submit a report through the allowed product
    // tool; for test-writer-style roles the host's fail-closed validation rejects
    // an evidence-free pass and the next (restricted) turn records a command.
    const decideGatePhase = (pending) => {
      const report = pending.find(result => hasTag(result.toolUseId, 'gate_report'));
      if (report) {
        if (!report.isError && /report accepted/i.test(report.text)) {
          return { kind: 'text', text: 'Gate report submitted.' };
        }
        const evidence = flow.reportEvidence.get(report.toolUseId) || null;
        if (!evidence) {
          if (flow.retries.cmd < 3) {
            flow.retries.cmd += 1;
            trace({ event: 'gate-command-after-racy-report', retry: flow.retries.cmd });
            return commandTool();
          }
          return { kind: 'text', text: 'Gate report was rejected without command evidence.' };
        }
        if (flow.retries.report < 3) {
          flow.retries.report += 1;
          trace({ event: 'retry-racy-gate-report', retry: flow.retries.report });
          return gateReportTool(evidence, 'verification');
        }
        return { kind: 'text', text: 'Gate report was rejected.' };
      }
      const command = pending.find(result => hasTag(result.toolUseId, 'gate_cmd'));
      if (command) {
        const evidence = parseCommandEvidence(command.text);
        if (!command.isError && evidence && evidence.exitCode === 0) {
          return gateReportTool({
            evidenceId: evidence.evidenceId,
            summary: `${GATE_COMMAND} exited 0`,
            cmd: GATE_COMMAND,
            exitCode: 0,
          }, 'verification');
        }
        if (flow.retries.cmd < 3) {
          flow.retries.cmd += 1;
          trace({ event: 'retry-racy-gate-command', retry: flow.retries.cmd });
          return commandTool();
        }
        return { kind: 'text', text: 'Gate command did not succeed.' };
      }
      return gateReportTool(null, 'gate review');
    };

    const decideWorkerOrOrchestrator = (state, pending) => {
      const planResult = pending.find(result => hasTag(result.toolUseId, 'plan_report'));
      if (planResult) {
        if (!planResult.isError && /report accepted/i.test(planResult.text)) {
          return { kind: 'text', text: 'Structured plan submitted.' };
        }
        if (flow.retries.plan < 3) {
          flow.retries.plan += 1;
          trace({ event: 'retry-plan-report', retry: flow.retries.plan });
          return planTool();
        }
        return { kind: 'text', text: 'The plan report was rejected.' };
      }
      const specWrite = pending.find(result => hasTag(result.toolUseId, 'spec_write'));
      if (specWrite) {
        if (!specWrite.isError) return { kind: 'text', text: 'SPEC.md written.' };
        if (flow.retries.specWrite < 2) {
          flow.retries.specWrite += 1;
          trace({ event: 'retry-spec-write', retry: flow.retries.specWrite });
          return specWriteTool(state);
        }
        return { kind: 'text', text: 'SPEC.md write failed.' };
      }
      const greetWrite = pending.find(result => hasTag(result.toolUseId, 'worker_greet'));
      if (greetWrite) {
        if (!greetWrite.isError) return workerTestTool(state);
        if (flow.retries.worker < 2) {
          flow.retries.worker += 1;
          trace({ event: 'retry-worker-greet', retry: flow.retries.worker });
          return workerGreetTool(state);
        }
        return { kind: 'text', text: 'Worker greeting write failed.' };
      }
      const testWrite = pending.find(result => hasTag(result.toolUseId, 'worker_test'));
      if (testWrite) {
        return { kind: 'text', text: testWrite.isError ? 'Worker test write failed.' : 'Implemented greet.mjs and greet.test.mjs.' };
      }

      if (!state || state.mode !== 'teamwork') {
        trace({ event: 'child-no-run-state' });
        return { kind: 'text', text: 'Run state is unavailable.' };
      }
      if (!state.worktree || typeof state.worktree.path !== 'string') {
        return { kind: 'text', text: 'No worktree is available.' };
      }
      if (!Array.isArray(state.milestones) || state.milestones.length === 0) return planTool();
      if (state.specRequired && !state.specApproved
        && (state.specRounds || 0) <= (state.specReviewedRounds || 0)) {
        return specWriteTool(state);
      }
      if (state.specApproved && !state.planRevalidated
        && state.milestones.every(milestone => milestone.state === 'planned')) {
        return planTool();
      }
      const workerReady = state.milestones.some(milestone => ['planned', 'active', 'needs_revision', 'repairing'].includes(milestone.state));
      if (workerReady) return workerGreetTool(state);
      if (state.finalRepairPending) return { kind: 'text', text: 'No further scripted changes.' };
      return { kind: 'text', text: 'No scripted action for this run state.' };
    };

    const decide = (request) => {
      if (request.kind !== 'main') return { kind: 'text', text: 'Scripted auxiliary response.' };
      const pending = lastToolResults(request.messages);
      const historyIds = Array.isArray(request.toolResults) ? request.toolResults.map(result => result.toolUseId) : [];
      const isLeadId = (id) => hasTag(id, 'lead_status') || hasTag(id, 'lead_draft');
      const isLead = pending.some(result => isLeadId(result.toolUseId))
        || historyIds.some(isLeadId)
        || flow.stage === 'lead';
      const offered = request.offeredTools;
      const hasWrite = offered.some(name => ['write', 'edit', 'apply_patch'].includes(name));
      const hasExec = offered.some(name => ['pwsh', 'bash', 'shell', 'terminal_send', 'terminal_open'].includes(name));
      const state = readRunState();
      const milestones = state && Array.isArray(state.milestones) ? state.milestones : [];
      const allMilestonesApproved = milestones.length > 0 && milestones.every(milestone => milestone.state === 'approved');
      const specReviewing = !!state && state.mode === 'teamwork'
        && state.specRequired === true && state.specApproved !== true
        && (state.specRounds || 0) > (state.specReviewedRounds || 0);
      const gateWaiting = !!state && state.mode === 'teamwork' && state.state === 'orchestrating'
        && (milestones.some(milestone => milestone.state === 'in_review')
          || (allMilestonesApproved && state.finalGatePassed !== true && state.finalRepairPending !== true));
      trace({
        event: 'request',
        sequence: request.sequence,
        kind: request.kind,
        isLead,
        hasWrite,
        hasExec,
        pending: pending.map(result => result.toolUseId),
        pendingErrors: pending.filter(result => result.isError).map(result => ({ toolUseId: result.toolUseId, text: result.text.slice(0, 160) })),
        messageCount: Array.isArray(request.messages) ? request.messages.length : null,
        runId: flow.runId,
        runState: state ? state.state : null,
        specRounds: state ? state.specRounds : null,
        specReviewedRounds: state ? state.specReviewedRounds : null,
        milestones: state && Array.isArray(state.milestones) ? state.milestones.map(milestone => milestone.state) : null,
        specReviewing,
        gateWaiting,
      });
      if (isLead) return decideLead(pending);
      if (!flow.runId) {
        trace({ event: 'child-without-run-id' });
        return { kind: 'text', text: 'No Teamwork run id is available.' };
      }
      if (!hasWrite) return decideRestricted(pending, hasExec);
      if (gateWaiting || specReviewing) return decideGatePhase(pending);
      return decideWorkerOrOrchestrator(state, pending);
    };

    let model;
    try {
      model = await startScriptedModel({
        respond: ({ request }) => {
          try {
            return decide(request);
          } catch (error) {
            trace({ event: 'scripted-decision-error', name: error?.name ?? 'Error', message: String(error?.message ?? error).slice(0, 240) });
            return { kind: 'text', text: 'Scripted model fallback.' };
          }
        },
      });
    } catch (error) {
      throw Object.assign(new Error(`scripted model endpoint could not start: ${error.message}`), { code: 'environment-invalid' });
    }
    ctx.defer(() => model.close());
    ctx.registerSecret(modelEnv.env.DSH_ACCEPTANCE_SCRIPTED_KEY);

    sandbox = createSandbox({ tarball: ctx.tarball, cli: process.env.DSH_CLI });
    ctx.defer(() => sandbox.stop());

    // The DSH session workspace is <documentsDirectory>/deepseek-harness/default-workspace.
    // A fixture Git repository there lets the product's /teamwork approval create a real
    // Git worktree; the repository and worktree stay under the sandbox run directory.
    const documents = path.join(sandbox.runDir, 'documents');
    const repo = path.join(documents, 'deepseek-harness', 'default-workspace');
    mkdirSync(repo, { recursive: true });
    writeFileSync(path.join(repo, 'README.md'), '# Acceptance fixture repository\n', 'utf8');
    for (const args of [
      ['init', '-q', '-b', 'main'],
      ['config', 'user.name', 'Acceptance Scripted'],
      ['config', 'user.email', 'acceptance@example.invalid'],
      ['add', '-A'],
      ['commit', '-q', '-m', 'fixture: initial commit'],
    ]) {
      const result = runGit(repo, args);
      if (result.status !== 0) {
        throw Object.assign(new Error(`fixture Git repository could not be prepared: git ${args[0]} failed${result.stderr ? `: ${result.stderr.trim().slice(0, 200)}` : ''}`), { code: 'environment-invalid' });
      }
    }

    const overlay = path.join(sandbox.runDir, 'scripted-model.patch.yml');
    writeFileSync(overlay, scriptedOverlayYaml({ port: model.port, workspaceDirectory: documents }), 'utf8');
    await sandbox.start({ extraPatches: [overlay], env: environmentValues(modelEnv) });
    const token = new URL(sandbox.url).searchParams.get('token');
    if (token) ctx.registerSecret(token);

    const browser = await openBrowserPage({ url: sandbox.url });
    ctx.defer(() => browser.close());
    const page = browser.page;
    const composer = await waitForComposer(page);
    await composer.fill(`/teamwork [spec=on] ${GOAL}`);
    await composer.press('Enter');

    const runId = await waitFor(() => {
      try {
        const runsRoot = path.join(sandbox.home, 'boost-teamwork', 'runs');
        const entry = readdirSync(runsRoot, { withFileTypes: true })
          .find(item => item.isDirectory() && item.name.startsWith('teamwork-'));
        return entry ? entry.name : null;
      } catch { return null; }
    }, value => typeof value === 'string' && value.length > 0, { timeoutMs: 30_000, label: 'Teamwork run directory' });
    if (!flow.runId) flow.runId = runId;
    const statePath = path.join(sandbox.home, 'boost-teamwork', 'runs', runId, 'state.json');
    const journalPath = path.join(sandbox.home, 'boost-teamwork', 'runs', runId, 'journal.jsonl');
    const readStateFile = () => { try { return JSON.parse(readFileSync(statePath, 'utf8')); } catch { return null; } };
    const readJournalFile = () => {
      try {
        return readFileSync(journalPath, 'utf8').split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
      } catch { return []; }
    };

    await waitFor(readStateFile, state => state && state.state === 'awaiting_approval', {
      timeoutMs: 45_000,
      label: 'Teamwork draft awaiting approval',
    });

    const card = page.locator('[data-boost-teamwork="decision-card"]').first();
    const approveButton = card.getByRole('button', { name: /Approve & start|批准并开始/ }).first();
    await approveButton.waitFor({ state: 'visible', timeout: 45_000 });
    await approveButton.scrollIntoViewIfNeeded().catch(() => {});

    const beforeState = readStateFile();
    const beforeJournal = readJournalFile();
    const worktreePool = path.dirname(repo);
    const expectedWorktreePath = path.join(worktreePool, '.teamwork-worktrees', runId);
    const before = {
      runId,
      state: beforeState.state,
      promptDraftHash: beforeState.promptDraftHash ?? null,
      promptDraftStoredMarker: typeof beforeState.promptDraft === 'string' && beforeState.promptDraft.includes(DRAFT_MARKER),
      worktree: beforeState.worktree ?? null,
      journalTypes: beforeJournal.map(event => event.type),
      draftReadyEvents: beforeJournal.filter(event => event.type === 'draft_ready').length,
      approveEvents: beforeJournal.filter(event => event.type === 'approve').length,
      worktreeDirectoryExists: existsSync(expectedWorktreePath),
      cardVisible: await card.isVisible().catch(() => false),
      approveButtonVisible: await approveButton.isVisible().catch(() => false),
      approveButtonLabel: (await approveButton.innerText().catch(() => '')).trim(),
    };
    const beforeCitation = ctx.record('approval-before.json', before);
    const beforeShotAbs = ctx.artifactPath('teamwork-action-card-before.png');
    await page.screenshot({ path: beforeShotAbs, fullPage: false });
    const beforeShotCitation = path.relative(ctx.runDir, beforeShotAbs).replace(/\\/g, '/');

    flow.stage = 'approved-by-browser';
    await approveButton.click();
    await waitFor(readStateFile, state => state && state.worktree && typeof state.worktree.path === 'string', {
      timeoutMs: 30_000,
      label: 'product-created Teamwork worktree',
    });
    const afterApproveState = readStateFile();
    const worktree = afterApproveState.worktree;
    const artifactDir = worktree.tw || path.join(worktree.path, '.agents', 'teamwork');
    const requestFile = path.join(artifactDir, 'ORIGINAL_REQUEST.md');
    const specFile = path.join(artifactDir, 'SPEC.md');
    const afterApprove = {
      state: afterApproveState.state,
      worktreePath: worktree.path,
      worktreeBranch: worktree.branch ?? null,
      approveEvents: readJournalFile().filter(event => event.type === 'approve').length,
      worktreeDirectoryExists: existsSync(worktree.path),
      worktreeGitEntryExists: existsSync(path.join(worktree.path, '.git')),
    };
    const afterCitation = ctx.record('approval-after.json', afterApprove);

    let requestFileReady = false;
    try {
      await waitFor(() => existsSync(requestFile), value => value === true, { timeoutMs: 15_000, label: 'ORIGINAL_REQUEST.md' });
      requestFileReady = true;
    } catch (error) {
      trace({ event: 'wait-timeout', label: 'ORIGINAL_REQUEST.md', message: error.message });
    }

    let specFileReady = false;
    try {
      await waitFor(() => existsSync(specFile), value => value === true, { timeoutMs: 60_000, label: 'SPEC.md' });
      specFileReady = true;
    } catch (error) {
      trace({ event: 'wait-timeout', label: 'SPEC.md', message: error.message });
    }

    let terminalReached = false;
    try {
      await waitFor(readStateFile, state => state && ['completed', 'aborted', 'awaiting_human'].includes(state.state), {
        timeoutMs: 90_000,
        label: 'terminal Teamwork state',
      });
      terminalReached = true;
    } catch (error) {
      trace({ event: 'wait-timeout', label: 'terminal Teamwork state', message: error.message });
    }

    const finalState = readStateFile() || {};
    const journal = readJournalFile();
    const facts = model.facts();
    const diagnostics = browser.diagnostics();
    const requestContent = requestFileReady && existsSync(requestFile) ? readFileSync(requestFile, 'utf8') : null;
    const specContent = specFileReady && existsSync(specFile) ? readFileSync(specFile, 'utf8') : null;

    const projectRoot = worktree.repositoryRoot || repo;
    const expectedBranch = `teamwork/${runId.replace(/^teamwork-/, '')}`;
    const worktreeList = runGit(projectRoot, ['worktree', 'list', '--porcelain']);
    const branchList = runGit(projectRoot, ['branch', '--list', expectedBranch]);
    const gitEvidence = {
      repositoryRoot: projectRoot,
      worktreePath: worktree.path,
      expectedBranch,
      worktreeListExitCode: worktreeList.status,
      worktreeList: worktreeList.stdout,
      branchListExitCode: branchList.status,
      branchList: branchList.stdout,
      worktreeGitEntryExists: existsSync(path.join(worktree.path, '.git')),
      worktreePathListed: worktreeList.stdout.split(/\r?\n/)
        .some(line => line.startsWith('worktree ') && normalizedPath(line.slice('worktree '.length)) === normalizedPath(worktree.path)),
      branchLineListed: worktreeList.stdout.split(/\r?\n/)
        .map(line => line.trim())
        .includes(`branch refs/heads/${expectedBranch}`),
      branchExists: branchList.status === 0 && branchList.stdout.split(/\r?\n/).some(line => line.trim().endsWith(expectedBranch)),
    };
    const gitCitation = ctx.record('git-worktree.json', gitEvidence);

    const requestEvidence = {
      path: path.relative(ctx.runDir, requestFile).replace(/\\/g, '/'),
      exists: requestFileReady && existsSync(requestFile),
      containsGoal: typeof requestContent === 'string' && requestContent.includes(GOAL),
      containsDraftMarker: typeof requestContent === 'string' && requestContent.includes(DRAFT_MARKER),
      content: requestContent,
    };
    const requestCitation = ctx.record('original-request.json', requestEvidence);

    const specEvidence = {
      path: path.relative(ctx.runDir, specFile).replace(/\\/g, '/'),
      exists: specFileReady && existsSync(specFile),
      containsSpecMarker: typeof specContent === 'string' && specContent.includes(SPEC_MARKER),
      containsGreetingRequirement: typeof specContent === 'string' && specContent.includes('greet.mjs'),
      content: specContent,
    };
    const specCitation = ctx.record('spec-document.json', specEvidence);

    const ledger = Array.isArray(finalState.commandEvidence) ? finalState.commandEvidence : [];
    const journalCommandEvents = journal.filter(event => event.type === 'command_evidence');
    const successfulTestWriterEntries = ledger.filter(entry => entry.exitCode === 0
      && entry.role === 'teamwork_test_writer'
      && entry.cmd === GATE_COMMAND
      && /^ev-\d+$/.test(entry.evidenceId ?? '')
      && /^[a-f0-9]{64}$/.test(entry.stdoutSha256 ?? ''));
    const successfulJournalCommands = journalCommandEvents.filter(event => event.exitCode === 0
      && event.role === 'teamwork_test_writer'
      && event.cmd === GATE_COMMAND);
    const gateResultEvents = journal.filter(event => (event.type === 'gate_result' || event.type === 'final_gate_result')
      && Array.isArray(event.gates));
    const citedEvidenceIds = new Set();
    for (const event of gateResultEvents) {
      for (const gate of event.gates) {
        if (!gate || gate.role !== 'teamwork_test_writer' || !Array.isArray(gate.evidence)) continue;
        for (const item of gate.evidence) {
          if (item && typeof item.evidenceId === 'string') citedEvidenceIds.add(item.evidenceId);
        }
      }
    }
    const citedLedgerIds = successfulTestWriterEntries.filter(entry => citedEvidenceIds.has(entry.evidenceId)).map(entry => entry.evidenceId);
    const ledgerEvidence = {
      commandEvidence: ledger.map(entry => ({
        evidenceId: entry.evidenceId,
        cmd: entry.cmd,
        role: entry.role,
        milestone: entry.milestone ?? null,
        phase: entry.phase ?? null,
        exitCode: entry.exitCode,
        timedOut: entry.timedOut ?? null,
        stdoutSha256: entry.stdoutSha256 ?? null,
        stderrSha256: entry.stderrSha256 ?? null,
      })),
      journalCommandEvidenceEvents: journalCommandEvents.map(event => ({
        seq: event.seq,
        type: event.type,
        cmd: event.cmd,
        role: event.role,
        milestone: event.milestone ?? null,
        phase: event.phase ?? null,
        exitCode: event.exitCode,
        timedOut: event.timedOut ?? null,
        stdoutSha256: event.stdoutSha256 ?? null,
      })),
      testWriterEvidenceIdsCitedByGateReports: [...citedEvidenceIds],
      gateResultEventSeqs: gateResultEvents.map(event => event.seq),
    };
    const ledgerCitation = ctx.record('command-ledger.json', ledgerEvidence);

    const stateEvidence = {
      state: finalState.state ?? null,
      mode: finalState.mode ?? null,
      goal: finalState.goal ?? null,
      promptDraftHash: finalState.promptDraftHash ?? null,
      integrityMode: finalState.integrityMode ?? null,
      executionPath: finalState.executionPath ?? null,
      specRequired: finalState.specRequired ?? null,
      specApproved: finalState.specApproved ?? null,
      specRounds: finalState.specRounds ?? null,
      specReviewedRounds: finalState.specReviewedRounds ?? null,
      planRevalidated: finalState.planRevalidated ?? null,
      finalGatePassed: finalState.finalGatePassed ?? null,
      victoryRequired: finalState.victoryRequired ?? null,
      victoryPassed: finalState.victoryPassed ?? null,
      worktree: finalState.worktree ?? null,
      milestones: Array.isArray(finalState.milestones)
        ? finalState.milestones.map(milestone => ({ id: milestone.id, title: milestone.title, state: milestone.state, workerAttempts: milestone.workerAttempts, gateRounds: milestone.gateRounds }))
        : [],
      commandEvidence: ledgerEvidence.commandEvidence,
    };
    const stateCitation = ctx.record('product-state.json', stateEvidence);

    const journalSummary = {
      eventTypes: journal.map(event => event.type),
      events: journal,
    };
    const journalCitation = ctx.record('product-journal.json', journalSummary);

    const toolNames = facts.toolUses.map(use => use.name);
    const useNameById = new Map(facts.toolUses.map(use => [use.id, use.name]));
    const resultsWithNames = facts.toolResults.map(result => ({
      toolUseId: result.toolUseId,
      toolName: useNameById.get(result.toolUseId) ?? null,
      isError: result.isError,
      matchedMarker: result.matchedMarker,
    }));
    const matchedResult = (name) => resultsWithNames.some(result => result.toolName === name && !result.isError && result.matchedMarker === true);
    const writeResults = resultsWithNames.filter(result => result.toolName === 'write');
    const writeToolSucceeded = toolNames.includes('write') && writeResults.length > 0 && writeResults.every(result => result.isError === false);

    let bodyText = '';
    try { bodyText = await page.locator('body').innerText(); } catch { /* page may be closing */ }
    const afterShotAbs = ctx.artifactPath('teamwork-run-after.png');
    await page.screenshot({ path: afterShotAbs, fullPage: false }).catch(() => {});
    const afterShotCitation = path.relative(ctx.runDir, afterShotAbs).replace(/\\/g, '/');
    const uiEvidence = {
      actionCardVisibleBeforeClick: before.cardVisible,
      approveButtonVisibleBeforeClick: before.approveButtonVisible,
      approveButtonLabel: before.approveButtonLabel,
      approveClickedInBrowser: true,
      diagnostics,
      terminalStateTextVisible: typeof finalState.state === 'string' && bodyText.includes(finalState.state),
      pageTitle: await page.title().catch(() => ''),
    };
    const uiCitation = ctx.record('ui-observation.json', uiEvidence);
    const modelCitation = ctx.record('model-facts.json', facts);

    const expectedPluginTools = ['bt_status', 'bt_teamwork_draft', 'bt_submit_report', 'bt_run_command'];
    const pluginToolsOffered = expectedPluginTools.every(name => facts.offeredTools.includes(name));
    ctx.check('model.plugin-tools', {
      title: 'The real host advertises the installed Teamwork tools to the scripted model',
      expected: { offered: expectedPluginTools },
      actual: { offeredBtTools: facts.offeredTools.filter(name => name.startsWith('bt_')) },
      evidence: [modelCitation],
      status: pluginToolsOffered ? 'pass' : 'fail',
    });

    const draftToolMatched = matchedResult('bt_teamwork_draft');
    const reportToolMatched = matchedResult('bt_submit_report');
    const commandToolMatched = matchedResult('bt_run_command');
    const requiredCalls = ['bt_status', 'bt_teamwork_draft', 'bt_submit_report', 'bt_run_command'];
    const callsComplete = requiredCalls.every(name => toolNames.includes(name))
      && draftToolMatched && reportToolMatched && commandToolMatched;
    ctx.check('model.tool-calls', {
      title: 'Scripted tool calls reach the product tools and their results are accepted',
      expected: {
        toolUsesInclude: requiredCalls,
        draftAccepted: true,
        reportAccepted: true,
        commandRecorded: true,
      },
      actual: {
        toolUses: toolNames,
        draftAccepted: draftToolMatched,
        reportAccepted: reportToolMatched,
        commandRecorded: commandToolMatched,
      },
      evidence: [modelCitation, traceCitation],
      status: callsComplete ? 'pass' : 'fail',
    });

    const hashWellFormed = typeof before.promptDraftHash === 'string' && /^[a-f0-9]{64}$/.test(before.promptDraftHash);
    const draftRecorded = before.state === 'awaiting_approval'
      && hashWellFormed
      && before.promptDraftStoredMarker === true
      && before.draftReadyEvents === 1
      && before.approveEvents === 0
      && before.worktree === null
      && before.worktreeDirectoryExists === false;
    ctx.check('draft.awaiting-approval', {
      title: 'Before any click the product stored the draft and recorded no approval or worktree',
      expected: {
        state: 'awaiting_approval',
        promptDraftHashSha256: true,
        draftMarkerStored: true,
        draftReadyJournalEvents: 1,
        approveJournalEvents: 0,
        worktreePresent: false,
      },
      actual: {
        state: before.state,
        promptDraftHashSha256: hashWellFormed,
        draftMarkerStored: before.promptDraftStoredMarker,
        journalTypes: before.journalTypes,
        draftReadyJournalEvents: before.draftReadyEvents,
        approveJournalEvents: before.approveEvents,
        worktreePresent: before.worktree !== null,
        worktreeDirectoryExists: before.worktreeDirectoryExists,
      },
      evidence: [beforeCitation, modelCitation],
      status: draftRecorded ? 'pass' : 'fail',
    });

    const approveEvents = journal.filter(event => event.type === 'approve');
    const approvalLabelMatches = /^(Approve & start|批准并开始)$/u.test(before.approveButtonLabel);
    const cardApprovalProven = before.cardVisible === true
      && before.approveButtonVisible === true
      && approvalLabelMatches
      && afterApprove.approveEvents === 1
      && approveEvents.length === 1
      && afterApprove.worktreeDirectoryExists === true
      && afterApprove.worktreeGitEntryExists === true;
    ctx.check('approval.browser-action-card', {
      title: 'Chromium renders the native Action Card and only its browser click approves the run',
      expected: {
        cardVisible: true,
        approveButtonVisible: true,
        approveButtonLabel: 'Approve & start | 批准并开始',
        approveJournalEventsBeforeClick: 0,
        approveJournalEventsAfterClick: 1,
        worktreeCreated: true,
      },
      actual: {
        cardVisible: before.cardVisible,
        approveButtonVisible: before.approveButtonVisible,
        approveButtonLabel: before.approveButtonLabel,
        approveJournalEventsBeforeClick: before.approveEvents,
        approveJournalEventsAfterClick: afterApprove.approveEvents,
        approveJournalEventsTotal: approveEvents.length,
        worktreeCreated: afterApprove.worktreeDirectoryExists,
        worktreeGitEntryExists: afterApprove.worktreeGitEntryExists,
        diagnostics,
      },
      evidence: [beforeCitation, afterCitation, journalCitation, uiCitation, beforeShotCitation, afterShotCitation],
      status: cardApprovalProven ? 'pass' : 'fail',
    });

    const originalRequestProven = gitEvidence.worktreePathListed === true
      && gitEvidence.branchLineListed === true
      && gitEvidence.branchExists === true
      && gitEvidence.worktreeGitEntryExists === true
      && requestEvidence.exists === true
      && requestEvidence.containsGoal === true
      && requestEvidence.containsDraftMarker === true;
    ctx.check('worktree.original-request', {
      title: 'The approved run has a real Git worktree with a product-written ORIGINAL_REQUEST.md',
      expected: {
        gitWorktreeListed: true,
        branchMatchesRunId: true,
        branchExistsInRepository: true,
        originalRequestExists: true,
        containsGoal: true,
        containsApprovedDraftMarker: true,
      },
      actual: {
        expectedBranch,
        worktreePathListed: gitEvidence.worktreePathListed,
        branchLineListed: gitEvidence.branchLineListed,
        branchExists: gitEvidence.branchExists,
        worktreeGitEntryExists: gitEvidence.worktreeGitEntryExists,
        originalRequestExists: requestEvidence.exists,
        containsGoal: requestEvidence.containsGoal,
        containsApprovedDraftMarker: requestEvidence.containsDraftMarker,
      },
      evidence: [gitCitation, requestCitation, afterCitation, journalCitation],
      status: originalRequestProven ? 'pass' : 'fail',
    });

    const specDraftedEvents = journal.filter(event => event.type === 'spec_drafted');
    const specProven = (finalState.specRounds || 0) >= 1
      && specDraftedEvents.length === 1
      && specEvidence.exists === true
      && specEvidence.containsSpecMarker === true
      && specEvidence.containsGreetingRequirement === true
      && writeToolSucceeded === true;
    ctx.check('spec.product-artifact', {
      title: 'The real spec-miner dispatch wrote SPEC.md under the product worktree artifact directory',
      expected: {
        specRoundsAtLeast: 1,
        specDraftedJournalEvents: 1,
        specFileExists: true,
        specMarkerPresent: true,
        writeToolSucceeded: true,
      },
      actual: {
        specRounds: finalState.specRounds ?? null,
        specDraftedJournalEvents: specDraftedEvents.length,
        specFileExists: specEvidence.exists,
        specMarkerPresent: specEvidence.containsSpecMarker,
        writeToolUses: facts.toolUses.filter(use => use.name === 'write').length,
        writeToolResults: writeResults,
      },
      evidence: [specCitation, stateCitation, journalCitation, modelCitation],
      status: specProven ? 'pass' : 'fail',
    });

    const specReviewEvents = journal.filter(event => event.type === 'spec_review_result');
    const specReviewPassed = specReviewEvents.some(event => event.verdict === 'pass');
    const planRevalidatedEvents = journal.filter(event => event.type === 'plan_revalidated');
    const reviewReplanProven = specReviewPassed
      && finalState.specApproved === true
      && planRevalidatedEvents.length >= 1
      && finalState.planRevalidated === true;
    ctx.check('spec.review-replan', {
      title: 'A real restricted spec reviewer approved SPEC.md and the orchestrator re-planned against it',
      expected: {
        specReviewPass: true,
        specApproved: true,
        planRevalidatedJournalEventsAtLeast: 1,
        planRevalidated: true,
      },
      actual: {
        specReviewVerdicts: specReviewEvents.map(event => event.verdict),
        specApproved: finalState.specApproved ?? null,
        planRevalidatedJournalEvents: planRevalidatedEvents.length,
        planRevalidated: finalState.planRevalidated ?? null,
      },
      evidence: [journalCitation, stateCitation, modelCitation],
      status: reviewReplanProven ? 'pass' : 'fail',
    });

    const ledgerProven = successfulTestWriterEntries.length >= 1
      && successfulJournalCommands.length >= 1
      && citedLedgerIds.length >= 1
      && commandToolMatched === true
      && reportToolMatched === true;
    ctx.check('ledger.command-evidence', {
      title: 'A real gate role ran the test command and the host recorded it in the product ledger and journal',
      expected: {
        testWriterCommand: GATE_COMMAND,
        exitCode: 0,
        ledgerEntryWithSha256: true,
        journalCommandEvidenceEvent: true,
        evidenceIdCitedByPassingGateReport: true,
      },
      actual: {
        ledgerEntries: ledger.length,
        successfulTestWriterLedgerEntries: successfulTestWriterEntries.length,
        successfulTestWriterJournalEvents: successfulJournalCommands.length,
        citedLedgerEvidenceIds: citedLedgerIds,
        citedEvidenceIdsFromGateReports: [...citedEvidenceIds],
        gateRolesRecorded: gateResultEvents.map(event => ({
          type: event.type,
          roles: Array.isArray(event.gates) ? event.gates.map(gate => `${gate.role}:${gate.verdict}`) : [],
        })),
        commandToolMatched,
        reportToolMatched,
      },
      evidence: [ledgerCitation, journalCitation, stateCitation, modelCitation],
      status: ledgerProven ? 'pass' : 'fail',
    });

    const finalizeEvents = journal.filter(event => event.type === 'finalize');
    const milestones = Array.isArray(finalState.milestones) ? finalState.milestones : [];
    const completedProven = finalState.state === 'completed'
      && finalizeEvents.length === 1
      && finalState.finalGatePassed === true
      && milestones.length >= 1
      && milestones.every(milestone => milestone.state === 'approved');
    ctx.check('run.completed', {
      title: 'The real host finalized the milestone and final-tree gates of the approved run',
      expected: {
        state: 'completed',
        finalizeJournalEvents: 1,
        finalGatePassed: true,
        allMilestonesApproved: true,
      },
      actual: {
        state: finalState.state ?? null,
        finalizeJournalEvents: finalizeEvents.length,
        finalGatePassed: finalState.finalGatePassed ?? null,
        milestones: milestones.map(milestone => ({ id: milestone.id, state: milestone.state })),
        terminalReached,
      },
      evidence: [stateCitation, journalCitation],
      status: completedProven ? 'pass' : 'fail',
    });

    const browserHealthy = diagnostics.pageErrors === 0 && diagnostics.console.errors === 0;
    ctx.check('browser.page-health', {
      title: 'The real browser page reports no uncaught page errors or console errors',
      expected: { pageErrors: 0, consoleErrors: 0 },
      actual: { pageErrors: diagnostics.pageErrors, consoleErrors: diagnostics.console.errors },
      evidence: [uiCitation],
      status: browserHealthy ? 'pass' : 'fail',
    });

    trace({
      event: 'scenario-finished',
      state: finalState.state ?? null,
      checks: 10,
      toolCount: facts.toolUses.length,
    });
  },
};
