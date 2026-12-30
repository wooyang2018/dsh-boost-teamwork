// Unit checks for the Teamwork spec/ledger acceptance scenario helpers.
// The real-DSH/browser layer is exercised by tools/acceptance/run.mjs; these
// tests keep the pure decision helpers and the scenario definition honest.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DRAFT_MARKER,
  DRAFT_TEXT,
  GATE_COMMAND,
  GOAL,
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
} from '../tools/acceptance/support/teamwork-spec-flow.mjs';
import { scriptedModelEnv } from '../tools/acceptance/model/index.mjs';
import { validateReport } from '../src/kernel/reports.js';
import scenario from '../tools/acceptance/scenarios/teamwork-spec-ledger.mjs';

test('scenario definition declares the scripted layer, scripted model and real DSH requirement', () => {
  assert.equal(scenario.id, 'teamwork-spec-ledger');
  assert.equal(scenario.layer, 'scripted');
  assert.equal(scenario.model.kind, 'scripted');
  assert.equal(scenario.requires.dsh, true);
  assert.equal(typeof scenario.run, 'function');
  assert.equal(Array.isArray(scenario.failures), false);
});

test('bt_status and bt_teamwork_draft results parse into the run id and draft hash', () => {
  const status = [
    'boost-teamwork v0.1.0 runs=1',
    '{"id":"teamwork-c60aaa5e","mode":"teamwork","state":"interviewing","next":"await_interview"}',
  ].join('\n');
  assert.equal(parseRunIdFromStatus(status), 'teamwork-c60aaa5e');
  assert.equal(parseRunIdFromStatus('no runs in this session'), null);
  const hash = 'a'.repeat(64);
  const draft = [
    `state=awaiting_approval promptDraftHash=${hash}`,
    'Next (required): end this turn now ...',
  ].join('\n');
  assert.deepEqual(parseDraftResult(draft), { hash, state: 'awaiting_approval' });
  assert.deepEqual(parseDraftResult('draft ignored: run is in state interviewing (state must be interviewing or awaiting_approval)'), { hash: null, state: null });
});

test('bt_run_command output yields the host evidence id and exit code', () => {
  const text = [
    'evidenceId=ev-2 exitCode=0',
    'Cite this evidenceId in bt_submit_report evidence; a pass requires a host-recorded command with exitCode 0.',
    '--- stdout (tail) ---',
    '# tests 1',
    '# pass 1',
  ].join('\n');
  assert.deepEqual(parseCommandEvidence(text), { evidenceId: 'ev-2', exitCode: 0 });
  assert.deepEqual(parseCommandEvidence('evidenceId=ev-4 exitCode=null timedOut=true'), { evidenceId: 'ev-4', exitCode: null });
  assert.equal(parseCommandEvidence('command rejected: not an active orchestration dispatch for this run'), null);
});

test('lastToolResults only reads pending results from the newest user turn', () => {
  const toolResult = {
    role: 'user',
    content: [{ type: 'tool_result', tool_use_id: 'toolu_accept_001_lead_status', content: [{ type: 'text', text: 'result' }] }],
  };
  assert.deepEqual(lastToolResults([{ role: 'user', content: 'hello' }, toolResult]), [
    { toolUseId: 'toolu_accept_001_lead_status', isError: false, text: 'result' },
  ]);
  // A new text notice after earlier tool results is not a pending tool-result turn.
  assert.deepEqual(lastToolResults([toolResult, { role: 'user', content: [{ type: 'text', text: 'progress notice' }] }]), []);
  assert.deepEqual(lastToolResults([{ role: 'user', content: 'hello' }]), []);
});

test('action card text carries one parseable native action-card fence for draft approval', () => {
  const hash = 'b'.repeat(64);
  const text = actionCardText({ summary: 'Draft ready.', runId: 'teamwork-deadbeef', promptDraftHash: hash });
  const blocks = [...text.matchAll(/```action-card\r?\n([\s\S]*?)\r?\n```/g)].map(match => JSON.parse(match[1]));
  assert.equal(blocks.length, 1);
  assert.deepEqual(blocks[0], {
    action: 'boost-teamwork-decision',
    title: 'Approve the scripted Teamwork draft',
    brief: 'Approve the draft to create an isolated Git worktree and start the spec and gate phases.',
    details: { runId: 'teamwork-deadbeef', decision: 'draft-approval', promptDraftHash: hash },
  });
  assert.ok(text.startsWith('Draft ready.'));
});

