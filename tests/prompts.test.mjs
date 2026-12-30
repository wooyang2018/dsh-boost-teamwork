import test from 'node:test';
import assert from 'node:assert/strict';
import { BOOST, TEAMWORK } from '../src/prompts/roles.js';

test('prompt catalog contains exactly the reachable role prompts', () => {
  const boostKeys = ['triage', 'workerL0', 'improvementWorker', 'investigatorWorker', 'falsifierWorker', 'leadVerifyPrompt'];
  const teamworkKeys = ['interviewer', 'orchestrator', 'specMiner', 'specReviewer', 'worker', 'reviewer', 'challenger', 'testWriter', 'victoryAuditor'];
  assert.deepEqual(Object.keys(BOOST).sort(), [...boostKeys].sort());
  assert.deepEqual(Object.keys(TEAMWORK).sort(), [...teamworkKeys].sort());
  for (const k of boostKeys) {
    assert.equal(typeof BOOST[k], 'string', `BOOST.${k}`);
    assert.ok(BOOST[k].length > 80, `BOOST.${k} should be a substantive prompt`);
  }
  for (const k of teamworkKeys) {
    assert.equal(typeof TEAMWORK[k], 'string', `TEAMWORK.${k}`);
    assert.ok(TEAMWORK[k].length > 80, `TEAMWORK.${k} should be a substantive prompt`);
  }
  // Unreachable blueprints were removed and must not silently come back.
  for (const k of ['deepCoderCoordinator', 'investigatorCoordinator']) assert.equal(BOOST[k], undefined, k);
  for (const k of ['sentinel', 'explorer', 'auditor']) assert.equal(TEAMWORK[k], undefined, k);
});

test('Boost prompts follow the official Boost pipeline shape', () => {
  assert.match(BOOST.triage, /Solo/);
  assert.match(BOOST.triage, /Delegation/);
  assert.match(BOOST.triage, /DeepCoder/);
  assert.match(BOOST.triage, /DeepInvestigator/);
  assert.match(BOOST.triage, /No pre-work/i);
  assert.match(BOOST.improvementWorker, /Understand the task independently FIRST/i);
  assert.match(BOOST.improvementWorker, /Skepticism Disclaimer/);
  assert.match(BOOST.improvementWorker, /What the prior attempt got wrong/);
  assert.match(BOOST.improvementWorker, /Verification Record/);
  assert.match(BOOST.improvementWorker, /no interim progress updates/i);
  assert.match(BOOST.falsifierWorker, /claim -> evidence cited -> what the code actually shows -> corrected finding/i);
  assert.match(BOOST.falsifierWorker, /must not modify any repository file/i);
  assert.match(BOOST.leadVerifyPrompt, /bt_boost_verify/);
  assert.doesNotMatch(BOOST.improvementWorker, /Round 0 report lists any Known Issues/);
});

test('Teamwork prompts follow the official Teamwork core and structured-report contract', () => {
  assert.match(TEAMWORK.interviewer, /What the user|Specify what, not how/i);
  assert.match(TEAMWORK.interviewer, /Acceptance Criteria/);
  assert.match(TEAMWORK.interviewer, /Integrity mode/);
  assert.match(TEAMWORK.interviewer, /\[skip-interview\]|skip-interview/i);
  assert.doesNotMatch(TEAMWORK.orchestrator, /spec miner|spec reviewer/i, 'no promise of undispatched roles');
  assert.match(TEAMWORK.orchestrator, /3-stage loop/i);
  assert.match(TEAMWORK.orchestrator, /Gate 1/);
  assert.match(TEAMWORK.orchestrator, /Gate 2/);
  assert.match(TEAMWORK.orchestrator, /32 repair iterations/i);
  assert.match(TEAMWORK.orchestrator, /"milestones"/);
  assert.match(TEAMWORK.orchestrator, /bt_submit_report/);
  for (const key of ['reviewer', 'challenger', 'testWriter']) {
    assert.match(TEAMWORK[key], /bt_submit_report/, key);
    assert.match(TEAMWORK[key], /bt-report/, key);
    assert.match(TEAMWORK[key], /"verdict":"pass\|revise\|reject"/, key);
  }
  assert.match(TEAMWORK.testWriter, /Gate 1/);
  assert.match(TEAMWORK.testWriter, /may run the full canonical build/i);
  assert.match(TEAMWORK.testWriter, /bt_run_command/);
  assert.match(TEAMWORK.testWriter, /evidenceId/);
  assert.match(TEAMWORK.challenger, /never edit product code/i);
  assert.match(TEAMWORK.challenger, /bt_run_command/);
  assert.doesNotMatch(TEAMWORK.reviewer, /pwsh|shell/i, 'reviewer does not execute commands');
  assert.match(TEAMWORK.specMiner, /SPEC\.md/);
  assert.match(TEAMWORK.specReviewer, /bt_submit_report/);
  assert.match(TEAMWORK.specReviewer, /read-only/i);
  assert.match(TEAMWORK.victoryAuditor, /Phase A/);
  assert.match(TEAMWORK.victoryAuditor, /Phase B/);
  assert.match(TEAMWORK.victoryAuditor, /Phase C/);
  assert.match(TEAMWORK.victoryAuditor, /VICTORY CONFIRMED/);
  assert.match(TEAMWORK.victoryAuditor, /VICTORY REJECTED/);
  assert.match(TEAMWORK.victoryAuditor, /bt_run_command/);
});
