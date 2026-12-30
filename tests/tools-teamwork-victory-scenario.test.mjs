// Unit checks for the shared scripted-teamwork flow used by the victory-gate
// scenario. The real-DSH/browser layer is exercised by tools/acceptance/run.mjs;
// these tests pin the structural decisions and the negative-then-positive
// Victory Auditor sequence against the real fail-closed report validator.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BT_PLUGIN_TOOLS,
  GATE_COMMAND,
  createTeamworkScriptedFlow,
} from '../tools/acceptance/support/teamwork-spec-flow.mjs';
import { validateReport } from '../src/kernel/reports.js';
import scenario from '../tools/acceptance/scenarios/teamwork-victory-gate.mjs';

const FULL_TOOLS = [...BT_PLUGIN_TOOLS, 'write', 'edit', 'apply_patch', 'pwsh', 'read'];
const RESTRICTED_EXEC_TOOLS = [...BT_PLUGIN_TOOLS, 'pwsh', 'read'];

function mainRequest({ sequence = 1, tools = FULL_TOOLS, pending = [], history = [] } = {}) {
  const messages = pending.length > 0
    ? [
        { role: 'user', content: 'activation task' },
        {
          role: 'user',
          content: pending.map(item => ({
            type: 'tool_result',
            tool_use_id: item.id,
            is_error: item.isError === true,
            content: [{ type: 'text', text: item.text }],
          })),
        },
      ]
    : [{ role: 'user', content: 'task' }];
  return {
    sequence,
    kind: 'main',
    model: 'acceptance-scripted',
    offeredTools: tools,
    messages,
    toolResults: [
      ...history.map(item => ({ toolUseId: item.id, isError: false, text: item.text })),
      ...pending.map(item => ({ toolUseId: item.id, isError: item.isError === true, text: item.text })),
    ],
  };
}

function worktreeState(overrides = {}) {
  return {
    mode: 'teamwork',
    state: 'orchestrating',
    worktree: { path: 'C:/fixture/worktree', tw: 'C:/fixture/worktree/.agents/teamwork' },
    milestones: [{ id: 'M1', state: 'planned' }],
    specRequired: false,
    specApproved: true,
    planRevalidated: true,
    finalGatePassed: false,
    finalRepairPending: false,
    victoryRequired: false,
    victoryPassed: false,
    victoryRounds: 0,
    victoryContractFailures: 0,
    ...overrides,
  };
}

test('victory-gate scenario declares the scripted layer, scripted model and real DSH requirement', () => {
  assert.equal(scenario.id, 'teamwork-victory-gate');
  assert.equal(scenario.layer, 'scripted');
  assert.equal(scenario.model.kind, 'scripted');
  assert.equal(scenario.requires.dsh, true);
  assert.equal(typeof scenario.run, 'function');
  assert.equal(BT_PLUGIN_TOOLS.includes('bt_teamwork_draft'), true);
  assert.equal(BT_PLUGIN_TOOLS.some(name => /approve|merge|cleanup|run_action/i.test(name)), false);
});

test('scripted lead learns the run id from bt_status and submits a draft with one action card', () => {
  const scripted = createTeamworkScriptedFlow({ victoryMode: true });
  const first = scripted.respond(mainRequest({ sequence: 1 }));
  assert.equal(first.kind, 'tool');
  assert.equal(first.name, 'bt_status');
  assert.equal(first.input.run_id, undefined);

  const statusText = [
    'boost-teamwork v0.1.0 runs=1',
    '{"id":"teamwork-abc12345","mode":"teamwork","state":"interviewing"}',
  ].join('\n');
  const second = scripted.respond(mainRequest({
    sequence: 2,
    pending: [{ id: first.id, text: statusText }],
  }));
  assert.equal(second.name, 'bt_teamwork_draft');
  assert.equal(second.input.run_id, 'teamwork-abc12345');

  const hash = 'a'.repeat(64);
  const third = scripted.respond(mainRequest({
    sequence: 3,
    pending: [{ id: second.id, text: `state=awaiting_approval promptDraftHash=${hash}` }],
  }));
  assert.equal(third.kind, 'text');
  const cardBlocks = [...third.text.matchAll(/```action-card\r?\n([\s\S]*?)\r?\n```/g)].map(match => JSON.parse(match[1]));
  assert.equal(cardBlocks.length, 1);
  assert.equal(cardBlocks[0].details.runId, 'teamwork-abc12345');
  assert.equal(cardBlocks[0].details.promptDraftHash, hash);
  assert.equal(scripted.flow.stage, 'awaiting-approval');

  // A later host progress notice is a fresh text turn and must not resend the draft.
  const notice = scripted.respond(mainRequest({
    sequence: 4,
    history: [{ id: 'toolu_accept_001_lead_status', text: statusText }],
  }));
  assert.equal(notice.kind, 'text');
  assert.equal(notice.text, 'Progress noted.');
});

