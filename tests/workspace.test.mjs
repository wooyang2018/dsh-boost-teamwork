import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ensureArtifactDirs, writeRunArtifacts, appendDispatch,
  recordFrozenHashes, verifyFrozenHashes,
} from '../src/host/workspace.js';

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'bt-ws-')); }

test('workspace: artifact bus writes files and frozen hash detects tamper', () => {
  const root = tmpDir();
  fs.writeFileSync(path.join(root, 'frozen.txt'), 'frozen', 'utf8');
  const dirs = ensureArtifactDirs(root);
  const files = writeRunArtifacts(dirs, {
    request: '# ORIGINAL', spec: '# spec', briefing: 'b', projectPlan: '# PROJECT', progress: 'p', handoff: 'h',
  });
  assert.ok(files.originalRequest && fs.existsSync(files.originalRequest));
  assert.equal(fs.readFileSync(files.promptDraft, 'utf8'), '# spec');
  appendDispatch(dirs, 'dispatch m1');
  appendDispatch(dirs, 'dispatch m2');
  const dispatch = fs.readFileSync(path.join(dirs.orchestrator, 'dispatch.md'), 'utf8');
  assert.equal(dispatch.trim().split('\n').length, 2);
  const baseline = recordFrozenHashes(root, ['frozen.txt', 'missing.txt']);
  assert.equal(baseline['frozen.txt'].length, 64);
  assert.equal(baseline['missing.txt'], null);
  assert.equal(verifyFrozenHashes(root, baseline).ok, false); // missing frozen file -> not ok
  const base2 = recordFrozenHashes(root, ['frozen.txt']);
  assert.equal(verifyFrozenHashes(root, base2).ok, true);
  fs.writeFileSync(path.join(root, 'frozen.txt'), 'tampered');
  const res = verifyFrozenHashes(root, base2);
  assert.equal(res.ok, false);
  assert.match(res.errors[0], /frozen file changed/);
});
