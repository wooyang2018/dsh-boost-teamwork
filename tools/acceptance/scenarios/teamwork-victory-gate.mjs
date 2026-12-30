// Real isolated DSH + real Chromium + loopback scripted model.
// Exercises the required Victory Auditor after the final-tree gates:
//   /teamwork [victory=on] -> browser draft/Action Card approval -> real
//   worktree -> plan/worker -> milestone gates -> final-tree gates -> victory.
// The first auditor activation submits an evidence-free pass; the host rejects it
// (journal victory_audit_invalid names the missing host-recorded command
// evidence) and retries. The second activation runs a real bt_run_command and
// submits the resulting evidenceId; the run can complete only with victoryPassed.
//
// Scripted layer only: proves product orchestration, validation, retry, ledger
// and browser approval, not that a real model would make these decisions.
import path from 'node:path';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createSandbox } from '../../verify/sandbox.mjs';
import { openBrowserPage } from '../drivers/browser.mjs';
import { startScriptedModel, scriptedOverlayYaml, scriptedModelEnv } from '../model/index.mjs';
import {
  BT_PLUGIN_TOOLS,
  DRAFT_MARKER,
  GATE_COMMAND,
  GOAL,
  createTeamworkScriptedFlow,
  environmentValues,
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

function readJsonLines(file) {
  try {
    return readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
  } catch { return []; }
}

export default {
  id: 'teamwork-victory-gate',
  title: 'Real DSH and Chromium require a Victory Auditor command-evidence pass after the final gates',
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

    let sandbox = null;
    let scripted = null;
    const readState = () => {
      if (!sandbox || !scripted || !scripted.flow.runId) return null;
      try {
        const statePath = path.join(sandbox.home, 'boost-teamwork', 'runs', scripted.flow.runId, 'state.json');
        return JSON.parse(readFileSync(statePath, 'utf8'));
      } catch { return null; }
    };
    scripted = createTeamworkScriptedFlow({ readState, victoryMode: true, trace });

    let model;
    try {
      model = await startScriptedModel({
        respond: ({ request }) => {
          try {
            return scripted.respond(request);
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
    await composer.fill(`/teamwork [victory=on] ${GOAL}`);
    await composer.press('Enter');

    const runId = await waitFor(() => {
      try {
        const runsRoot = path.join(sandbox.home, 'boost-teamwork', 'runs');
        const entry = readdirSync(runsRoot, { withFileTypes: true })
          .find(item => item.isDirectory() && item.name.startsWith('teamwork-'));
        return entry ? entry.name : null;
      } catch { return null; }
    }, value => typeof value === 'string' && value.length > 0, { timeoutMs: 30_000, label: 'Teamwork run directory' });
    if (!scripted.flow.runId) scripted.flow.runId = runId;

    const runRoot = path.join(sandbox.home, 'boost-teamwork', 'runs', runId);
    const statePath = path.join(runRoot, 'state.json');
    const journalPath = path.join(runRoot, 'journal.jsonl');
    const readStateFile = () => { try { return JSON.parse(readFileSync(statePath, 'utf8')); } catch { return null; } };
    const readJournalFile = () => readJsonLines(journalPath);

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
    const expectedWorktreePath = path.join(path.dirname(repo), '.teamwork-worktrees', runId);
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
    const beforeShotAbs = ctx.artifactPath('teamwork-victory-card-before.png');
    await page.screenshot({ path: beforeShotAbs, fullPage: false });
    const beforeShotCitation = path.relative(ctx.runDir, beforeShotAbs).replace(/\\/g, '/');

    scripted.flow.stage = 'approved-by-browser';
    await approveButton.click();
    await waitFor(readStateFile, state => state && state.worktree && typeof state.worktree.path === 'string', {
      timeoutMs: 30_000,
      label: 'product-created Teamwork worktree',
    });
    const afterApproveState = readStateFile();
    const worktree = afterApproveState.worktree;
    const artifactDir = worktree.tw || path.join(worktree.path, '.agents', 'teamwork');
    const requestFile = path.join(artifactDir, 'ORIGINAL_REQUEST.md');
    const afterApprove = {
      state: afterApproveState.state,
      worktreePath: worktree.path,
      worktreeBranch: worktree.branch ?? null,
      approveEvents: readJournalFile().filter(event => event.type === 'approve').length,
      worktreeDirectoryExists: existsSync(worktree.path),
      worktreeGitEntryExists: existsSync(path.join(worktree.path, '.git')),
    };
    const afterCitation = ctx.record('approval-after.json', afterApprove);

    let planIdleTimeout = false;
    try {
      await waitFor(readStateFile, state => state && state.state === 'orchestrating' && Array.isArray(state.milestones) && state.milestones.length > 0, {
        timeoutMs: 30_000,
        label: 'orchestrator plan after approval',
      });
    } catch (error) {
      planIdleTimeout = true;
      trace({ event: 'wait-timeout', label: 'orchestrator plan after approval', message: error.message });
    }

    let terminalReached = false;
    try {
      await waitFor(readStateFile, state => state && ['completed', 'aborted', 'awaiting_human'].includes(state.state), {
        timeoutMs: 120_000,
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
    const requestContent = existsSync(requestFile) ? readFileSync(requestFile, 'utf8') : null;
    const traceEvents = readJsonLines(tracePath);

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
      exists: existsSync(requestFile),
      containsGoal: typeof requestContent === 'string' && requestContent.includes(GOAL),
      containsDraftMarker: typeof requestContent === 'string' && requestContent.includes(DRAFT_MARKER),
      content: requestContent,
    };
    const requestCitation = ctx.record('original-request.json', requestEvidence);

    const ledger = Array.isArray(finalState.commandEvidence) ? finalState.commandEvidence : [];
    const journalCommandEvents = journal.filter(event => event.type === 'command_evidence');
    const victoryLedgerEntries = ledger.filter(entry => entry.role === 'teamwork_victory_auditor');
    const successfulVictoryEntries = victoryLedgerEntries.filter(entry => entry.exitCode === 0
      && entry.cmd === GATE_COMMAND
      && /^ev-\d+$/.test(entry.evidenceId ?? '')
      && /^[a-f0-9]{64}$/.test(entry.stdoutSha256 ?? ''));
    const journalVictoryCommands = journalCommandEvents.filter(event => event.role === 'teamwork_victory_auditor'
      && event.exitCode === 0 && event.cmd === GATE_COMMAND);
    const finalGateEvents = journal.filter(event => event.type === 'final_gate_result');
    const victoryInvalidEvents = journal.filter(event => event.type === 'victory_audit_invalid');
    const victoryResultEvents = journal.filter(event => event.type === 'victory_audit_result');
    const victoryPassEvents = victoryResultEvents.filter(event => event.verdict === 'pass');
    const finalizeEvents = journal.filter(event => event.type === 'finalize');
    const victoryEvidenceIds = victoryPassEvents.flatMap(event => (Array.isArray(event.evidence) ? event.evidence : [])
      .map(item => item && typeof item.evidenceId === 'string' ? item.evidenceId : null)
      .filter(Boolean));
    const citedVictoryEntries = successfulVictoryEntries.filter(entry => victoryEvidenceIds.includes(entry.evidenceId));
    const firstVictorySeq = victoryInvalidEvents.length + victoryResultEvents.length > 0
      ? Math.min(...[...victoryInvalidEvents, ...victoryResultEvents].map(event => event.seq))
      : null;
    const lastFinalGateSeq = finalGateEvents.length > 0 ? Math.max(...finalGateEvents.map(event => event.seq)) : null;
    const victoryAfterFinalGate = lastFinalGateSeq !== null && firstVictorySeq !== null && firstVictorySeq > lastFinalGateSeq;
    const finalGatePass = finalGateEvents.some(event => Array.isArray(event.gates)
      && event.gates.length > 0 && event.gates.every(gate => gate.verdict === 'pass'));
    const invalidErrors = victoryInvalidEvents.flatMap(event => (Array.isArray(event.errors) ? event.errors : []));
    const evidenceRequirementError = invalidErrors.some(error => /teamwork_victory_auditor pass requires evidence from a host-recorded successful command/i.test(String(error)));
    const invalidSeq = victoryInvalidEvents.length > 0 ? victoryInvalidEvents[0].seq : null;
    const victoryPassSeq = victoryPassEvents.length > 0 ? victoryPassEvents[0].seq : null;
    const victoryCommandAfterInvalid = invalidSeq !== null
      && journalVictoryCommands.some(event => event.seq > invalidSeq);
    const invalidBeforePass = invalidSeq !== null && victoryPassSeq !== null && invalidSeq < victoryPassSeq;
    const victoryTrace = traceEvents.filter(entry => entry.event === 'victory-invalid-report-result'
      || (entry.event === 'request' && (entry.victoryWaiting === true || entry.victoryPassed === true || entry.victoryContractFailures !== null && entry.victoryContractFailures !== undefined)));
    const invalidReportResults = traceEvents.filter(entry => entry.event === 'victory-invalid-report-result');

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
      victoryAuditorLedgerEntries: victoryLedgerEntries,
      victoryAuditorEvidenceIdsCitedByVictoryAuditResult: victoryEvidenceIds,
    };
    const ledgerCitation = ctx.record('command-ledger.json', ledgerEvidence);

    const victoryAuditEvidence = {
      finalGateResultSeqs: finalGateEvents.map(event => event.seq),
      victoryEvents: journal
        .filter(event => event.type === 'victory_audit_invalid' || event.type === 'victory_audit_result')
        .map(event => ({
          seq: event.seq,
          type: event.type,
          verdict: event.verdict ?? null,
          errors: Array.isArray(event.errors) ? event.errors : null,
          evidence: Array.isArray(event.evidence) ? event.evidence : null,
        })),
      firstVictorySeq,
      lastFinalGateSeq,
      victoryAfterFinalGate,
      invalidErrors,
      evidenceRequirementError,
      invalidSeq,
      victoryPassSeq,
      victoryCommandAfterInvalid,
      invalidBeforePass,
      victoryTrace,
      invalidReportResults,
      finalState: {
        victoryRequired: finalState.victoryRequired ?? null,
        victoryPassed: finalState.victoryPassed ?? null,
        victoryRounds: finalState.victoryRounds ?? null,
        victoryContractFailures: finalState.victoryContractFailures ?? null,
        finalGatePassed: finalState.finalGatePassed ?? null,
        finalGateRounds: finalState.finalGateRounds ?? null,
        state: finalState.state ?? null,
      },
    };
    const victoryAuditCitation = ctx.record('victory-audit.json', victoryAuditEvidence);

    const stateEvidence = {
      state: finalState.state ?? null,
      mode: finalState.mode ?? null,
      goal: finalState.goal ?? null,
      promptDraftHash: finalState.promptDraftHash ?? null,
      integrityMode: finalState.integrityMode ?? null,
      executionPath: finalState.executionPath ?? null,
      specRequired: finalState.specRequired ?? null,
      planRevalidated: finalState.planRevalidated ?? null,
      finalGatePassed: finalState.finalGatePassed ?? null,
      finalGateRounds: finalState.finalGateRounds ?? null,
      victoryRequired: finalState.victoryRequired ?? null,
      victoryPassed: finalState.victoryPassed ?? null,
      victoryRounds: finalState.victoryRounds ?? null,
      victoryContractFailures: finalState.victoryContractFailures ?? null,
      worktree: finalState.worktree ?? null,
      milestones: Array.isArray(finalState.milestones)
        ? finalState.milestones.map(milestone => ({ id: milestone.id, title: milestone.title, state: milestone.state, workerAttempts: milestone.workerAttempts, gateRounds: milestone.gateRounds }))
        : [],
      commandEvidence: ledgerEvidence.commandEvidence,
    };
    const stateCitation = ctx.record('product-state.json', stateEvidence);
    const journalCitation = ctx.record('product-journal.json', {
      eventTypes: journal.map(event => event.type),
      events: journal,
    });

    const toolNames = facts.toolUses.map(use => use.name);
    const useNameById = new Map(facts.toolUses.map(use => [use.id, use.name]));
    const resultsWithNames = facts.toolResults.map(result => ({
      toolUseId: result.toolUseId,
      toolName: useNameById.get(result.toolUseId) ?? null,
      isError: result.isError,
      matchedMarker: result.matchedMarker,
    }));
    const matchedResult = (name) => resultsWithNames.some(result => result.toolName === name && !result.isError && result.matchedMarker === true);
    const acceptedReports = resultsWithNames.filter(result => result.toolName === 'bt_submit_report' && result.matchedMarker === true && result.isError === false);
    const rejectedReports = resultsWithNames.filter(result => result.toolName === 'bt_submit_report' && result.matchedMarker === false);

    let bodyText = '';
    try { bodyText = await page.locator('body').innerText(); } catch { /* page may be closing */ }
    const afterShotAbs = ctx.artifactPath('teamwork-victory-run-after.png');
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

    const offeredPluginTools = facts.offeredTools.filter(name => name.startsWith('bt_')).sort();
    const expectedPluginTools = [...BT_PLUGIN_TOOLS].sort();
    const userDecisionOffered = facts.offeredTools.filter(name => /approve|mergeworktree|cleanupworktree|run_action|teamwork_amend|teamwork_event/i.test(name));
    const toolsOffered = expectedPluginTools.every(name => facts.offeredTools.includes(name)) && userDecisionOffered.length === 0;
    ctx.check('model.plugin-tools', {
      title: 'The real host advertises the plugin tools and no user-decision tool to the scripted model',
      expected: { pluginToolsOffered: BT_PLUGIN_TOOLS, userDecisionToolsOffered: [] },
      actual: { offeredBtTools: offeredPluginTools, userDecisionToolsOffered: userDecisionOffered },
      evidence: [modelCitation],
      status: toolsOffered ? 'pass' : 'fail',
    });

    const draftToolMatched = matchedResult('bt_teamwork_draft');
    const reportToolMatched = matchedResult('bt_submit_report');
    const commandToolMatched = matchedResult('bt_run_command');
    const requiredCalls = ['bt_status', 'bt_teamwork_draft', 'bt_submit_report', 'bt_run_command'];
    const callsComplete = requiredCalls.every(name => toolNames.includes(name))
      && draftToolMatched && reportToolMatched && commandToolMatched;
    ctx.check('model.tool-calls', {
      title: 'Scripted tool calls reach the product tools and accepted results return',
      expected: { toolUsesInclude: requiredCalls, draftAccepted: true, reportAccepted: true, commandRecorded: true },
      actual: {
        toolUses: toolNames,
        draftAccepted: draftToolMatched,
        reportAccepted: reportToolMatched,
        commandRecorded: commandToolMatched,
        acceptedReportResults: acceptedReports.length,
        rejectedReportResults: rejectedReports.length,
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

    const victoryOrdered = victoryAfterFinalGate === true
      && finalGatePass === true
      && victoryInvalidEvents.length >= 1
      && victoryPassEvents.length >= 1
      && finalState.finalGatePassed === true
      && planIdleTimeout === false;
    ctx.check('victory.after-final-gates', {
      title: 'The Victory Auditor runs only after the final-tree gates pass',
      expected: {
        finalGatePass: true,
        finalGatePassed: true,
        finalGateResultBeforeVictoryAudit: true,
        victoryAuditInvalidEventsAtLeast: 1,
        victoryAuditPassEventsAtLeast: 1,
      },
      actual: {
        finalGateResultSeqs: finalGateEvents.map(event => event.seq),
        victoryEventSeqs: [...victoryInvalidEvents, ...victoryResultEvents].map(event => event.seq),
        finalGateVerdicts: finalGateEvents.map(event => (Array.isArray(event.gates) ? event.gates.map(gate => `${gate.role}:${gate.verdict}`) : [])),
        finalGatePass,
        finalGatePassed: finalState.finalGatePassed ?? null,
        lastFinalGateSeq,
        firstVictorySeq,
        victoryAfterFinalGate,
      },
      evidence: [journalCitation, victoryAuditCitation, stateCitation],
      status: victoryOrdered ? 'pass' : 'fail',
    });

    const invalidReportResult = invalidReportResults[0] ?? null;
    const invalidEvidenceRefused = victoryInvalidEvents.length === 1
      && evidenceRequirementError === true
      && invalidReportResult !== null
      && invalidReportResult.accepted === false
      && invalidBeforePass === true
      && victoryCommandAfterInvalid === true
      && finalState.victoryRounds === 1
      && finalState.victoryPassed === true
      && rejectedReports.length >= 1;
    ctx.check('victory.invalid-evidence-refused', {
      title: 'An evidence-free Victory Auditor pass is rejected by the host and retried, never accepted',
      expected: {
        victoryAuditInvalidEvents: 1,
        errorNamesHostRecordedCommandEvidence: true,
        toolReportRejected: true,
        invalidRecordedBeforePass: true,
        hostCommandRecordedAfterInvalid: true,
        retriedToVictoryRounds: 1,
      },
      actual: {
        victoryAuditInvalidEvents: victoryInvalidEvents.length,
        invalidErrors,
        evidenceRequirementError,
        invalidReportResult,
        modelRejectedReportResults: rejectedReports.length,
        invalidSeq,
        victoryPassSeq,
        invalidBeforePass,
        victoryCommandAfterInvalid,
        victoryContractFailures: finalState.victoryContractFailures ?? null,
        victoryRounds: finalState.victoryRounds ?? null,
        victoryPassed: finalState.victoryPassed ?? null,
      },
      evidence: [victoryAuditCitation, journalCitation, stateCitation, modelCitation, traceCitation],
      status: invalidEvidenceRefused ? 'pass' : 'fail',
    });

    const victoryPassEvent = victoryPassEvents[0] ?? null;
    const validVictoryPass = victoryPassEvent !== null
      && victoryPassEvent.verdict === 'pass'
      && successfulVictoryEntries.length >= 1
      && journalVictoryCommands.length >= 1
      && citedVictoryEntries.length >= 1
      && finalState.victoryPassed === true
      && finalState.victoryRequired === true
      && commandToolMatched === true
      && acceptedReports.length >= 1;
    ctx.check('victory.valid-evidence-pass', {
      title: 'The retried Victory Auditor pass cites a real host-recorded command with exitCode 0',
      expected: {
        verdict: 'pass',
        command: GATE_COMMAND,
        exitCode: 0,
        ledgerEvidenceIdCitedByVictoryAuditResult: true,
        victoryPassed: true,
      },
      actual: {
        victoryPassVerdict: victoryPassEvent ? victoryPassEvent.verdict : null,
        victoryResultEvidence: victoryPassEvent ? victoryPassEvent.evidence : null,
        victoryAuditorLedgerEntries: victoryLedgerEntries.length,
        successfulVictoryAuditorLedgerEntries: successfulVictoryEntries.length,
        journalVictoryAuditorCommandEvents: journalVictoryCommands.length,
        citedLedgerEvidenceIds: citedVictoryEntries.map(entry => entry.evidenceId),
        victoryPassed: finalState.victoryPassed ?? null,
        victoryRequired: finalState.victoryRequired ?? null,
        victoryRounds: finalState.victoryRounds ?? null,
      },
      evidence: [ledgerCitation, victoryAuditCitation, journalCitation, stateCitation, modelCitation],
      status: validVictoryPass ? 'pass' : 'fail',
    });

    const milestones = Array.isArray(finalState.milestones) ? finalState.milestones : [];
    const finalizeAfterVictory = victoryPassSeq !== null
      && finalizeEvents.some(event => event.seq > victoryPassSeq);
    const completedWithVictory = finalState.state === 'completed'
      && finalizeEvents.length === 1
      && finalizeAfterVictory === true
      && finalState.finalGatePassed === true
      && finalState.victoryRequired === true
      && finalState.victoryPassed === true
      && milestones.length >= 1
      && milestones.every(milestone => milestone.state === 'approved');
    ctx.check('run.completed-with-victory', {
      title: 'The run reaches completed only after the required victory audit passes with evidence',
      expected: {
        state: 'completed',
        finalizeJournalEvents: 1,
        finalizeAfterVictoryPass: true,
        finalGatePassed: true,
        victoryRequired: true,
        victoryPassed: true,
        allMilestonesApproved: true,
      },
      actual: {
        state: finalState.state ?? null,
        finalizeJournalEvents: finalizeEvents.length,
        finalizeSeq: finalizeEvents.length > 0 ? finalizeEvents[0].seq : null,
        victoryPassSeq,
        finalizeAfterVictory,
        finalGatePassed: finalState.finalGatePassed ?? null,
        victoryRequired: finalState.victoryRequired ?? null,
        victoryPassed: finalState.victoryPassed ?? null,
        milestones: milestones.map(milestone => ({ id: milestone.id, state: milestone.state })),
        terminalReached,
      },
      evidence: [stateCitation, journalCitation, victoryAuditCitation],
      status: completedWithVictory ? 'pass' : 'fail',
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
      victoryPassed: finalState.victoryPassed ?? null,
      victoryRounds: finalState.victoryRounds ?? null,
      checks: 10,
      toolCount: facts.toolUses.length,
    });
  },
};
