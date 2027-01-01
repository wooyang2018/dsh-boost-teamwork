import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  EXIT_CODES,
  extractReleaseSection,
  main as releaseNotesMain,
  parseChangelog,
  readReleaseNotes,
} from '../tools/release/release-notes.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const RELEASE_NOTES_CLI = path.join(REPO_ROOT, 'tools', 'release', 'release-notes.mjs');

function tempDir(t, prefix = 'bt-release-notes-') {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function writeChangelog(root, content) {
  fs.writeFileSync(path.join(root, 'CHANGELOG.md'), content);
}

async function invokeMain(argv, dependencies = {}) {
  let stdout = '';
  let stderr = '';
  const io = {
    stdout: { write(chunk) { stdout += chunk; } },
    stderr: { write(chunk) { stderr += chunk; } },
  };
  const exitCode = await releaseNotesMain(argv, io, dependencies);
  return { exitCode, stdout, stderr };
}

const ORDERED_CHANGELOG = [
  '# Changelog',
  '',
  '## Unreleased',
  '',
  '- pending changes',
  '',
  '## 0.1.1',
  '',
  '### Changed',
  '',
  '- Release publishing now runs on the maintainer machine.',
  '',
  '### Fixed',
  '',
  '- Installation docs no longer overclaim marketplace listing.',
  '',
  '## 0.1.0',
  '',
  '- older release',
  '',
].join('\n');

const TOP_CHANGELOG = [
  '# Changelog',
  '',
  '## 0.1.1',
  '',
  '### Changed',
  '',
  '- Release publishing now runs on the maintainer machine.',
  '',
  '### Fixed',
  '',
  '- Installation docs no longer overclaim marketplace listing.',
  '',
  '## 0.1.0',
  '',
  '- older release',
  '',
  '## Unreleased',
  '',
  '- later changes',
  '',
].join('\n');

test('parseChangelog splits level-two sections and keeps subheadings inside the body', () => {
  const parsed = parseChangelog(ORDERED_CHANGELOG);
  assert.equal(parsed.ok, true);
  assert.deepEqual(
    parsed.sections.map((section) => [section.title, section.isRelease, section.isUnreleased]),
    [
      ['Unreleased', false, true],
      ['0.1.1', true, false],
      ['0.1.0', true, false],
    ],
  );
  const current = parsed.sections[1];
  assert.match(current.body, /### Changed/);
  assert.match(current.body, /Release publishing now runs/);
  assert.equal(current.body.includes('## 0.1.0'), false);
  assert.equal(current.body.includes('older release'), false);
  assert.equal(parsed.sections[0].body, '- pending changes');
});

test('extractReleaseSection accepts only the topmost nonempty exact version heading', () => {
  const ok = extractReleaseSection(TOP_CHANGELOG, '0.1.1');
  assert.equal(ok.ok, true);
  assert.equal(ok.code, 'ok');
  assert.equal(ok.version, '0.1.1');
  assert.equal(ok.heading, '## 0.1.1');
  assert.match(ok.body, /^### Changed/);
  assert.match(ok.body, /### Fixed/);
  assert.equal(ok.body.includes('## 0.1.0'), false);

  // Unreleased above the target blocks even though the target is topmost release.
  const unreleasedAbove = extractReleaseSection('# Changelog\n\n## Unreleased\n\n- pending\n\n## 0.1.1\n\n- notes\n', '0.1.1');
  assert.equal(unreleasedAbove.ok, false);
  assert.equal(unreleasedAbove.code, 'unreleased-above');
  const lowerCaseUnreleased = extractReleaseSection('# Changelog\n\n## unreleased\n\n- pending\n\n## 0.1.1\n\n- notes\n', '0.1.1');
  assert.equal(lowerCaseUnreleased.code, 'unreleased-above');
  const bracketedUnreleased = extractReleaseSection('# Changelog\n\n## [Unreleased]\n\n- pending\n\n## 0.1.1\n\n- notes\n', '0.1.1');
  assert.equal(bracketedUnreleased.code, 'unreleased-above');

  // A newer release above the target means it is not the topmost release.
  const notTopmost = extractReleaseSection('# Changelog\n\n## 0.2.0\n\n- newer\n\n## 0.1.1\n\n- notes\n', '0.1.1');
  assert.equal(notTopmost.ok, false);
  assert.equal(notTopmost.code, 'not-topmost');
  assert.match(notTopmost.message, /0\.2\.0/);

  // Missing target, empty body, or duplicate target.
  const missing = extractReleaseSection(TOP_CHANGELOG, '0.9.9');
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'section-missing');
  const absentTop = extractReleaseSection('# Changelog\n\n## 0.1.0\n\n- older\n', '0.1.1');
  assert.equal(absentTop.code, 'section-missing');
  const empty = extractReleaseSection('# Changelog\n\n## 0.1.1\n\n   \n\t\n', '0.1.1');
  assert.equal(empty.ok, false);
  assert.equal(empty.code, 'section-empty');
  const headingOnly = extractReleaseSection('# Changelog\n\n## 0.1.1\n\n## 0.1.0\n\n- older\n', '0.1.1');
  assert.equal(headingOnly.code, 'section-empty');
  const duplicate = extractReleaseSection('# Changelog\n\n## 0.1.1\n\n- one\n\n## 0.1.1\n\n- two\n', '0.1.1');
  assert.equal(duplicate.ok, false);
  assert.equal(duplicate.code, 'section-duplicate');

  // Heading text must be exactly the version: suffixed, bracketed, or deeper headings do not match.
  for (const markdown of [
    '# Changelog\n\n## 0.1.1 - draft\n\n- notes\n',
    '# Changelog\n\n## [0.1.1]\n\n- notes\n',
    '# Changelog\n\n### 0.1.1\n\n- notes\n',
  ]) {
    const result = extractReleaseSection(markdown, '0.1.1');
    assert.equal(result.ok, false);
    assert.equal(result.code, 'section-missing', markdown);
  }

  // Non-release level-two headings above and Unreleased below are allowed.
  const metaAbove = extractReleaseSection('# Changelog\n\n## Overview\n\n- text\n\n## 0.1.1\n\n- notes\n\n## Unreleased\n\n- later\n', '0.1.1');
  assert.equal(metaAbove.ok, true);
  assert.equal(metaAbove.body, '- notes');

  const invalid = extractReleaseSection(TOP_CHANGELOG, 'v0.1.1');
  assert.equal(invalid.ok, false);
  assert.equal(invalid.code, 'version-invalid');
  assert.equal(extractReleaseSection(null, '0.1.1').ok, false);
});

test('readReleaseNotes maps section failures to exit 1 and read failures to exit 2', (t) => {
  const root = tempDir(t);
  writeChangelog(root, '# Changelog\n\n## 0.1.1\n\n- notes\n');
  const ok = readReleaseNotes({ root, version: '0.1.1' });
  assert.equal(ok.ok, true);
  assert.equal(ok.exitCode, 0);
  assert.equal(ok.body, '- notes');

  writeChangelog(root, '# Changelog\n\n## Unreleased\n\n- pending\n\n## 0.1.1\n\n- notes\n');
  const section = readReleaseNotes({ root, version: '0.1.1' });
  assert.equal(section.ok, false);
  assert.equal(section.exitCode, 1);
  assert.equal(section.code, 'unreleased-above');

  const missingFile = readReleaseNotes({ root: tempDir(t), version: '0.1.1' });
  assert.equal(missingFile.ok, false);
  assert.equal(missingFile.exitCode, 2);
  assert.equal(missingFile.code, 'changelog-unreadable');

  const readFailure = readReleaseNotes({
    root,
    version: '0.1.1',
    readFile() {
      throw new Error('EACCES: permission denied');
    },
  });
  assert.equal(readFailure.exitCode, 2);
  assert.match(readFailure.message, /EACCES/);
});

test('release-notes CLI prints the section for a valid topmost version and exits 0', async (t) => {
  const root = tempDir(t);
  writeChangelog(root, TOP_CHANGELOG);
  const result = await invokeMain(['--version', '0.1.1', '--root', root]);
  assert.equal(result.exitCode, EXIT_CODES.ok);
  assert.equal(result.stderr, '');
  assert.equal(result.stdout, `${extractReleaseSection(TOP_CHANGELOG, '0.1.1').body}\n`);
  assert.match(result.stdout, /^### Changed\n/);
  assert.equal(result.stdout.includes('## 0.1.0'), false);
  assert.equal(result.stdout.includes('## 0.1.1'), false);

  const equalsForm = await invokeMain([`--version=0.1.1`, `--root=${root}`]);
  assert.equal(equalsForm.exitCode, 0);
  assert.equal(equalsForm.stdout, result.stdout);
});

test('release-notes CLI exits 1 for missing, non-topmost, Unreleased-above, and empty sections', async (t) => {
  const cases = [
    ['# Changelog\n\n## 0.1.0\n\n- older\n', 'section-missing'],
    ['# Changelog\n\n## 0.2.0\n\n- newer\n\n## 0.1.1\n\n- notes\n', 'not-topmost'],
    ['# Changelog\n\n## Unreleased\n\n- pending\n\n## 0.1.1\n\n- notes\n', 'unreleased-above'],
    ['# Changelog\n\n## 0.1.1\n\n   \n', 'section-empty'],
  ];
  for (const [markdown, code] of cases) {
    const root = tempDir(t);
    writeChangelog(root, markdown);
    const result = await invokeMain(['--version', '0.1.1', '--root', root]);
    assert.equal(result.exitCode, 1, code);
    assert.equal(result.stdout, '', code);
    assert.match(result.stderr, new RegExp(`release-notes: .*${code === 'section-empty' ? 'empty' : code === 'unreleased-above' ? 'Unreleased' : code === 'not-topmost' ? 'topmost' : 'no level-two section'}`, 'i'), code);
  }
});

test('release-notes CLI exits 2 for invocation and read failures', async (t) => {
  const root = tempDir(t);
  writeChangelog(root, TOP_CHANGELOG);

  const missingVersion = await invokeMain(['--root', root]);
  assert.equal(missingVersion.exitCode, 2);
  assert.match(missingVersion.stderr, /--version is required/);

  const unknownFlag = await invokeMain(['--version', '0.1.1', '--root', root, '--bogus']);
  assert.equal(unknownFlag.exitCode, 2);
  assert.match(unknownFlag.stderr, /unknown argument: --bogus/);
  assert.match(unknownFlag.stderr, /Usage: node tools\/release\/release-notes\.mjs/);

  const positional = await invokeMain(['0.1.1']);
  assert.equal(positional.exitCode, 2);

  const duplicate = await invokeMain(['--version', '0.1.1', '--version', '0.1.1']);
  assert.equal(duplicate.exitCode, 2);

  const missingValue = await invokeMain(['--version']);
  assert.equal(missingValue.exitCode, 2);

  const invalidVersion = await invokeMain(['--version', 'v0.1.1', '--root', root]);
  assert.equal(invalidVersion.exitCode, 2);
  assert.match(invalidVersion.stderr, /plain SemVer/);

  const emptyValue = await invokeMain(['--version=']);
  assert.equal(emptyValue.exitCode, 2);

  const missingFile = await invokeMain(['--version', '0.1.1', '--root', tempDir(t)]);
  assert.equal(missingFile.exitCode, 2);
  assert.match(missingFile.stderr, /unable to read CHANGELOG\.md/);

  const thrownRead = await invokeMain(['--version', '0.1.1', '--root', root], {
    readFile() {
      throw new Error('disk failure');
    },
  });
  assert.equal(thrownRead.exitCode, 2);
  assert.match(thrownRead.stderr, /disk failure/);
});

test('release-notes CLI prints help without reading CHANGELOG and passes node --check style startup', async () => {
  const help = await invokeMain(['--help']);
  assert.equal(help.exitCode, 0);
  assert.match(help.stdout, /Usage: node tools\/release\/release-notes\.mjs --version/);
  assert.match(help.stdout, /Exit codes/);
  assert.equal(help.stderr, '');

  const spawn = spawnSync(process.execPath, [RELEASE_NOTES_CLI, '--help'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: 10_000,
  });
  assert.equal(spawn.status, 0, spawn.stderr);
  assert.match(spawn.stdout, /Usage: node tools\/release\/release-notes\.mjs/);
});
