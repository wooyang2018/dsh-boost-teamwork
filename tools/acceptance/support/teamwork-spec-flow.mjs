// Pure helpers for the Teamwork spec/ledger acceptance scenario.
//
// The scenario runs a real isolated DSH host and a real Chromium page against a
// loopback scripted model. These helpers keep the scenario readable and are
// unit-tested without a browser or DSH. None of them inspects or stores prompt
// text: decisions use tool availability, tool results and product state only.
import path from 'node:path';

/** Marker stored in the scripted Teamwork prompt draft. */
export const DRAFT_MARKER = 'SPEC-LEDGER-ACCEPTANCE-DRAFT';

/** Marker stored in the SPEC.md written during the spec phase. */
export const SPEC_MARKER = 'SPEC-LEDGER-ACCEPTANCE-SPEC';

/** Goal typed through the real browser composer. */
export const GOAL = 'Add greet.mjs exporting greet(name) and greet.test.mjs verifying it, keeping node --test greet.test.mjs green with no dependencies.';

/** Canonical gate command executed in the product worktree through bt_run_command. */
export const GATE_COMMAND = 'node --test greet.test.mjs';

/** Prompt draft submitted by the scripted lead through bt_teamwork_draft. */
export const DRAFT_TEXT = [
  '# Teamwork prompt draft',
  '',
  DRAFT_MARKER,
  '',
  '## Goal',
  GOAL,
  '',
  '## Acceptance',
  '- greet("World") returns "Hello, World!".',
  '- node --test greet.test.mjs exits 0 without installing dependencies.',
  '',
].join('\n');

/** SPEC.md content written by the scripted spec miner. */
export const SPEC_TEXT = [
  '# SPEC',
  '',
  SPEC_MARKER,
  '',
  '## Requirements',
  '- The repository keeps greet.mjs exporting greet(name) and greet.test.mjs covering it.',
  '- `node --test greet.test.mjs` passes without external dependencies.',
  '',
].join('\n');

/** Module written by the scripted worker. */
export const GREETING_MODULE = [
  'export function greet(name) {',
  '  return `Hello, ${name}!`;',
  '}',
  '',
].join('\n');

/** Node test written by the scripted worker. */
export const GREETING_TEST = [
  "import test from 'node:test';",
  "import assert from 'node:assert/strict';",
  "import { greet } from './greet.mjs';",
  '',
  "test('greets by name', () => {",
  "  assert.equal(greet('World'), 'Hello, World!');",
  '});',
  '',
].join('\n');

/**
 * Child environment for the isolated DSH host: every provider credential variable
 * removed by `modelEnv.scrub` is explicitly overridden to an empty string in the
 * child, and the loopback provider's dummy key is added. Real values are never
 * copied into child log output.
 */
export function environmentValues(modelEnv, source = process.env) {
  const scrubbed = modelEnv.scrub(source);
  return {
    ...Object.fromEntries(Object.keys(source)
      .filter(key => !(key in scrubbed))
      .map(key => [key, ''])),
    ...modelEnv.env,
    DSH_TELEMETRY_DISABLED: '1',
  };
}

/** Wait for the conversation composer to be interactive, dismissing the preview notice. */
export async function waitForComposer(page) {
  await page.waitForFunction(() => {
    const buttons = [...document.querySelectorAll('button')];
    const notice = buttons.some(button => /^(继续|Continue)$/u.test(button.textContent?.trim() ?? '') && !button.disabled);
    const composer = document.querySelector('[data-composer-input]');
    return notice || (composer !== null
      && composer.getAttribute('contenteditable') === 'true'
      && composer.closest('[inert]') === null);
  }, null, { timeout: 30_000 });
  const notice = page.getByRole('button', { name: /^(继续|Continue)$/u }).first();
  if (await notice.isVisible().catch(() => false)) await notice.click();
  const composer = page.locator('[data-composer-input]').first();
  await composer.waitFor({ state: 'visible', timeout: 30_000 });
  await page.waitForFunction((element) => element.getAttribute('contenteditable') === 'true'
    && element.closest('[inert]') === null, await composer.elementHandle(), { timeout: 30_000 });
  return composer;
}

