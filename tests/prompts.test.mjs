import test from 'node:test';
import assert from 'node:assert/strict';
import { BOOST, TEAMWORK } from '../src/prompts/roles.js';

test('prompt catalog keeps the role keys the host dispatches', () => {
  for (const k of ['triage', 'workerL0', 'improvementWorker', 'investigatorWorker', 'falsifierWorker', 'leadVerifyPrompt']) {
    assert.equal(typeof BOOST[k], 'string', `BOOST.${k}`);
    assert.ok(BOOST[k].length > 80, `BOOST.${k} should be a substantive prompt`);
  }
  for (const k of ['interviewer', 'sentinel', 'orchestrator', 'explorer', 'worker', 'reviewer', 'challenger', 'auditor', 'victoryAuditor']) {
    assert.equal(typeof TEAMWORK[k], 'string', `TEAMWORK.${k}`);
    assert.ok(TEAMWORK[k].length > 80, `TEAMWORK.${k} should be a substantive prompt`);
  }
});

test('Boost prompts follow the official Boost pipeline shape', () => {
  assert.match(BOOST.triage, /Solo/);
  assert.match(BOOST.triage, /Delegation/);
  assert.match(BOOST.triage, /DeepCoder/);
  assert.match(BOOST.triage, /DeepInvestigator/);
  assert.match(BOOST.triage, /No pre-work/i);
  assert.match(BOOST.deepCoderCoordinator, /improvement worker/i);
  assert.match(BOOST.deepCoderCoordinator, /prior attempt|prior_attempt/i);
  assert.match(BOOST.improvementWorker, /Understand the task independently FIRST/i);
  assert.match(BOOST.improvementWorker, /Skepticism Disclaimer/);
  assert.match(BOOST.improvementWorker, /What the prior attempt got wrong/);
  assert.match(BOOST.improvementWorker, /Verification Record/);
  assert.match(BOOST.improvementWorker, /no interim progress updates/i);
  assert.match(BOOST.falsifierWorker, /claim -> evidence cited -> what the code actually shows -> corrected finding/i);
  assert.doesNotMatch(BOOST.improvementWorker, /Round 0 report lists any Known Issues/);
});

test('Teamwork prompts follow the official Teamwork core', () => {
  assert.match(TEAMWORK.interviewer, /What the user|Specify what, not how/i);
  assert.match(TEAMWORK.interviewer, /Acceptance Criteria/);
  assert.match(TEAMWORK.interviewer, /Integrity mode/);
  assert.match(TEAMWORK.interviewer, /\[skip-interview\]|skip-interview/i);
  assert.match(TEAMWORK.sentinel, /ORIGINAL_REQUEST\.md/);
  assert.match(TEAMWORK.sentinel, /Task Interview/i);
  assert.match(TEAMWORK.orchestrator, /3-stage loop/i);
  assert.match(TEAMWORK.orchestrator, /Gate 1/);
  assert.match(TEAMWORK.orchestrator, /Gate 2/);
  assert.match(TEAMWORK.orchestrator, /32 repair iterations/i);
  assert.match(TEAMWORK.orchestrator, /"milestones"/);
  assert.match(TEAMWORK.reviewer, /JSON/);
  assert.match(TEAMWORK.challenger, /JSON/);
  assert.match(TEAMWORK.auditor, /JSON/);
  assert.match(TEAMWORK.testWriter, /Gate 1/);
  assert.match(TEAMWORK.specMiner, /SPEC\.md/);
  assert.match(TEAMWORK.specReviewer, /SPEC\.md/);
  assert.match(TEAMWORK.victoryAuditor, /Phase A/);
  assert.match(TEAMWORK.victoryAuditor, /Phase B/);
  assert.match(TEAMWORK.victoryAuditor, /Phase C/);
  assert.match(TEAMWORK.victoryAuditor, /VICTORY CONFIRMED/);
  assert.match(TEAMWORK.victoryAuditor, /VICTORY REJECTED/);
});