test('orchestrator plan, worker writes and gate verification follow product state', () => {
  let state = worktreeState({
    state: 'approved',
    milestones: [],
    specApproved: false,
    planRevalidated: false,
  });
  const scripted = createTeamworkScriptedFlow({ victoryMode: true, readState: () => state });
  // First, get past the lead stage with a minimal draft turn.
  scripted.flow.runId = 'teamwork-abc12345';
  scripted.flow.stage = 'awaiting-approval';

  const plan = scripted.respond(mainRequest({ sequence: 1 }));
  assert.equal(plan.name, 'bt_submit_report');
  assert.equal(JSON.parse(plan.input.json).milestones[0].id, 'M1');
  const planAccepted = scripted.respond(mainRequest({ sequence: 2, pending: [{ id: plan.id, text: 'report accepted (plan with 1 milestone(s))' }] }));
  assert.equal(planAccepted.kind, 'text');

  state = worktreeState({ milestones: [{ id: 'M1', state: 'active' }] });
  const greet = scripted.respond(mainRequest({ sequence: 3 }));
  assert.equal(greet.name, 'write');
  assert.match(greet.input.file_path, /greet\.mjs$/);
  const testFile = scripted.respond(mainRequest({ sequence: 4, pending: [{ id: greet.id, text: 'Wrote file' }] }));
  assert.equal(testFile.name, 'write');
  assert.match(testFile.input.file_path, /greet\.test\.mjs$/);
  const workerDone = scripted.respond(mainRequest({ sequence: 5, pending: [{ id: testFile.id, text: 'Wrote file' }] }));
  assert.equal(workerDone.kind, 'text');
  assert.match(workerDone.text, /Implemented greet\.mjs/);

  state = worktreeState({ milestones: [{ id: 'M1', state: 'in_review' }] });
  const command = scripted.respond(mainRequest({ sequence: 6, tools: RESTRICTED_EXEC_TOOLS }));
  assert.equal(command.name, 'bt_run_command');
  assert.equal(command.input.cmd, GATE_COMMAND);
  const commandResult = 'evidenceId=ev-5 exitCode=0\nCite this evidenceId ...';
  const report = scripted.respond(mainRequest({
    sequence: 7,
    tools: RESTRICTED_EXEC_TOOLS,
    pending: [{ id: command.id, text: commandResult }],
  }));
  assert.equal(report.name, 'bt_submit_report');
  const reportPayload = JSON.parse(report.input.json);
  assert.equal(reportPayload.verdict, 'pass');
  assert.equal(reportPayload.evidence[0].evidenceId, 'ev-5');
  assert.equal(reportPayload.evidence[0].cmd, GATE_COMMAND);
  assert.equal(reportPayload.evidence[0].exitCode, 0);

  // A raced full-toolset first request during gate phase still goes through the
  // product tool; the host's fail-closed validation decides whether a report is valid.
  const racedGate = scripted.respond(mainRequest({ sequence: 8, tools: FULL_TOOLS }));
  assert.equal(racedGate.name, 'bt_submit_report');
  const racedPayload = JSON.parse(racedGate.input.json);
  assert.equal(racedPayload.verdict, 'pass');
  assert.equal(racedPayload.evidence[0].evidenceId, undefined);
});

