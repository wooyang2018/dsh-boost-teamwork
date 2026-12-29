import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  isProtectedFile, scanProtectedFiles, snapshotProtected, verifyProtected, computeVerdict, VERDICTS,
} from '../src/kernel/contract.js';

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'bt-contract-')); }
function repo() {
  const d = tmp();
  fs.mkdirSync(path.join(d, 'src'), { recursive: true });
  fs.mkdirSync(path.join(d, 'tests'), { recursive: true });
  fs.mkdirSync(path.join(d, 'node_modules', 'x'), { recursive: true });
  fs.writeFileSync(path.join(d, 'src', 'app.js'), 'export const a = 1;\n');
  fs.writeFileSync(path.join(d, 'tests', 'app.test.js'), 'test("a", () => {});\n');
  fs.writeFileSync(path.join(d, 'package.json'), '{"name":"x"}');
  fs.writeFileSync(path.join(d, 'pytest.ini'), '[pytest]\n');
  fs.writeFileSync(path.join(d, 'node_modules', 'x', 'x.test.js'), 'ignored');
  fs.writeFileSync(path.join(d, 'README.md'), 'hello');
  return d;
}

test('contract: isProtectedFile classifies tests/configs and ignores source', () => {
  assert.equal(isProtectedFile('tests/app.test.js'), true);
  assert.equal(isProtectedFile('src/app.test.js'), true);
  assert.equal(isProtectedFile('src/foo.spec.ts'), true);
  assert.equal(isProtectedFile('pytest.ini'), true);
  assert.equal(isProtectedFile('conftest.py'), true);
  assert.equal(isProtectedFile('tsconfig.json'), true);
  assert.equal(isProtectedFile('package.json'), true);
  assert.equal(isProtectedFile('src/app.js'), false);
  assert.equal(isProtectedFile('README.md'), false);
  assert.equal(isProtectedFile('src/test_helpers.py'), true);
});

test('contract: scan skips node_modules and snapshots protected files', () => {
  const d = repo();
  const files = scanProtectedFiles(d);
  assert.ok(files.includes('tests/app.test.js'));
  assert.ok(files.includes('pytest.ini'));
  assert.ok(files.includes('package.json'));
  assert.ok(!files.some((f) => f.includes('node_modules')));
  assert.ok(!files.includes('src/app.js'));
  const snap = snapshotProtected(d);
  assert.equal(Object.keys(snap.files).length, files.length);
  assert.equal(snap.files['tests/app.test.js'].length, 64);
});

test('contract: modifying a recorded test or config is a violation; adding a new test is allowed', () => {
  const d = repo();
  const snap = snapshotProtected(d);
  assert.equal(verifyProtected(d, snap).ok, true);
  // agent fixes production code: allowed
  fs.writeFileSync(path.join(d, 'src', 'app.js'), 'export const a = 2;\n');
  assert.equal(verifyProtected(d, snap).ok, true);
  // agent adds a new test file: allowed
  fs.writeFileSync(path.join(d, 'tests', 'new.test.js'), 'test("new", () => {});\n');
  assert.equal(verifyProtected(d, snap).ok, true);
  // agent weakens an existing test: refuted
  fs.writeFileSync(path.join(d, 'tests', 'app.test.js'), 'test("a", () => { expect(true).toBe(true); });\n');
  const res = verifyProtected(d, snap);
  assert.equal(res.ok, false);
  assert.deepEqual(res.violations, [{ path: 'tests/app.test.js', kind: 'modified' }]);
  // deleting a recorded config file: violation
  fs.unlinkSync(path.join(d, 'pytest.ini'));
  const res2 = verifyProtected(d, snap);
  assert.ok(res2.violations.some((v) => v.path === 'pytest.ini' && v.kind === 'removed'));
});

test('contract: tri-state verdict', () => {
  assert.deepEqual(VERDICTS, ['verified', 'refuted', 'unverified']);
  assert.equal(computeVerdict({ gates: [], protectedOk: true }), 'unverified');
  assert.equal(computeVerdict({ gates: [{ verdict: 'pass', evidence: [{ cmd: 't', exitCode: 0 }] }], protectedOk: true }), 'verified');
  assert.equal(computeVerdict({ gates: [{ verdict: 'pass', evidence: [] }], protectedOk: true }), 'unverified');
  assert.equal(computeVerdict({ gates: [{ verdict: 'pass', evidence: [{ cmd: 't' }] }], protectedOk: false }), 'refuted');
  assert.equal(computeVerdict({ gates: [{ verdict: 'revise', findings: [{}] }], protectedOk: true }), 'refuted');
  assert.equal(computeVerdict({ gates: [{ verdict: 'pass', evidence: [{ cmd: 't' }] }], protectedOk: true, requiredCount: 3 }), 'unverified');
});
