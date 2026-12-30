import test from 'node:test';
import assert from 'node:assert/strict';
import { parseReportJson, parseStrictReport, validateReport } from '../src/kernel/reports.js';

test('parseReportJson accepts only plain objects', () => {
  assert.deepEqual(parseReportJson('{"a":1}'), { ok: true, value: { a: 1 } });
  assert.equal(parseReportJson('[1]').ok, false);
  assert.equal(parseReportJson('"x"').ok, false);
  assert.equal(parseReportJson('null').ok, false);
  assert.equal(parseReportJson('').ok, false);
  assert.equal(parseReportJson('{bad').ok, false);
  assert.equal(parseReportJson(undefined).ok, false);
});

test('parseStrictReport requires exactly one bt-report fence with valid JSON', () => {
  const ok = parseStrictReport('report prose\n```bt-report\n{"verdict":"revise"}\n```');
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.value, { verdict: 'revise' });
  assert.equal(parseStrictReport('```json\n{"verdict":"pass"}\n```').ok, false);
  assert.equal(parseStrictReport('{"verdict":"pass"}').ok, false);
  assert.equal(parseStrictReport('```bt-report\n{"verdict":"pass"}\n```\n```bt-report\n{"verdict":"pass"}\n```').ok, false);
  assert.equal(parseStrictReport('```bt-report\n[1]\n```').ok, false);
  assert.equal(parseStrictReport('').ok, false);
});

test('validateReport: plan schema via validateMilestones', () => {
  const good = validateReport({ kind: 'plan', payload: { milestones: [{ id: 'm1', title: 'a', ownedFiles: ['a.js'], dependsOn: [] }] } });
  assert.equal(good.ok, true);
  assert.deepEqual(good.report.milestones, [{ id: 'm1', title: 'a', ownedFiles: ['a.js'], dependsOn: [] }]);
  assert.equal(validateReport({ kind: 'plan', payload: {} }).ok, false);
  assert.equal(validateReport({ kind: 'plan', payload: { milestones: [] } }).ok, false);
  const overlap = validateReport({ kind: 'plan', payload: { milestones: [
    { id: 'm1', title: 'a', ownedFiles: ['shared.js'] },
    { id: 'm2', title: 'b', ownedFiles: ['shared.js'] },
  ] } });
  assert.equal(overlap.ok, false);
  assert.ok(overlap.errors.some((e) => e.includes('owned by both')));
});

test('validateReport: gate verdicts are fail-closed', () => {
  assert.equal(validateReport({ kind: 'gate', role: 'teamwork_reviewer', payload: { verdict: 'pass', evidence: [] } }).ok, false, 'pass needs evidence');
  assert.equal(validateReport({ kind: 'gate', role: 'teamwork_reviewer', payload: { verdict: 'pass', evidence: [{ summary: 'read diff' }] } }).ok, true);
  assert.equal(validateReport({ kind: 'gate', role: 'teamwork_reviewer', payload: { verdict: 'revise', findings: [] } }).ok, false, 'revise needs blocking finding');
  assert.equal(validateReport({ kind: 'gate', role: 'teamwork_reviewer', payload: { verdict: 'revise', findings: [{ severity: 'high', message: 'bug' }] } }).ok, true);
  assert.equal(validateReport({ kind: 'gate', role: 'teamwork_reviewer', payload: { verdict: 'approved', evidence: [{ summary: 'x' }] } }).ok, false, 'unknown verdict rejected');
  assert.equal(validateReport({ kind: 'gate', role: 'teamwork_reviewer', payload: { verdict: 'pass', evidence: [{ summary: '' }] } }).ok, true, 'evidence presence is schema-level; empty summary still an item');
  assert.equal(validateReport({ kind: 'gate', role: 'teamwork_reviewer', payload: null }).ok, false);
  assert.equal(validateReport({ kind: 'bogus', payload: {} }).ok, false);
});

test('validateReport: test writer pass requires a successful host-recorded command evidenceId', () => {
  const ledger = [
    { evidenceId: 'ev-1', cmd: 'npm test', exitCode: 0, timedOut: false, stdoutSha256: 'a'.repeat(64) },
    { evidenceId: 'ev-2', cmd: 'npm run bench', exitCode: 1, timedOut: false, stdoutSha256: 'b'.repeat(64) },
    { evidenceId: 'ev-3', cmd: 'npm run slow', exitCode: 0, timedOut: true, stdoutSha256: 'c'.repeat(64) },
  ];
  const tw = (evidence) => validateReport({ kind: 'gate', role: 'teamwork_test_writer', payload: { verdict: 'pass', findings: [], evidence }, ledger, requireCommandEvidence: true });
  assert.equal(tw([{ summary: 'trust me' }]).ok, false, 'no evidenceId');
  assert.equal(tw([{ evidenceId: 'ev-9', summary: 'unknown' }]).ok, false, 'unknown evidenceId');
  assert.equal(tw([{ evidenceId: 'ev-2', cmd: 'npm run bench', exitCode: 1 }]).ok, false, 'failing command cannot prove pass');
  assert.equal(tw([{ evidenceId: 'ev-3', cmd: 'npm run slow', exitCode: 0 }]).ok, false, 'timed out command cannot prove pass');
  assert.equal(tw([{ evidenceId: 'ev-1', cmd: 'npm test', exitCode: 1 }]).ok, false, 'exit mismatch');
  assert.equal(tw([{ evidenceId: 'ev-1', cmd: 'other command', exitCode: 0 }]).ok, false, 'cmd mismatch');
  assert.equal(tw([{ evidenceId: 'ev-1', cmd: 'npm test', exitCode: 0, summary: '3 passed' }]).ok, true);
  // reviewer pass does not need a command ledger entry
  assert.equal(validateReport({ kind: 'gate', role: 'teamwork_reviewer', payload: { verdict: 'pass', evidence: [{ summary: 'read the diff' }] }, ledger }).ok, true);
  // a fabricated evidenceId is rejected even for reviewer
  assert.equal(validateReport({ kind: 'gate', role: 'teamwork_reviewer', payload: { verdict: 'pass', evidence: [{ evidenceId: 'ev-99', summary: 'x' }] }, ledger }).ok, false);
  // victory auditor pass requires a ledgered command
  assert.equal(validateReport({ kind: 'gate', role: 'teamwork_victory_auditor', payload: { verdict: 'pass', evidence: [{ summary: 'looks good' }] }, ledger, requireCommandEvidence: true }).ok, false);
  assert.equal(validateReport({ kind: 'gate', role: 'teamwork_victory_auditor', payload: { verdict: 'pass', evidence: [{ evidenceId: 'ev-1', cmd: 'npm test', exitCode: 0 }] }, ledger, requireCommandEvidence: true }).ok, true);
});