test('victory auditor is dispatched only after final gates and the first evidence-free pass is rejected', () => {
  let state = worktreeState({
    milestones: [{ id: 'M1', state: 'approved' }],
    finalGatePassed: false,
    victoryRequired: true,
    victoryPassed: false,
  });
  const scripted = createTeamworkScriptedFlow({ victoryMode: true, readState: () => state });
  scripted.flow.runId = 'teamwork-abc12345';
  scripted.flow.stage = 'awaiting-approval';

  // All milestones approved but the final gate has not passed yet: this is a gate
  // turn, never a victory-auditor turn.
  const beforeFinalGate = scripted.respond(mainRequest({ sequence: 1 }));
  assert.equal(beforeFinalGate.name, 'bt_submit_report');
  assert.equal(beforeFinalGate.id.endsWith('_gate_report'), true);
  const beforePayload = JSON.parse(beforeFinalGate.input.json);
  assert.equal(beforePayload.evidence[0].evidenceId, undefined);

  state = worktreeState({
    milestones: [{ id: 'M1', state: 'approved' }],
    finalGatePassed: true,
    victoryRequired: true,
    victoryPassed: false,
    victoryRounds: 0,
    victoryContractFailures: 0,
  });

  // First auditor activation: evidence-free pass submitted through the product tool.
  const invalid = scripted.respond(mainRequest({ sequence: 2, tools: RESTRICTED_EXEC_TOOLS }));
  assert.equal(invalid.name, 'bt_submit_report');
  assert.equal(invalid.id.endsWith('_victory_invalid_report'), true);
  const invalidPayload = JSON.parse(invalid.input.json);
  assert.equal(invalidPayload.verdict, 'pass');
  assert.equal(invalidPayload.evidence[0].evidenceId, undefined);

  const rejectionText = 'report rejected: teamwork_victory_auditor pass requires evidence from a host-recorded successful command (evidenceId with exitCode 0)';
  const fallback = scripted.respond(mainRequest({
    sequence: 3,
    tools: RESTRICTED_EXEC_TOOLS,
    pending: [{ id: invalid.id, text: rejectionText }],
  }));
  assert.equal(fallback.kind, 'text');
  const reportBlocks = [...fallback.text.matchAll(/```bt-report[ \t]*\r?\n([\s\S]*?)\r?\n```/g)];
  assert.equal(reportBlocks.length, 1);
  const fencedPayload = JSON.parse(reportBlocks[0][1]);
  assert.equal(fencedPayload.verdict, 'pass');
  assert.equal(fencedPayload.evidence[0].evidenceId, undefined);

  // The real kernel validator refuses this evidence-free pass and names the requirement.
  const kernelRejected = validateReport({
    kind: 'gate',
    role: 'teamwork_victory_auditor',
    payload: fencedPayload,
    ledger: [],
    requireCommandEvidence: true,
  });
  assert.equal(kernelRejected.ok, false);
  assert.match(kernelRejected.errors.join(';'), /teamwork_victory_auditor pass requires evidence from a host-recorded successful command/);
  assert.equal(scripted.flow.victoryInvalidReturned, true);

  // Host recorded the invalid attempt and retried; the second activation records a
  // real command and cites its evidenceId.
  state = worktreeState({
    milestones: [{ id: 'M1', state: 'approved' }],
    finalGatePassed: true,
    victoryRequired: true,
    victoryPassed: false,
    victoryRounds: 0,
    victoryContractFailures: 1,
  });
  const command = scripted.respond(mainRequest({ sequence: 4, tools: RESTRICTED_EXEC_TOOLS }));
  assert.equal(command.name, 'bt_run_command');
  assert.equal(command.id.endsWith('_victory_cmd'), true);
  assert.equal(command.input.cmd, GATE_COMMAND);

  const commandResult = 'evidenceId=ev-9 exitCode=0\nCite this evidenceId ...';
  const validReport = scripted.respond(mainRequest({
    sequence: 5,
    tools: RESTRICTED_EXEC_TOOLS,
    pending: [{ id: command.id, text: commandResult }],
  }));
  assert.equal(validReport.name, 'bt_submit_report');
  assert.equal(validReport.id.endsWith('_victory_report'), true);
  const validPayload = JSON.parse(validReport.input.json);
  assert.equal(validPayload.verdict, 'pass');
  assert.equal(validPayload.evidence[0].evidenceId, 'ev-9');
  assert.equal(validPayload.evidence[0].exitCode, 0);

  const kernelAccepted = validateReport({
    kind: 'gate',
    role: 'teamwork_victory_auditor',
    payload: validPayload,
    ledger: [{
      evidenceId: 'ev-9',
      cmd: GATE_COMMAND,
      role: 'teamwork_victory_auditor',
      exitCode: 0,
      timedOut: false,
      stdoutSha256: 'd'.repeat(64),
    }],
    requireCommandEvidence: true,
  });
  assert.equal(kernelAccepted.ok, true, JSON.stringify(kernelAccepted.errors));

  const done = scripted.respond(mainRequest({
    sequence: 6,
    tools: RESTRICTED_EXEC_TOOLS,
    pending: [{ id: validReport.id, text: 'report accepted (gate verdict=pass)' }],
  }));
  assert.equal(done.kind, 'text');
  assert.match(done.text, /Victory audit passed with host-recorded command evidence/);
});

test('victory mode does not intercept a non-victory run', () => {
  const state = worktreeState({
    milestones: [{ id: 'M1', state: 'approved' }],
    finalGatePassed: true,
    victoryRequired: false,
    victoryPassed: true,
  });
  const scripted = createTeamworkScriptedFlow({ victoryMode: true, readState: () => state });
  scripted.flow.runId = 'teamwork-abc12345';
  scripted.flow.stage = 'awaiting-approval';
  const result = scripted.respond(mainRequest({ sequence: 1 }));
  assert.equal(result.kind, 'text');
  assert.doesNotMatch(result.text, /Victory audit passed/);
});

test('createTeamworkScriptedFlow validates its options', () => {
  assert.throws(() => createTeamworkScriptedFlow(null), TypeError);
  assert.throws(() => createTeamworkScriptedFlow({ readState: 'nope' }), TypeError);
  assert.throws(() => createTeamworkScriptedFlow({ trace: 'nope' }), TypeError);
  assert.throws(() => createTeamworkScriptedFlow({ victoryMode: 'on' }), TypeError);
});
