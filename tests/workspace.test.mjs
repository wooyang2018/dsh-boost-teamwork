import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  slugify, createProjectWorkspace, writeRunArtifacts, appendDispatch,
  recordFrozenHashes, verifyFrozenHashes,
} from '../src/host/workspace.js';

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'bt-ws-')); }
function makeGitRepo() {
  const src = tmpDir();
  fs.writeFileSync(path.join(src, 'a.txt'), 'original', 'utf8');
  fs.writeFileSync(path.join(src, 'frozen.txt'), 'frozen', 'utf8');
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: src });
  execFileSync('git', ['add', '-A'], { cwd: src });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init'], { cwd: src });
  return src;
}

test('workspace: creates isolated copy with git history, .agents/teamwork excluded, source untouched', () => {
  const src = makeGitRepo();
  const rootDir = tmpDir();
  const ws = createProjectWorkspace({ rootDir, slug: slugify('Migrate Auth!'), sourceRepo: src });
  assert.equal(ws.git, true);
  assert.notEqual(ws.root, src);
  assert.equal(fs.readFileSync(path.join(ws.root, 'a.txt'), 'utf8'), 'original');
  // editing the copy does not touch the source
  fs.writeFileSync(path.join(ws.root, 'a.txt'), 'changed');
  assert.equal(fs.readFileSync(path.join(src, 'a.txt'), 'utf8'), 'original');
  // .git history is present in the copy
  const log = execFileSync('git', ['log', '--oneline'], { cwd: ws.root, encoding: 'utf8' });
  assert.match(log, /init/);
  // exclude file protects coordination metadata from git status
  fs.writeFileSync(path.join(ws.tw, 'ORIGINAL_REQUEST.md'), '# req');
  const status = execFileSync('git', ['status', '--short'], { cwd: ws.root, encoding: 'utf8' });
  assert.ok(!status.includes('.agents'), `git status should not show .agents/teamwork: ${status}`);
  // tracked .gitignore untouched / absent
  assert.equal(fs.existsSync(path.join(ws.root, '.gitignore')), false);
  // second creation with same slug refuses to overwrite
  assert.throws(() => createProjectWorkspace({ rootDir, slug: slugify('Migrate Auth!'), sourceRepo: src }), /already exists/);
});

test('workspace: non-git source directory copies without git', () => {
  const src = tmpDir(); fs.writeFileSync(path.join(src, 'x.js'), '1');
  const ws = createProjectWorkspace({ rootDir: tmpDir(), slug: 'plain', sourceRepo: src });
  assert.equal(ws.git, false);
  assert.equal(fs.readFileSync(path.join(ws.root, 'x.js'), 'utf8'), '1');
});

test('workspace: artifact bus writes files and frozen hash detects tamper', () => {
  const src = makeGitRepo();
  const ws = createProjectWorkspace({ rootDir: tmpDir(), slug: 'p', sourceRepo: src });
  const files = writeRunArtifacts(ws.dirs, {
    request: '# ORIGINAL', spec: '# spec', briefing: 'b', projectPlan: '# PROJECT', progress: 'p', handoff: 'h',
  });
  assert.ok(files.originalRequest && fs.existsSync(files.originalRequest));
  assert.equal(fs.readFileSync(files.promptDraft, 'utf8'), '# spec');
  appendDispatch(ws.dirs, 'dispatch m1');
  appendDispatch(ws.dirs, 'dispatch m2');
  const dispatch = fs.readFileSync(path.join(ws.dirs.orchestrator, 'dispatch.md'), 'utf8');
  assert.equal(dispatch.trim().split('\n').length, 2);
  const baseline = recordFrozenHashes(ws.root, ['frozen.txt', 'missing.txt']);
  assert.equal(baseline['frozen.txt'].length, 64);
  assert.equal(baseline['missing.txt'], null);
  assert.equal(verifyFrozenHashes(ws.root, baseline).ok, false); // missing frozen file -> not ok
  const base2 = recordFrozenHashes(ws.root, ['frozen.txt']);
  assert.equal(verifyFrozenHashes(ws.root, base2).ok, true);
  fs.writeFileSync(path.join(ws.root, 'frozen.txt'), 'tampered');
  const res = verifyFrozenHashes(ws.root, base2);
  assert.equal(res.ok, false);
  assert.match(res.errors[0], /frozen file changed/);
});