/**
 * Poll a synchronous or async reader until the predicate accepts its value.
 * Bounded by `timeoutMs`; throws a labelled error on expiry.
 */
export async function waitFor(read, accept, { timeoutMs = 30_000, intervalMs = 100, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let value;
    try { value = await read(); } catch { value = undefined; }
    if (accept(value)) return value;
    if (Date.now() >= deadline) {
      const error = new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
      error.code = 'ACCEPTANCE_WAIT_TIMEOUT';
      throw error;
    }
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
}

function toolResultText(block) {
  if (typeof block?.content === 'string') return block.content;
  if (!Array.isArray(block?.content)) return '';
  return block.content
    .filter(part => part && part.type === 'text' && typeof part.text === 'string')
    .map(part => part.text)
    .join('\n');
}

/**
 * Tool results that arrived in the newest user message (the pending tool-result
 * turn). Earlier history is ignored, so a fresh user notice is distinguishable
 * from a tool-result continuation without matching prompt text.
 */
export function lastToolResults(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return [];
  const last = messages[messages.length - 1];
  if (!last || last.role !== 'user' || !Array.isArray(last.content)) return [];
  const results = [];
  for (const block of last.content) {
    if (!block || block.type !== 'tool_result' || typeof block.tool_use_id !== 'string') continue;
    results.push({
      toolUseId: block.tool_use_id,
      isError: block.is_error === true,
      text: toolResultText(block),
    });
  }
  return results;
}

/** Extract the Teamwork run id from a bt_status tool result. */
export function parseRunIdFromStatus(text) {
  const match = /"id"\s*:\s*"(teamwork-[A-Za-z0-9_-]+)"/.exec(String(text ?? ''));
  return match ? match[1] : null;
}

/** Extract the accepted draft state and hash from a bt_teamwork_draft tool result. */
export function parseDraftResult(text) {
  const value = String(text ?? '');
  const hash = /promptDraftHash=([a-f0-9]{64})/.exec(value)?.[1] ?? null;
  const state = /state=([a-z_]+)/.exec(value)?.[1] ?? null;
  return { hash, state };
}

/** Extract the host-issued evidence id and exit code from a bt_run_command result. */
export function parseCommandEvidence(text) {
  const match = /evidenceId=(ev-\d+)\s+exitCode=(-?\d+|null)/.exec(String(text ?? ''));
  if (!match) return null;
  return {
    evidenceId: match[1],
    exitCode: match[2] === 'null' ? null : Number(match[2]),
  };
}

/** Final assistant text containing exactly one native action-card fence. */
export function actionCardText({ summary, runId, promptDraftHash }) {
  const card = {
    action: 'boost-teamwork-decision',
    title: 'Approve the scripted Teamwork draft',
    brief: 'Approve the draft to create an isolated Git worktree and start the spec and gate phases.',
    details: { runId, decision: 'draft-approval', promptDraftHash },
  };
  return `${summary}\n\n\`\`\`action-card\n${JSON.stringify(card)}\n\`\`\`\n`;
}

/** A valid single-milestone orchestrator plan report (JSON text for bt_submit_report). */
export function planReportJson() {
  return JSON.stringify({
    milestones: [{
      id: 'M1',
      title: 'Implement the greeting module and its test',
      ownedFiles: ['greet.mjs', 'greet.test.mjs'],
      dependsOn: [],
    }],
  });
}

/**
 * A passing gate report (JSON text for bt_submit_report). Without command
 * evidence the report is only valid for roles that do not require a host-recorded
 * command; command evidence must come from a real bt_run_command result.
 */
export function gateReportJson(evidence, label = 'independent review') {
  const items = evidence
    ? [evidence]
    : [{ summary: `${label} found no blocking issue in the available artifacts.` }];
  return JSON.stringify({ verdict: 'pass', findings: [], evidence: items });
}

/** The six model-facing plugin tools; user decisions are intentionally absent. */
export const BT_PLUGIN_TOOLS = Object.freeze([
  'bt_boost_triage',
  'bt_boost_verify',
  'bt_run_command',
  'bt_status',
  'bt_submit_report',
  'bt_teamwork_draft',
]);

/**
 * Create the deterministic scripted-model decision flow for a /teamwork run.
 *
 * Decisions use only structural facts: offered tools, pending tool results,
 * and product-written run state supplied by `readState()`. Prompt text is never
 * inspected. Restrictive roles' first model request can race the host applying
 * `tools.restrict`, so the flow classifies spec-review/gate/victory turns from
 * the run state and lets fail-closed report validation reject evidence-free
 * passes.
 *
 * With `victoryMode: false` the flow mirrors the spec/ledger scenario. With
 * `victoryMode: true`, once the final-tree gates pass and the run enters the
 * required victory audit, the first auditor activation submits an evidence-free
 * pass. The host rejects it (both at bt_submit_report and again when the strict
 * bt-report fallback is validated), records victory_audit_invalid, and retries.
 * The second activation runs a real bt_run_command and submits the resulting
 * evidenceId for a valid pass. All retries are bounded.
 *
 * @param {{ readState?: () => object | null, victoryMode?: boolean, trace?: (entry: object) => void }} [options]
 */
export function createTeamworkScriptedFlow(options = {}) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('createTeamworkScriptedFlow options must be an object');
  }
  const {
    readState = () => null,
    victoryMode = false,
    trace = () => {},
  } = options;
  if (typeof readState !== 'function') throw new TypeError('readState must be a function');
  if (typeof trace !== 'function') throw new TypeError('trace must be a function');
  if (typeof victoryMode !== 'boolean') throw new TypeError('victoryMode must be a boolean');

  const flow = {
    stage: 'lead',
    runId: null,
    draftHash: null,
    idCounter: 0,
    retries: {
      plan: 0, report: 0, cmd: 0, specWrite: 0, worker: 0, victoryCmd: 0, victoryReport: 0,
    },
    reportEvidence: new Map(),
    victoryInvalidReturned: false,
  };

  const nextId = (tag) => `toolu_accept_${String(++flow.idCounter).padStart(3, '0')}_${tag}`;
  const hasTag = (id, tag) => typeof id === 'string'
    && id.startsWith('toolu_accept_')
    && id.endsWith(`_${tag}`);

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
  const victoryCommandTool = () => ({
    kind: 'tool',
    id: nextId('victory_cmd'),
    name: 'bt_run_command',
    input: { run_id: flow.runId, cmd: GATE_COMMAND },
    expectResultContains: 'evidenceId=ev-',
  });
  const victoryReportTool = (evidence) => {
    const id = nextId('victory_report');
    if (evidence) flow.reportEvidence.set(id, evidence);
    return {
      kind: 'tool',
      id,
      name: 'bt_submit_report',
      input: {
        run_id: flow.runId,
        json: gateReportJson({
          evidenceId: evidence.evidenceId,
          summary: `${GATE_COMMAND} exited 0`,
          cmd: GATE_COMMAND,
          exitCode: 0,
        }, 'victory audit verification'),
      },
      expectResultContains: 'report accepted',
    };
  };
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
  const evidenceFreeVictoryReportJson = () => gateReportJson(null, 'victory audit');
  const invalidVictoryReportText = () => [
    'The evidence-free auditor pass was rejected by the host; returning the structured fallback report.',
    '',
    '```bt-report',
    evidenceFreeVictoryReportJson(),
    '```',
    '',
  ].join('\n');

  const decideLead = (pending) => {
    const statusResult = pending.find(result => hasTag(result.toolUseId, 'lead_status'));
    const draftResult = pending.find(result => hasTag(result.toolUseId, 'lead_draft'));
    if (pending.length === 0) {
      if (flow.stage === 'lead') {
        return { kind: 'tool', id: nextId('lead_status'), name: 'bt_status', input: {}, expectResultContains: 'teamwork-' };
      }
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

  const decideVictory = (pending, state) => {
    const invalidResult = pending.find(result => hasTag(result.toolUseId, 'victory_invalid_report'));
    if (invalidResult) {
      flow.victoryInvalidReturned = true;
      trace({
        event: 'victory-invalid-report-result',
        isError: invalidResult.isError,
        accepted: !invalidResult.isError && /report accepted/i.test(invalidResult.text),
        text: invalidResult.text.slice(0, 240),
      });
      return { kind: 'text', text: invalidVictoryReportText() };
    }
    const report = pending.find(result => hasTag(result.toolUseId, 'victory_report'));
    if (report) {
      if (!report.isError && /report accepted/i.test(report.text)) {
        return { kind: 'text', text: 'Victory audit passed with host-recorded command evidence.' };
      }
      const evidence = flow.reportEvidence.get(report.toolUseId) || null;
      if (evidence && flow.retries.victoryReport < 3) {
        flow.retries.victoryReport += 1;
        trace({ event: 'retry-victory-report', retry: flow.retries.victoryReport });
        return victoryReportTool(evidence);
      }
      if (flow.retries.victoryCmd < 3) {
        flow.retries.victoryCmd += 1;
        trace({ event: 'victory-command-after-rejected-report', retry: flow.retries.victoryCmd });
        return victoryCommandTool();
      }
      return { kind: 'text', text: 'Victory report was rejected.' };
    }
    const command = pending.find(result => hasTag(result.toolUseId, 'victory_cmd'));
    if (command) {
      const evidence = parseCommandEvidence(command.text);
      if (!command.isError && evidence && evidence.exitCode === 0) {
        return victoryReportTool(evidence);
      }
      if (flow.retries.victoryCmd < 3) {
        flow.retries.victoryCmd += 1;
        trace({ event: 'retry-victory-command', retry: flow.retries.victoryCmd });
        return victoryCommandTool();
      }
      return { kind: 'text', text: 'Victory command did not succeed.' };
    }
    const failures = state && Number.isInteger(state.victoryContractFailures) ? state.victoryContractFailures : 0;
    if (!flow.victoryInvalidReturned && failures === 0) {
      return {
        kind: 'tool',
        id: nextId('victory_invalid_report'),
        name: 'bt_submit_report',
        input: { run_id: flow.runId, json: evidenceFreeVictoryReportJson() },
        expectResultContains: 'report accepted',
      };
    }
    return victoryCommandTool();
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
    const state = readState();
    const milestones = state && Array.isArray(state.milestones) ? state.milestones : [];
    const allMilestonesApproved = milestones.length > 0 && milestones.every(milestone => milestone.state === 'approved');
    const specReviewing = !!state && state.mode === 'teamwork'
      && state.specRequired === true && state.specApproved !== true
      && (state.specRounds || 0) > (state.specReviewedRounds || 0);
    const gateWaiting = !!state && state.mode === 'teamwork' && state.state === 'orchestrating'
      && (milestones.some(milestone => milestone.state === 'in_review')
        || (allMilestonesApproved && state.finalGatePassed !== true && state.finalRepairPending !== true));
    const victoryWaiting = victoryMode && !!state && state.mode === 'teamwork'
      && state.state === 'orchestrating' && allMilestonesApproved
      && state.finalGatePassed === true && state.victoryRequired === true
      && state.victoryPassed !== true;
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
      victoryWaiting,
      victoryRequired: state ? state.victoryRequired : null,
      victoryPassed: state ? state.victoryPassed : null,
      victoryRounds: state ? state.victoryRounds : null,
      victoryContractFailures: state ? state.victoryContractFailures : null,
      finalGatePassed: state ? state.finalGatePassed : null,
    });
    if (isLead) return decideLead(pending);
    if (!flow.runId) {
      trace({ event: 'child-without-run-id' });
      return { kind: 'text', text: 'No Teamwork run id is available.' };
    }
    if (victoryWaiting) return decideVictory(pending, state);
    if (!hasWrite) return decideRestricted(pending, hasExec);
    if (gateWaiting || specReviewing) return decideGatePhase(pending);
    return decideWorkerOrOrchestrator(state, pending);
  };

  return { flow, respond: decide };
}