test('plan report is accepted by the fail-closed kernel validator', () => {
  const payload = JSON.parse(planReportJson());
  const result = validateReport({ kind: 'plan', payload });
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.equal(result.report.milestones[0].id, 'M1');
  assert.deepEqual(result.report.milestones[0].ownedFiles, ['greet.mjs', 'greet.test.mjs']);
});

test('gate reports pass only with evidence allowed for that role', () => {
  const readOnlyPayload = JSON.parse(gateReportJson(null, 'read-only review'));
  const readOnly = validateReport({ kind: 'gate', role: 'teamwork_spec_reviewer', payload: readOnlyPayload, ledger: [] });
  assert.equal(readOnly.ok, true, JSON.stringify(readOnly.errors));

  const parsedEvidence = parseCommandEvidence('evidenceId=ev-7 exitCode=0');
  assert.deepEqual(parsedEvidence, { evidenceId: 'ev-7', exitCode: 0 });
  const commandPayload = JSON.parse(gateReportJson({
    evidenceId: parsedEvidence.evidenceId,
    summary: `${GATE_COMMAND} exited 0`,
    cmd: GATE_COMMAND,
    exitCode: parsedEvidence.exitCode,
  }, 'verification'));
  const ledger = [{
    evidenceId: 'ev-7',
    cmd: GATE_COMMAND,
    role: 'teamwork_test_writer',
    exitCode: 0,
    timedOut: false,
    stdoutSha256: 'c'.repeat(64),
  }];
  const accepted = validateReport({
    kind: 'gate',
    role: 'teamwork_test_writer',
    payload: commandPayload,
    ledger,
    requireCommandEvidence: true,
  });
  assert.equal(accepted.ok, true, JSON.stringify(accepted.errors));

  // A pass report without host-recorded command evidence stays rejected for this role.
  const unsupported = validateReport({
    kind: 'gate',
    role: 'teamwork_test_writer',
    payload: readOnlyPayload,
    ledger,
    requireCommandEvidence: true,
  });
  assert.equal(unsupported.ok, false);
  assert.match(unsupported.errors.join(';'), /requires evidence from a host-recorded successful command/);
});

test('scenario constants carry the product-artifact markers used by the checks', () => {
  assert.ok(DRAFT_TEXT.includes(DRAFT_MARKER));
  assert.ok(DRAFT_TEXT.includes(GOAL));
  assert.ok(SPEC_TEXT.includes(SPEC_MARKER));
  assert.ok(SPEC_TEXT.includes('greet.mjs'));
});

test('environmentValues overrides scrubbed provider credentials with empty strings and adds the dummy key', () => {
  const modelEnv = scriptedModelEnv();
  const source = {
    OPENAI_API_KEY: 'real-secret-value',
    DEEPSEEK_API_KEY: 'another-real-secret',
    DSH_ACCEPTANCE_SCRIPTED_KEY: 'stale-value',
    PATH: '/usr/bin',
    CUSTOM_SETTING: 'kept',
  };
  const values = environmentValues(modelEnv, source);
  assert.equal(values.OPENAI_API_KEY, '');
  assert.equal(values.DEEPSEEK_API_KEY, '');
  assert.equal(values.DSH_ACCEPTANCE_SCRIPTED_KEY, modelEnv.env.DSH_ACCEPTANCE_SCRIPTED_KEY);
  // Preserved variables are inherited by the sandbox from the parent process;
  // the override map only carries scrubbed credentials and the dummy key.
  assert.equal('PATH' in values, false);
  assert.equal('CUSTOM_SETTING' in values, false);
  assert.equal(values.DSH_TELEMETRY_DISABLED, '1');
  assert.equal(source.OPENAI_API_KEY, 'real-secret-value');
  assert.ok(!JSON.stringify(values).includes('real-secret-value'));
});
