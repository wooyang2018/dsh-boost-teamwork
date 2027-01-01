import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { gzipSync } from 'node:zlib';
import { PackError } from '../tools/lib/pack.mjs';
import { inspectTarBuffer, sha256Hex } from '../tools/lib/tar.mjs';
import {
  checkRegistry,
  classifyNpmViewRun,
  isConfirmedRegistryAbsence,
  lookupRegistryVersions,
  parseNpmVersionsOutput,
  parseNpmViewOutput,
} from '../tools/release/registry.mjs';
import { main as registryMain } from '../tools/release/check-registry.mjs';
import { checkMarketAssets, inspectRasterImage, main as preflightMain, runPreflight } from '../tools/release/preflight.mjs';
import { DownloadError, downloadBounded } from '../tools/release/http.mjs';
import {
  buildContentManifest,
  canonicalPackageJsonEntry,
  compareTarballContents,
  verifyIntegrity,
  verifyPublishedTarball,
  verifyTarballBuffer,
} from '../tools/release/tarball.mjs';
import { main as tarballMain } from '../tools/release/check-tarball.mjs';
import { redactSecrets } from '../tools/release/diagnostics.mjs';
import { compareSemver, isValidDistTag, parseReleaseTag, parseSemver, resolveDistTag } from '../tools/release/semver.mjs';
import { checkVersionIdentity, checkVersionReferences, extractHostVersions, extractVersionReferences } from '../tools/release/version.mjs';
import { listenOnSafePort } from './helpers/loopback-server.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const PREFLIGHT_CLI = path.join(REPO_ROOT, 'tools', 'release', 'preflight.mjs');
const REGISTRY_CLI = path.join(REPO_ROOT, 'tools', 'release', 'check-registry.mjs');
const TARBALL_CLI = path.join(REPO_ROOT, 'tools', 'release', 'check-tarball.mjs');
const PREFLIGHT_LABELS = [
  'version.package',
  'version.tag',
  'version.host',
  'version.references',
  'release.dist-tag',
  'changelog.top',
  'market.icon',
  'market.screenshots',
  'git.head',
  'git.clean',
  'git.origin-main',
  'tag.local',
  'tag.remote',
  'registry.exact',
  'registry.monotonic',
  'docs.gate',
  'tests.unit',
  'pack.fresh',
  'pack.verify',
];

function tempDir(t, prefix = 'bt-release-') {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function writeText(root, relative, content) {
  const full = path.join(root, ...relative.split('/'));
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

function writeBinary(root, relative, content) {
  const full = path.join(root, ...relative.split('/'));
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

// Real decodable 1x1 PNG (valid chunk CRCs and zlib image data).
const TINY_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');

function minimalPng() {
  return Buffer.from(TINY_PNG);
}

function makeReleaseRepo(t, { version = '0.1.0', hostVersion = version, name = 'fixture-pkg' } = {}) {
  const root = tempDir(t, 'bt-release-repo-');
  writeText(root, 'package.json', `${JSON.stringify({ name, version, files: ['lib'] }, null, 2)}\n`);
  writeText(root, 'src/host/index.js', `const VERSION = '${hostVersion}';\n`);
  writeText(root, 'lib/hello.txt', 'hello\n');
  const references = `Install ${name}@${version} or use ${name}-${version}.tgz (DSH 0.4.0-rc.2 is unrelated).\n`;
  writeText(root, 'README.md', references);
  writeText(root, 'README.zh.md', references);
  writeText(root, 'docs/installation.md', references);
  writeText(root, 'tools/install/install-desktop.ps1', `[string]$Tarball = '${name}-${version}.tgz` + "'\n");
  writeText(root, 'CHANGELOG.md', `# Changelog\n\n## ${version}\n\n- Fixture release notes for ${version}.\n`);
  writeBinary(root, 'icon-180.png', minimalPng(180, 180));
  writeBinary(root, 'docs/screenshots/shot.png', minimalPng(16, 9));
  writeText(root, 'screenshots.json', `${JSON.stringify(['docs/screenshots/shot.png'], null, 2)}\n`);
  return root;
}

function makeTarHeader({ name, size, mtime = 0, mode = 0o644, type = '0' }) {
  const header = Buffer.alloc(512, 0);
  header.write(name, 0, 100, 'utf8');
  header.write(`${mode.toString(8).padStart(7, '0')}\0`, 100, 8, 'ascii');
  header.write('0000000\0', 108, 8, 'ascii');
  header.write('0000000\0', 116, 8, 'ascii');
  header.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
  header.write(`${mtime.toString(8).padStart(11, '0')}\0`, 136, 12, 'ascii');
  header.fill(0x20, 148, 156);
  header.write(type, 156, 1, 'ascii');
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  let checksum = 0;
  for (const byte of header) checksum += byte;
  header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  return header;
}

function buildTar(entries, { mtime = 0 } = {}) {
  const chunks = [];
  for (const entry of entries) {
    const content = Buffer.isBuffer(entry.content) ? entry.content : Buffer.from(entry.content ?? '', 'utf8');
    chunks.push(makeTarHeader({ name: entry.name, size: content.length, mtime: entry.mtime ?? mtime }));
    if (content.length > 0) {
      const padded = Buffer.alloc(Math.ceil(content.length / 512) * 512, 0);
      content.copy(padded);
      chunks.push(padded);
    }
  }
  chunks.push(Buffer.alloc(1024, 0));
  return Buffer.concat(chunks);
}

function gzipTar(entries, { mtime = 0, level = 6 } = {}) {
  return gzipSync(buildTar(entries, { mtime }), { level });
}

function packageEntries(root, { hello, extra = [] } = {}) {
  const entries = [
    { name: 'package/package.json', content: fs.readFileSync(path.join(root, 'package.json')) },
    { name: 'package/lib/hello.txt', content: hello ?? fs.readFileSync(path.join(root, 'lib', 'hello.txt')) },
  ];
  for (const [name, content] of extra) entries.push({ name, content });
  return entries;
}

async function startServer(t, handler) {
  const server = http.createServer(handler);
  await listenOnSafePort(server);
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(() => resolve()));
  });
  const address = server.address();
  return { server, url: `http://127.0.0.1:${address.port}` };
}

function presentOutput(version, tarballUrl, integrity) {
  return JSON.stringify({
    version,
    'dist.tarball': tarballUrl,
    ...(integrity === undefined ? {} : { 'dist.integrity': integrity }),
  });
}

function fakeRunner(run) {
  return async () => run;
}

async function invokeMain(mainFunction, argv, dependencies = {}) {
  let stdout = '';
  let stderr = '';
  const io = {
    stdout: { write(chunk) { stdout += chunk; } },
    stderr: { write(chunk) { stderr += chunk; } },
  };
  const exitCode = await mainFunction(argv, io, dependencies);
  return { exitCode, stdout, stderr };
}

function preflightDependencies(root, overrides = {}) {
  const calls = { docs: 0, tests: 0, pack: 0, verify: 0, git: [], registry: [] };
  const dependencies = {
    root,
    async runGit(args) {
      calls.git.push(args);
      if (args[0] === 'rev-parse' && args[1] === '--verify' && args[2] === 'HEAD') {
        return { status: 0, stdout: `${'a'.repeat(40)}\n`, stderr: '' };
      }
      if (args[0] === 'status') return { status: 0, stdout: '', stderr: '' };
      if (args[0] === 'fetch') return { status: 0, stdout: '', stderr: '' };
      if (args[0] === 'merge-base' && args[1] === '--is-ancestor') return { status: 0, stdout: '', stderr: '' };
      if (args[0] === 'rev-parse' && args[1] === '--verify' && args[2] === '--quiet') {
        return { status: 1, stdout: '', stderr: '' };
      }
      if (args[0] === 'ls-remote') return { status: 0, stdout: '', stderr: '' };
      return { status: 128, stdout: '', stderr: `unexpected git arguments: ${args.join(' ')}` };
    },
    async npmRunner(request) {
      calls.registry.push(request);
      if (request.kind === 'versions') {
        return { status: 0, stdout: JSON.stringify(['0.0.1']), stderr: '' };
      }
      return { status: 1, stdout: '', stderr: 'npm error code E404\nnpm error 404 Not Found' };
    },
    async checkDocs() {
      calls.docs += 1;
      return { errors: [], pageCount: 4, linkCount: 7 };
    },
    async runTests() {
      calls.tests += 1;
      return { ok: true, status: 'pass', message: 'test suite passed (fake)' };
    },
    async pack() {
      calls.pack += 1;
      return { tarball: path.join(root, '.tmp', 'pack-verify', 'fresh.tgz'), directory: path.join(root, '.tmp', 'pack-verify'), stdout: '', stderr: '' };
    },
    async verifyTarball() {
      calls.verify += 1;
      return {
        ok: true,
        files: [
          { path: 'lib/hello.txt', size: 6, sha256: '1'.repeat(64) },
          { path: 'package.json', size: 20, sha256: '2'.repeat(64) },
        ],
        directories: [],
        violations: [],
        totalBytes: 26,
        declarations: [{ pattern: 'lib', matches: 1 }],
      };
    },
    ...overrides,
  };
  return { dependencies, calls };
}

// ---------------------------------------------------------------------------
// SemVer, tags, host VERSION drift, and dist-tag policy
// ---------------------------------------------------------------------------

test('semver accepts plain and prerelease versions and rejects malformed values', () => {
  const stable = parseSemver('0.1.0');
  assert.equal(stable?.isPrerelease, false);
  assert.deepEqual(stable?.prerelease, []);
  const pre = parseSemver('0.2.0-rc.1');
  assert.equal(pre?.isPrerelease, true);
  assert.deepEqual(pre?.prerelease, ['rc', '1']);
  for (const invalid of ['1.0', '01.0.0', 'v0.1.0', '1.0.0-01', '', '1.0.0.0', null]) {
    assert.equal(parseSemver(invalid), null, `expected ${JSON.stringify(invalid)} to be invalid`);
  }
  assert.equal(parseReleaseTag('v0.1.0')?.version, '0.1.0');
  assert.equal(parseReleaseTag('v0.2.0-rc.1')?.version, '0.2.0-rc.1');
  assert.equal(parseReleaseTag('0.1.0'), null);
  assert.equal(parseReleaseTag('v0.1'), null);
});

test('version identity checks plain version, tag agreement, and host drift', () => {
  const manifest = { name: 'fixture-pkg', version: '0.1.0' };
  const hostSource = "const VERSION = '0.1.0';\n";
  assert.equal(extractHostVersions(hostSource).length, 1);

  const ok = checkVersionIdentity({ manifest, hostSource, expectedVersion: '0.1.0', tag: 'v0.1.0' });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.failures, []);
  assert.equal(ok.expectedTag, 'v0.1.0');

  const tagMismatch = checkVersionIdentity({ manifest, hostSource, tag: 'v0.2.0' });
  assert.equal(tagMismatch.ok, false);
  assert.deepEqual(tagMismatch.failures.map((failure) => [failure.label, failure.code]), [['version.tag', 'tag-mismatch']]);

  const versionMismatch = checkVersionIdentity({ manifest, hostSource, expectedVersion: '0.2.0' });
  assert.equal(versionMismatch.ok, false);
  assert.deepEqual(versionMismatch.failures.map((failure) => [failure.label, failure.code]), [['version.package', 'version-mismatch']]);

  const invalidTag = checkVersionIdentity({ manifest, hostSource, tag: '0.1.0' });
  assert.equal(invalidTag.ok, false);
  assert.equal(invalidTag.failures[0].code, 'tag-invalid');

  const drift = checkVersionIdentity({ manifest, hostSource: "const VERSION = '0.0.9';\n" });
  assert.equal(drift.ok, false);
  assert.deepEqual(drift.failures.map((failure) => [failure.label, failure.code]), [['version.host', 'host-version-mismatch']]);

  const missing = checkVersionIdentity({ manifest, hostSource: 'export const name = "x";\n' });
  assert.equal(missing.failures[0].code, 'host-version-missing');
});

test('dist-tag policy defaults stable to latest and requires a non-latest tag for prereleases', () => {
  const stableDefault = resolveDistTag({ version: '0.1.0' });
  assert.equal(stableDefault.ok, true);
  assert.equal(stableDefault.distTag, 'latest');
  assert.equal(resolveDistTag({ version: '0.1.0', distTag: 'next' }).ok, false);
  assert.equal(resolveDistTag({ version: '0.1.0', distTag: 'next' }).failures[0].code, 'stable-requires-latest');

  const missing = resolveDistTag({ version: '0.2.0-rc.1' });
  assert.equal(missing.ok, false);
  assert.equal(missing.failures[0].code, 'dist-tag-required');
  const latest = resolveDistTag({ version: '0.2.0-rc.1', distTag: 'latest' });
  assert.equal(latest.ok, false);
  assert.equal(latest.failures[0].code, 'prerelease-forbids-latest');
  const next = resolveDistTag({ version: '0.2.0-rc.1', distTag: 'next' });
  assert.equal(next.ok, true);
  assert.equal(next.distTag, 'next');
  assert.equal(resolveDistTag({ version: '0.2.0-rc.1', distTag: 'bad tag' }).ok, false);
  assert.equal(isValidDistTag('next'), true);
  assert.equal(isValidDistTag('v1.0.0'), false);
});

// ---------------------------------------------------------------------------
// Preflight
// ---------------------------------------------------------------------------

test('preflight stable pass uses injected checks, labels, and default latest dist-tag', async (t) => {
  const root = makeReleaseRepo(t);
  const { dependencies, calls } = preflightDependencies(root);
  const result = await runPreflight(dependencies);
  assert.equal(result.exitCode, 0);
  assert.equal(result.ok, true);
  assert.equal(result.package, 'fixture-pkg');
  assert.equal(result.release.version, '0.1.0');
  assert.equal(result.release.distTag, 'latest');
  assert.equal(result.release.channel, 'stable');
  assert.equal(result.release.prerelease, false);
  assert.equal(result.git.commit, 'a'.repeat(40));
  assert.equal(result.git.clean, true);
  assert.deepEqual(result.checks.map((check) => check.label), PREFLIGHT_LABELS);
  assert.ok(result.checks.every((check) => check.status === 'pass'));
  assert.equal(calls.docs, 1);
  assert.equal(calls.tests, 1);
  assert.equal(calls.pack, 1);
  assert.equal(calls.verify, 1);
  assert.equal(result.tarball.path, path.join(root, '.tmp', 'pack-verify', 'fresh.tgz'));
  assert.equal(result.tarball.files, 2);
  assert.deepEqual(result.failures, []);
  assert.deepEqual(calls.git, [
    ['rev-parse', '--verify', 'HEAD'],
    ['status', '--porcelain=v1', '--untracked-files=all'],
    ['fetch', '--no-tags', 'origin', 'main'],
    ['merge-base', '--is-ancestor', 'HEAD', 'FETCH_HEAD'],
    ['rev-parse', '--verify', '--quiet', 'refs/tags/v0.1.0'],
    ['ls-remote', '--tags', 'origin', 'refs/tags/v0.1.0'],
  ]);
  assert.equal(calls.registry.some((request) => request.kind === 'versions'), true);
  assert.equal(calls.registry.some((request) => request.spec === 'fixture-pkg@0.1.0'), true);
});

test('preflight rejects tag and version mismatches before packing', async (t) => {
  const root = makeReleaseRepo(t);

  const tagCase = preflightDependencies(root);
  const tagResult = await runPreflight({ ...tagCase.dependencies, tag: 'v0.2.0' });
  assert.equal(tagResult.exitCode, 1);
  assert.equal(tagResult.ok, false);
  const tagCheck = tagResult.checks.find((check) => check.label === 'version.tag');
  assert.equal(tagCheck.status, 'fail');
  assert.equal(tagCheck.code, 'tag-mismatch');
  assert.equal(tagCase.calls.pack, 0);
  assert.equal(tagResult.checks.find((check) => check.label === 'pack.fresh').status, 'skip');
  assert.equal(tagResult.failures.length, 1);

  const versionCase = preflightDependencies(root);
  const versionResult = await runPreflight({ ...versionCase.dependencies, version: '0.2.0' });
  assert.equal(versionResult.exitCode, 1);
  assert.equal(versionResult.checks.find((check) => check.label === 'version.package').code, 'version-mismatch');
  assert.equal(versionCase.calls.pack, 0);

  const invalidTagCase = preflightDependencies(root);
  const invalidTagResult = await runPreflight({ ...invalidTagCase.dependencies, tag: '0.1.0' });
  assert.equal(invalidTagResult.exitCode, 1);
  assert.equal(invalidTagResult.checks.find((check) => check.label === 'version.tag').code, 'tag-invalid');
  assert.equal(invalidTagCase.calls.pack, 0);
});

test('preflight refuses a dirty worktree via injected status and never packs', async (t) => {
  const root = makeReleaseRepo(t);
  const { dependencies, calls } = preflightDependencies(root, {
    async runGit(args) {
      if (args[0] === 'rev-parse') return { status: 0, stdout: `${'b'.repeat(40)}\n`, stderr: '' };
      return { status: 0, stdout: '?? stray-untracked.txt\n M lib/hello.txt\n', stderr: '' };
    },
  });
  const result = await runPreflight(dependencies);
  assert.equal(result.exitCode, 1);
  assert.equal(result.ok, false);
  const cleanCheck = result.checks.find((check) => check.label === 'git.clean');
  assert.equal(cleanCheck.status, 'fail');
  assert.equal(cleanCheck.code, 'worktree-dirty');
  assert.match(cleanCheck.message, /dirty/i);
  assert.equal(result.git.clean, false);
  assert.equal(calls.pack, 0);
  assert.equal(calls.verify, 0);
  assert.equal(result.checks.find((check) => check.label === 'pack.fresh').status, 'skip');

  const skipCase = preflightDependencies(root, {
    skipTests: true,
    async runGit(args) {
      if (args[0] === 'rev-parse') return { status: 0, stdout: `${'b'.repeat(40)}\n`, stderr: '' };
      return { status: 0, stdout: ' M lib/hello.txt\n', stderr: '' };
    },
  });
  const skipResult = await runPreflight(skipCase.dependencies);
  assert.equal(skipResult.exitCode, 1);
  assert.equal(skipCase.calls.pack, 0);
});

test('preflight prerelease requires explicit non-latest dist-tag and stable only allows latest', async (t) => {
  const prereleaseRoot = makeReleaseRepo(t, { version: '0.2.0-rc.1' });

  const missingCase = preflightDependencies(prereleaseRoot);
  const missing = await runPreflight(missingCase.dependencies);
  assert.equal(missing.exitCode, 1);
  assert.equal(missing.checks.find((check) => check.label === 'release.dist-tag').code, 'dist-tag-required');
  assert.equal(missingCase.calls.pack, 0);

  const latestCase = preflightDependencies(prereleaseRoot);
  const latest = await runPreflight({ ...latestCase.dependencies, distTag: 'latest' });
  assert.equal(latest.exitCode, 1);
  assert.equal(latest.checks.find((check) => check.label === 'release.dist-tag').code, 'prerelease-forbids-latest');
  assert.equal(latestCase.calls.pack, 0);

  const nextCase = preflightDependencies(prereleaseRoot);
  const next = await runPreflight({ ...nextCase.dependencies, distTag: 'next' });
  assert.equal(next.exitCode, 0);
  assert.equal(next.release.distTag, 'next');
  assert.equal(next.release.channel, 'prerelease');
  assert.equal(next.release.prerelease, true);
  assert.equal(nextCase.calls.pack, 1);

  const stableRoot = makeReleaseRepo(t);
  const stableCase = preflightDependencies(stableRoot);
  const stable = await runPreflight({ ...stableCase.dependencies, distTag: 'next' });
  assert.equal(stable.exitCode, 1);
  assert.equal(stable.checks.find((check) => check.label === 'release.dist-tag').code, 'stable-requires-latest');
  assert.equal(stableCase.calls.pack, 0);
});

test('preflight rejects host VERSION drift and does not pack', async (t) => {
  const root = makeReleaseRepo(t, { version: '0.1.0', hostVersion: '0.0.9' });
  const { dependencies, calls } = preflightDependencies(root);
  const result = await runPreflight(dependencies);
  assert.equal(result.exitCode, 1);
  const hostCheck = result.checks.find((check) => check.label === 'version.host');
  assert.equal(hostCheck.status, 'fail');
  assert.equal(hostCheck.code, 'host-version-mismatch');
  assert.match(hostCheck.message, /0\.0\.9/);
  assert.equal(calls.pack, 0);
});

test('preflight maps git/docs/test runner failures to environment exit 2', async (t) => {
  const root = makeReleaseRepo(t);

  const gitCase = preflightDependencies(root, {
    async runGit() {
      throw new Error('git not installed');
    },
  });
  const gitResult = await runPreflight(gitCase.dependencies);
  assert.equal(gitResult.exitCode, 2);
  assert.equal(gitResult.checks.find((check) => check.label === 'git.head').status, 'error');
  assert.equal(gitCase.calls.pack, 0);

  const statusCase = preflightDependencies(root, {
    async runGit(args) {
      if (args[0] === 'rev-parse') return { status: 0, stdout: `${'c'.repeat(40)}\n`, stderr: '' };
      return { status: 128, stdout: '', stderr: 'fatal: not a git repository' };
    },
  });
  const statusResult = await runPreflight(statusCase.dependencies);
  assert.equal(statusResult.exitCode, 2);
  assert.equal(statusResult.checks.find((check) => check.label === 'git.clean').status, 'error');
  assert.equal(statusCase.calls.pack, 0);

  const docsCase = preflightDependencies(root, {
    async checkDocs() {
      throw new Error('unable to read docs');
    },
  });
  const docsResult = await runPreflight(docsCase.dependencies);
  assert.equal(docsResult.exitCode, 2);
  assert.equal(docsResult.checks.find((check) => check.label === 'docs.gate').status, 'error');
  assert.equal(docsCase.calls.pack, 0);

  const testsCase = preflightDependencies(root, {
    async runTests() {
      return { ok: false, status: 'error', message: 'node --test could not start' };
    },
  });
  const testsResult = await runPreflight(testsCase.dependencies);
  assert.equal(testsResult.exitCode, 2);
  assert.equal(testsResult.checks.find((check) => check.label === 'tests.unit').status, 'error');
  assert.equal(testsCase.calls.pack, 0);
});

test('preflight maps pnpm/test/verify failures and contract failures without claiming pass', async (t) => {
  const root = makeReleaseRepo(t);

  const packEnvCase = preflightDependencies(root, {
    async pack() {
      throw new PackError('pnpm was not found on PATH', { code: 'pnpm-not-found' });
    },
  });
  const packEnv = await runPreflight(packEnvCase.dependencies);
  assert.equal(packEnv.exitCode, 2);
  assert.equal(packEnv.checks.find((check) => check.label === 'pack.fresh').status, 'error');

  const testsFailCase = preflightDependencies(root, {
    async runTests() {
      return { ok: false, status: 'fail', message: 'test failed' };
    },
  });
  const testsFail = await runPreflight(testsFailCase.dependencies);
  assert.equal(testsFail.exitCode, 1);
  assert.equal(testsFail.checks.find((check) => check.label === 'tests.unit').status, 'fail');
  assert.equal(testsFailCase.calls.pack, 0);

  const verifyThrowCase = preflightDependencies(root, {
    async verifyTarball() {
      throw new Error('tar reader failed');
    },
  });
  const verifyThrow = await runPreflight(verifyThrowCase.dependencies);
  assert.equal(verifyThrow.exitCode, 2);
  assert.equal(verifyThrow.checks.find((check) => check.label === 'pack.verify').status, 'error');

  const verifyFailCase = preflightDependencies(root, {
    async verifyTarball() {
      return { ok: false, files: [], directories: [], violations: [{ code: 'unexpected-file', path: 'tools/x', message: 'not allowed' }], totalBytes: 0, declarations: [] };
    },
  });
  const verifyFail = await runPreflight(verifyFailCase.dependencies);
  assert.equal(verifyFail.exitCode, 1);
  assert.equal(verifyFail.checks.find((check) => check.label === 'pack.verify').status, 'fail');
  assert.equal(verifyFail.checks.find((check) => check.label === 'pack.verify').code, 'pack-verify-failed');

  const docsFailCase = preflightDependencies(root, {
    async checkDocs() {
      return { errors: ['broken link'], pageCount: 1, linkCount: 0 };
    },
  });
  const docsFail = await runPreflight(docsFailCase.dependencies);
  assert.equal(docsFail.exitCode, 1);
  assert.equal(docsFail.checks.find((check) => check.label === 'docs.gate').status, 'fail');
  assert.equal(docsFailCase.calls.tests, 0);
  assert.equal(docsFailCase.calls.pack, 0);
});

test('preflight --skip-tests skips docs and tests but still packs and verifies', async (t) => {
  const root = makeReleaseRepo(t);
  const { dependencies, calls } = preflightDependencies(root, { skipTests: true });
  const result = await runPreflight(dependencies);
  assert.equal(result.exitCode, 0);
  assert.equal(result.ok, true);
  assert.equal(result.checks.find((check) => check.label === 'docs.gate').status, 'skip');
  assert.equal(result.checks.find((check) => check.label === 'tests.unit').status, 'skip');
  assert.equal(calls.docs, 0);
  assert.equal(calls.tests, 0);
  assert.equal(calls.pack, 1);
  assert.equal(calls.verify, 1);
  assert.equal(result.checks.find((check) => check.label === 'pack.verify').status, 'pass');
});

test('preflight CLI emits structured JSON, stable exit codes, and redacted diagnostics', async (t) => {
  const root = makeReleaseRepo(t);

  const passCase = preflightDependencies(root);
  const pass = await invokeMain(preflightMain, ['--json', '--root', root, '--tag', 'v0.1.0'], passCase.dependencies);
  assert.equal(pass.exitCode, 0);
  assert.equal(pass.stderr, '');
  const passJson = JSON.parse(pass.stdout);
  assert.equal(passJson.ok, true);
  assert.equal(passJson.exitCode, 0);
  assert.deepEqual(passJson.checks.map((check) => check.label), PREFLIGHT_LABELS);

  const failCase = preflightDependencies(root);
  const fail = await invokeMain(preflightMain, ['--json', '--root', root, '--tag', 'v0.2.0'], failCase.dependencies);
  assert.equal(fail.exitCode, 1);
  assert.equal(fail.stderr, '');
  const failJson = JSON.parse(fail.stdout);
  assert.equal(failJson.ok, false);
  assert.equal(failJson.exitCode, 1);
  assert.equal(failJson.checks.find((check) => check.label === 'version.tag').status, 'fail');

  const usage = await invokeMain(preflightMain, ['--unknown']);
  assert.equal(usage.exitCode, 2);
  assert.match(usage.stderr, /Usage: node tools\/release\/preflight\.mjs/);

  const secret = 'preflight-secret-token-123456';
  const redactCase = preflightDependencies(root, {
    async checkDocs() {
      throw new Error(`failed fetching https://user:${secret}@example.test/hook?token=${secret} Authorization: Bearer ${secret}`);
    },
  });
  const redacted = await invokeMain(preflightMain, ['--json', '--root', root], redactCase.dependencies);
  assert.equal(redacted.exitCode, 2);
  assert.equal(redacted.stdout.includes(secret), false);
  assert.equal(redacted.stdout.includes('http://'), false);
  assert.equal(redacted.stderr.includes(secret), false);
  assert.match(redacted.stdout, /\[redacted-url\]/);
});

// ---------------------------------------------------------------------------
// SemVer ordering, documented version references, and candidate gate checks
// ---------------------------------------------------------------------------

function scriptedGit(overrides = {}) {
  const calls = [];
  const run = async (args) => {
    calls.push(args);
    if (args[0] === 'rev-parse' && args[1] === '--verify' && args[2] === 'HEAD') {
      return overrides.head ?? { status: 0, stdout: `${'a'.repeat(40)}\n`, stderr: '' };
    }
    if (args[0] === 'status') return overrides.status ?? { status: 0, stdout: '', stderr: '' };
    if (args[0] === 'fetch') return overrides.fetch ?? { status: 0, stdout: '', stderr: '' };
    if (args[0] === 'merge-base') return overrides.mergeBase ?? { status: 0, stdout: '', stderr: '' };
    if (args[0] === 'rev-parse' && args[2] === '--quiet') return overrides.localTag ?? { status: 1, stdout: '', stderr: '' };
    if (args[0] === 'ls-remote') return overrides.remoteTag ?? { status: 0, stdout: '', stderr: '' };
    return { status: 128, stdout: '', stderr: `unexpected git arguments: ${args.join(' ')}` };
  };
  return { run, calls };
}

function npmAbsentVersions(versions) {
  return async (request) => {
    if (request.kind === 'versions') return { status: 0, stdout: JSON.stringify(versions), stderr: '' };
    return { status: 1, stdout: '', stderr: 'npm error code E404\nnpm error 404 Not Found' };
  };
}

test('compareSemver orders prereleases, ignores build metadata, and rejects invalid input', () => {
  const ordered = [
    '1.0.0-alpha',
    '1.0.0-alpha.1',
    '1.0.0-alpha.beta',
    '1.0.0-beta',
    '1.0.0-beta.2',
    '1.0.0-beta.11',
    '1.0.0-rc.1',
    '1.0.0',
    '1.0.1',
    '1.1.0',
    '2.0.0',
  ];
  for (let index = 0; index < ordered.length - 1; index += 1) {
    assert.equal(compareSemver(ordered[index], ordered[index + 1]), -1, `${ordered[index]} < ${ordered[index + 1]}`);
    assert.equal(compareSemver(ordered[index + 1], ordered[index]), 1, `${ordered[index + 1]} > ${ordered[index]}`);
  }
  assert.equal(compareSemver('1.0.0', '1.0.0'), 0);
  assert.equal(compareSemver('1.0.0+build.1', '1.0.0+build.2'), 0);
  assert.equal(compareSemver('1.0.0-alpha+one', '1.0.0-alpha+two'), 0);
  assert.equal(compareSemver('0.1.1', '0.1.0'), 1);
  assert.equal(compareSemver('0.0.1', '0.1.0'), -1);
  assert.equal(compareSemver('0.2.0-rc.2', '0.2.0-rc.1'), 1);
  assert.equal(compareSemver('0.2.0', '0.2.0-rc.1'), 1);
  assert.equal(compareSemver('0.2.0-rc.1', '0.2.0'), -1);
  assert.equal(compareSemver(parseSemver('0.1.1'), '0.1.0'), 1);
  for (const invalid of ['1.0', 'v1.0.0', '01.0.0', '', null, undefined]) {
    assert.equal(compareSemver(invalid, '1.0.0'), null, `expected ${JSON.stringify(invalid)} to be invalid`);
    assert.equal(compareSemver('1.0.0', invalid), null, `expected ${JSON.stringify(invalid)} to be invalid`);
  }
});

test('version reference extraction only follows the package name and reports drift', () => {
  const packageName = 'fixture-pkg';
  const source = [
    'Install fixture-pkg@0.1.1.',
    'Tarball fixture-pkg-0.1.1.tgz and fixture-pkg@0.1.0.',
    'DSH 0.4.0-rc.2 and other-pkg@9.9.9 stay unrelated.',
  ].join('\n');
  const references = extractVersionReferences(source, packageName);
  assert.deepEqual(
    references.map((reference) => [reference.kind, reference.version, reference.text]),
    [
      ['package', '0.1.1', 'fixture-pkg@0.1.1'],
      ['tarball', '0.1.1', 'fixture-pkg-0.1.1.tgz'],
      ['package', '0.1.0', 'fixture-pkg@0.1.0'],
    ],
  );
  assert.equal(references.filter((reference) => reference.version === '0.1.1').length, 2);
  assert.equal(references.some((reference) => reference.version === '0.4.0-rc.2' || reference.version === '9.9.9'), false);

  const consistent = checkVersionReferences({
    packageName,
    version: '0.1.1',
    files: [
      { path: 'README.md', source: 'fixture-pkg@0.1.1 fixture-pkg-0.1.1.tgz' },
      { path: 'docs/installation.md', source: 'no exact version here; DSH 0.4.0-rc.2' },
    ],
  });
  assert.equal(consistent.ok, true);
  assert.equal(consistent.references.length, 2);

  const drifted = checkVersionReferences({
    packageName,
    version: '0.1.1',
    files: [{ path: 'README.md', source: 'fixture-pkg@0.1.0' }],
  });
  assert.equal(drifted.ok, false);
  assert.equal(drifted.failures[0].code, 'version-reference-mismatch');
  assert.match(drifted.failures[0].message, /0\.1\.0/);

  const unreadable = checkVersionReferences({
    packageName,
    version: '0.1.1',
    files: [{ path: 'README.md', error: 'EACCES' }],
  });
  assert.equal(unreadable.failures[0].code, 'file-unreadable');
});

test('preflight accepts 0.1.1 above published 0.1.0/0.0.1 and rejects downgrades and duplicates', async (t) => {
  const passRoot = makeReleaseRepo(t, { version: '0.1.1' });
  const pass = await runPreflight(preflightDependencies(passRoot, {
    npmRunner: npmAbsentVersions(['0.0.1', '0.1.0']),
  }).dependencies);
  assert.equal(pass.exitCode, 0);
  assert.equal(pass.checks.find((check) => check.label === 'registry.monotonic').status, 'pass');

  for (const [version, published, blocking] of [
    ['0.1.0', ['0.0.1', '0.1.1'], ['0.1.1']],
    ['0.0.1', ['0.1.0'], ['0.1.0']],
    ['0.1.1', ['0.1.1+build.5'], ['0.1.1+build.5']],
  ]) {
    const root = makeReleaseRepo(t, { version });
    const caseDeps = preflightDependencies(root, { npmRunner: npmAbsentVersions(published) });
    const result = await runPreflight(caseDeps.dependencies);
    assert.equal(result.exitCode, 1, `candidate ${version}`);
    const monotonic = result.checks.find((check) => check.label === 'registry.monotonic');
    assert.equal(monotonic.status, 'fail', `candidate ${version}`);
    assert.equal(monotonic.code, 'version-not-monotonic');
    assert.deepEqual(monotonic.blocking, blocking);
    assert.equal(caseDeps.calls.pack, 0);
    assert.equal(caseDeps.calls.verify, 0);
  }
});

test('preflight rejects an exact version that already exists without packing', async (t) => {
  const root = makeReleaseRepo(t, { version: '0.1.1' });
  const caseDeps = preflightDependencies(root, {
    npmRunner: async (request) => {
      if (request.kind === 'versions') return { status: 0, stdout: '["0.1.0"]', stderr: '' };
      return {
        status: 0,
        stdout: presentOutput('0.1.1', 'http://127.0.0.1:1/pkg.tgz', 'sha512-declared'),
        stderr: '',
      };
    },
  });
  const result = await runPreflight(caseDeps.dependencies);
  assert.equal(result.exitCode, 1);
  assert.equal(result.checks.find((check) => check.label === 'registry.exact').code, 'version-exists');
  assert.equal(result.checks.find((check) => check.label === 'registry.monotonic').status, 'skip');
  assert.equal(caseDeps.calls.pack, 0);
});

test('preflight rejects version reference drift in documented files', async (t) => {
  const root = makeReleaseRepo(t, { version: '0.1.1' });
  writeText(root, 'README.md', 'Install fixture-pkg@0.1.0\n');
  const readmeCase = preflightDependencies(root);
  const readmeResult = await runPreflight(readmeCase.dependencies);
  assert.equal(readmeResult.exitCode, 1);
  const readmeCheck = readmeResult.checks.find((check) => check.label === 'version.references');
  assert.equal(readmeCheck.status, 'fail');
  assert.equal(readmeCheck.code, 'version-reference-mismatch');
  assert.equal(readmeCase.calls.pack, 0);

  const scriptRoot = makeReleaseRepo(t, { version: '0.1.1' });
  writeText(scriptRoot, 'tools/install/install-desktop.ps1', "fixture-pkg-0.1.0.tgz\n");
  const scriptCase = preflightDependencies(scriptRoot);
  const scriptResult = await runPreflight(scriptCase.dependencies);
  assert.equal(scriptResult.exitCode, 1);
  assert.equal(scriptResult.checks.find((check) => check.label === 'version.references').code, 'version-reference-mismatch');
  assert.equal(scriptCase.calls.pack, 0);
});

test('preflight rejects existing local or remote tags and never packs', async (t) => {
  const root = makeReleaseRepo(t, { version: '0.1.1' });

  const localGit = scriptedGit({ localTag: { status: 0, stdout: `${'b'.repeat(40)}\n`, stderr: '' } });
  const localCase = preflightDependencies(root, { runGit: localGit.run });
  const localResult = await runPreflight(localCase.dependencies);
  assert.equal(localResult.exitCode, 1);
  assert.equal(localResult.checks.find((check) => check.label === 'tag.local').code, 'tag-exists');
  assert.equal(localCase.calls.pack, 0);

  const remoteGit = scriptedGit({
    remoteTag: { status: 0, stdout: `${'c'.repeat(40)}\trefs/tags/v0.1.1\n`, stderr: '' },
  });
  const remoteCase = preflightDependencies(root, { runGit: remoteGit.run });
  const remoteResult = await runPreflight(remoteCase.dependencies);
  assert.equal(remoteResult.exitCode, 1);
  assert.equal(remoteResult.checks.find((check) => check.label === 'tag.remote').code, 'tag-exists-remote');
  assert.equal(remoteCase.calls.pack, 0);

  const quietGit = scriptedGit({ remoteTag: { status: 0, stdout: '', stderr: '' } });
  const quietCase = preflightDependencies(root, { runGit: quietGit.run });
  const quietResult = await runPreflight(quietCase.dependencies);
  assert.equal(quietResult.exitCode, 0);
  assert.equal(quietResult.checks.find((check) => check.label === 'tag.remote').status, 'pass');
});

test('preflight treats unknown registry queries as environment failures, never absence or success', async (t) => {
  const root = makeReleaseRepo(t, { version: '0.1.1' });
  const networkFailure = { status: 1, stdout: '', stderr: 'npm error code ENOTFOUND\nnpm error network request failed' };

  const exactUnknownCase = preflightDependencies(root, {
    npmRunner: async (request) => {
      if (request.kind === 'versions') return { status: 0, stdout: '["0.1.0"]', stderr: '' };
      return networkFailure;
    },
  });
  const exactUnknown = await runPreflight(exactUnknownCase.dependencies);
  assert.equal(exactUnknown.exitCode, 2);
  assert.equal(exactUnknown.ok, false);
  assert.equal(exactUnknown.checks.find((check) => check.label === 'registry.exact').status, 'error');
  assert.equal(exactUnknownCase.calls.pack, 0);

  const versionsUnknownCase = preflightDependencies(root, {
    npmRunner: async (request) => {
      if (request.kind === 'versions') return networkFailure;
      return { status: 1, stdout: '', stderr: 'npm error code E404\nnpm error 404 Not Found' };
    },
  });
  const versionsUnknown = await runPreflight(versionsUnknownCase.dependencies);
  assert.equal(versionsUnknown.exitCode, 2);
  assert.equal(versionsUnknown.checks.find((check) => check.label === 'registry.monotonic').status, 'error');
  assert.equal(versionsUnknownCase.calls.pack, 0);

  const malformedVersionsCase = preflightDependencies(root, {
    npmRunner: async (request) => {
      if (request.kind === 'versions') return { status: 0, stdout: '["0.1.0","not-a-version"]', stderr: '' };
      return { status: 1, stdout: '', stderr: 'npm error code E404\nnpm error 404 Not Found' };
    },
  });
  const malformedVersions = await runPreflight(malformedVersionsCase.dependencies);
  assert.equal(malformedVersions.exitCode, 2);
  assert.equal(malformedVersions.checks.find((check) => check.label === 'registry.monotonic').code, 'registry-version-invalid');
  assert.equal(malformedVersionsCase.calls.pack, 0);

  const parsed = parseNpmVersionsOutput('["0.1.0", "0.1.1"]');
  assert.deepEqual(parsed, { ok: true, versions: ['0.1.0', '0.1.1'] });
  assert.deepEqual(parseNpmVersionsOutput('"0.1.0"'), { ok: true, versions: ['0.1.0'] });
  assert.equal(parseNpmVersionsOutput('{"versions":["0.1.0"]}').ok, false);
  assert.equal(parseNpmVersionsOutput('not json').ok, false);
  assert.equal(parseNpmVersionsOutput('[1]').ok, false);

  const absent = await lookupRegistryVersions({
    packageName: 'fixture-pkg',
    npmRunner: async () => ({ status: 1, stdout: '', stderr: 'npm error code E404\nnpm error 404 Not Found' }),
  });
  assert.equal(absent.presence, 'absent');
  assert.deepEqual(absent.versions, []);
  const unknown = await lookupRegistryVersions({
    packageName: 'fixture-pkg',
    npmRunner: async () => networkFailure,
  });
  assert.equal(unknown.presence, 'unknown');
  assert.equal(unknown.versions, undefined);
  const listed = await lookupRegistryVersions({
    packageName: 'fixture-pkg',
    npmRunner: async () => ({ status: 0, stdout: '["0.0.1","0.1.0"]', stderr: '' }),
  });
  assert.equal(listed.presence, 'present');
  assert.deepEqual(listed.versions, ['0.0.1', '0.1.0']);
});

test('preflight rejects HEAD outside origin/main history and remote query failures', async (t) => {
  const root = makeReleaseRepo(t, { version: '0.1.1' });

  const notPushedGit = scriptedGit({ mergeBase: { status: 1, stdout: '', stderr: '' } });
  const notPushedCase = preflightDependencies(root, { runGit: notPushedGit.run });
  const notPushed = await runPreflight(notPushedCase.dependencies);
  assert.equal(notPushed.exitCode, 1);
  const originCheck = notPushed.checks.find((check) => check.label === 'git.origin-main');
  assert.equal(originCheck.status, 'fail');
  assert.equal(originCheck.code, 'not-on-origin-main');
  assert.equal(notPushedCase.calls.pack, 0);

  const fetchFailedGit = scriptedGit({ fetch: { status: 128, stdout: '', stderr: 'fatal: cannot fetch' } });
  const fetchFailedCase = preflightDependencies(root, { runGit: fetchFailedGit.run });
  const fetchFailed = await runPreflight(fetchFailedCase.dependencies);
  assert.equal(fetchFailed.exitCode, 2);
  assert.equal(fetchFailed.checks.find((check) => check.label === 'git.origin-main').status, 'error');
  assert.equal(fetchFailedCase.calls.pack, 0);

  const fetchThrownCase = preflightDependencies(root, {
    async runGit(args) {
      if (args[0] === 'fetch') throw new Error('git remote unavailable');
      return scriptedGit().run(args);
    },
  });
  const fetchThrown = await runPreflight(fetchThrownCase.dependencies);
  assert.equal(fetchThrown.exitCode, 2);
  assert.equal(fetchThrownCase.calls.pack, 0);
});

test('preflight validates market icon and screenshot manifest through injected seams', async (t) => {
  const root = tempDir(t, 'bt-market-');
  writeBinary(root, 'icon-180.png', minimalPng(180, 180));
  writeBinary(root, 'docs/screenshots/shot.png', minimalPng(4, 3));
  writeText(root, 'screenshots.json', JSON.stringify(['docs/screenshots/shot.png']));
  const valid = checkMarketAssets({ root });
  assert.equal(valid.ok, true);
  assert.equal(valid.icon.width, 1);
  assert.equal(valid.screenshots.entries[0].width, 1);

  assert.equal(inspectRasterImage(minimalPng()).format, 'png');
  assert.equal(inspectRasterImage(Buffer.from('not an image')).ok, false);
  const gif = Buffer.alloc(10);
  gif.write('GIF89a', 0, 'latin1');
  gif.writeUInt16LE(5, 6);
  gif.writeUInt16LE(7, 8);
  const gifImage = inspectRasterImage(gif);
  assert.equal(gifImage.ok, true);
  assert.equal(gifImage.format, 'gif');
  const webp = Buffer.alloc(30);
  webp.write('RIFF', 0, 'latin1');
  webp.write('WEBP', 8, 'latin1');
  webp.write('VP8X', 12, 'latin1');
  webp.writeUIntLE(9, 24, 3);
  webp.writeUIntLE(11, 27, 3);
  assert.equal(inspectRasterImage(webp).height, 12);

  fs.rmSync(path.join(root, 'icon-180.png'));
  assert.equal(checkMarketAssets({ root }).icon.code, 'icon-missing');
  writeBinary(root, 'icon-180.png', Buffer.from('not a png'));
  assert.equal(checkMarketAssets({ root }).icon.code, 'icon-invalid');
  // Header-only PNG without chunks or compressed image data is not decodable.
  writeBinary(root, 'icon-180.png', Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16)]));
  assert.equal(checkMarketAssets({ root }).icon.code, 'icon-invalid');
  writeBinary(root, 'icon-180.png', minimalPng(180, 180));

  const screenshotCases = [
    [[], 'screenshots-empty'],
    [Array.from({ length: 9 }, (_, index) => `docs/screenshots/shot-${index}.png`), 'screenshots-too-many'],
    [['../outside.png'], 'screenshot-escape'],
    [['/etc/passwd.png'], 'screenshot-escape'],
    [['docs/screenshots/missing.png'], 'screenshot-missing'],
    [['docs/screenshots/shot.png', 5], 'screenshot-invalid-path'],
  ];
  for (const [entries, code] of screenshotCases) {
    writeText(root, 'screenshots.json', JSON.stringify(entries));
    const result = checkMarketAssets({ root });
    assert.equal(result.screenshots.ok, false, `case ${JSON.stringify(entries)}`);
    assert.equal(result.screenshots.code, code, `case ${JSON.stringify(entries)}`);
  }
  writeBinary(root, 'docs/screenshots/shot.txt', minimalPng(2, 2));
  writeText(root, 'screenshots.json', JSON.stringify(['docs/screenshots/shot.txt']));
  assert.equal(checkMarketAssets({ root }).screenshots.code, 'screenshot-not-raster');
  writeBinary(root, 'docs/screenshots/broken.png', Buffer.from('broken'));
  writeText(root, 'screenshots.json', JSON.stringify(['docs/screenshots/broken.png']));
  assert.equal(checkMarketAssets({ root }).screenshots.code, 'screenshot-invalid');

  writeText(root, 'screenshots.json', 'not json');
  const unreadable = makeReleaseRepo(t, { version: '0.1.1' });
  fs.rmSync(path.join(unreadable, 'icon-180.png'));
  const assetCase = preflightDependencies(unreadable);
  const assetResult = await runPreflight(assetCase.dependencies);
  assert.equal(assetResult.exitCode, 1);
  assert.equal(assetResult.checks.find((check) => check.label === 'market.icon').code, 'icon-missing');
  assert.equal(assetCase.calls.pack, 0);

  writeText(unreadable, 'screenshots.json', '[]');
  const emptyShotsCase = preflightDependencies(unreadable);
  const emptyShots = await runPreflight(emptyShotsCase.dependencies);
  assert.equal(emptyShots.exitCode, 1);
  assert.equal(emptyShots.checks.find((check) => check.label === 'market.screenshots').code, 'screenshots-empty');
  assert.equal(emptyShotsCase.calls.pack, 0);
});

test('preflight rejects missing, non-topmost, Unreleased-above, and empty CHANGELOG sections', async (t) => {
  const cases = [
    ['# Changelog\n\n## 0.1.1\n\n- notes\n', null],
    ['# Changelog\n\n## Unreleased\n\n- pending\n\n## 0.1.1\n\n- notes\n', 'unreleased-above'],
    ['# Changelog\n\n## 0.2.0\n\n- newer\n\n## 0.1.1\n\n- notes\n', 'not-topmost'],
    ['# Changelog\n\n## 0.1.1\n\n   \n', 'section-empty'],
    ['# Changelog\n\n## 0.1.0\n\n- older\n', 'section-missing'],
  ];
  for (const [markdown, expectedCode] of cases) {
    const root = makeReleaseRepo(t, { version: '0.1.1' });
    writeText(root, 'CHANGELOG.md', markdown);
    const caseDeps = preflightDependencies(root);
    const result = await runPreflight(caseDeps.dependencies);
    const changelogCheck = result.checks.find((check) => check.label === 'changelog.top');
    if (expectedCode === null) {
      assert.equal(result.exitCode, 0);
      assert.equal(changelogCheck.status, 'pass');
    } else {
      assert.equal(result.exitCode, 1, `case ${expectedCode}`);
      assert.equal(changelogCheck.status, 'fail', `case ${expectedCode}`);
      assert.equal(changelogCheck.code, expectedCode, `case ${expectedCode}`);
      assert.equal(caseDeps.calls.pack, 0);
    }
  }
  const missingRoot = makeReleaseRepo(t, { version: '0.1.1' });
  fs.rmSync(path.join(missingRoot, 'CHANGELOG.md'));
  const missingCase = preflightDependencies(missingRoot);
  const missing = await runPreflight(missingCase.dependencies);
  assert.equal(missing.exitCode, 1);
  assert.equal(missing.checks.find((check) => check.label === 'changelog.top').code, 'changelog-unreadable');
  assert.equal(missingCase.calls.pack, 0);
});

// ---------------------------------------------------------------------------
// Registry states, tarball availability, exit codes, and redaction
// ---------------------------------------------------------------------------

test('registry treats only confirmed npm E404/404 as absent and checks the exact version', async (t) => {
  const root = makeReleaseRepo(t, { version: '0.2.0' });
  const requests = [];
  let downloads = 0;
  const deps = {
    root,
    async npmRunner(request) {
      requests.push(request);
      return {
        status: 1,
        stdout: '',
        stderr: "npm error code E404\nnpm error 404 Not Found - GET https://registry.npmjs.org/fixture-pkg - Not found\nnpm error 404 'fixture-pkg@0.2.0' is not in this registry.",
      };
    },
    async download() {
      downloads += 1;
      throw new Error('download must not run for an absent version');
    },
  };
  const result = await checkRegistry(deps);
  assert.equal(result.state, 'absent');
  assert.equal(result.presence, 'absent');
  assert.equal(result.ok, true);
  assert.equal(result.exitCode, 0);
  assert.equal(result.tarball.state, 'not-checked');
  assert.equal(downloads, 0);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].spec, 'fixture-pkg@0.2.0');
  assert.equal(isConfirmedRegistryAbsence('npm error code E404'), true);
  assert.equal(isConfirmedRegistryAbsence('HTTP 404 Not Found'), true);
  assert.equal(isConfirmedRegistryAbsence('npm error code ENOTFOUND'), false);
  assert.equal(isConfirmedRegistryAbsence('request failed on port 404'), false);
});

test('registry reports network/auth/timeout/malformed output as unknown, never absent', async (t) => {
  const root = makeReleaseRepo(t, { version: '0.2.0' });
  const cases = [
    { status: 1, stdout: '', stderr: 'npm error code ENOTFOUND\nnpm error network request to https://registry.example.test/fixture-pkg failed' },
    { status: 1, stdout: '', stderr: 'npm error code E401\nnpm error 401 Unauthorized' },
    { status: 1, stdout: '', stderr: 'npm error code ETIMEDOUT\nnpm error network timeout' },
    { status: 0, stdout: 'not json', stderr: '' },
    { status: 0, stdout: '', stderr: '' },
    { status: 0, stdout: JSON.stringify({ version: '0.1.0', 'dist.tarball': 'http://127.0.0.1:1/other.tgz' }), stderr: '' },
    { status: null, stdout: '', stderr: '', error: { code: 'ETIMEDOUT', message: 'spawn timed out' }, timedOut: true },
  ];
  for (const run of cases) {
    let downloads = 0;
    const result = await checkRegistry({
      root,
      async npmRunner() {
        return run;
      },
      async download() {
        downloads += 1;
        return { bytes: 1, sha256: 'a'.repeat(64) };
      },
    });
    assert.equal(result.state, 'unknown', `case ${JSON.stringify(run)}`);
    assert.equal(result.presence, 'unknown');
    assert.equal(result.ok, false);
    assert.equal(result.exitCode, 3);
    assert.equal(downloads, 0);
  }
  assert.equal(parseNpmViewOutput('{"version":"0.1.0"}', { packageName: 'fixture-pkg', version: '0.2.0' }).code, 'unexpected-version');
  assert.equal(classifyNpmViewRun({ status: 1, stdout: '', stderr: 'npm error code E404' }, { packageName: 'fixture-pkg', version: '0.2.0' }).presence, 'absent');
});

test('registry reports present with a readable dist.tarball served over local HTTP', async (t) => {
  const root = makeReleaseRepo(t, { version: '0.2.0' });
  const tarballBytes = gzipTar(packageEntries(root));
  const { url } = await startServer(t, (request, response) => {
    if (request.url.startsWith('/pkg.tgz')) {
      response.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': tarballBytes.length });
      response.end(tarballBytes);
      return;
    }
    response.writeHead(404);
    response.end();
  });
  const token = 'registry-secret-token';
  const tarballUrl = `${url}/pkg.tgz?token=${token}`;
  const result = await checkRegistry({
    root,
    async npmRunner(request) {
      assert.equal(request.spec, 'fixture-pkg@0.2.0');
      return { status: 0, stdout: presentOutput('0.2.0', tarballUrl, 'sha512-declared-integrity'), stderr: '' };
    },
    tarballTimeoutMs: 3000,
    maxTarballBytes: 1024 * 1024,
  });
  assert.equal(result.state, 'present');
  assert.equal(result.presence, 'present');
  assert.equal(result.ok, true);
  assert.equal(result.exitCode, 0);
  assert.equal(result.tarball.state, 'readable');
  assert.equal(result.tarball.bytes, tarballBytes.length);
  assert.equal(result.tarball.sha256, sha256Hex(tarballBytes));
  assert.equal(result.tarball.integrity, 'sha512-declared-integrity');
  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes(token), false);
  assert.equal(serialized.includes(url), false);
  assert.equal(serialized.includes('tarballUrl'), false);
});

test('registry reports present metadata with an unreadable tarball as unreadable, not present', async (t) => {
  const root = makeReleaseRepo(t, { version: '0.2.0' });
  const { url } = await startServer(t, (request, response) => {
    response.writeHead(404);
    response.end();
  });
  const missing = await checkRegistry({
    root,
    async npmRunner() {
      return { status: 0, stdout: presentOutput('0.2.0', `${url}/missing.tgz`), stderr: '' };
    },
  });
  assert.equal(missing.presence, 'present');
  assert.equal(missing.state, 'unreadable');
  assert.equal(missing.ok, false);
  assert.equal(missing.exitCode, 1);
  assert.equal(missing.tarball.state, 'unreadable');
  assert.equal(missing.tarball.code, 'http-status');

  const noUrl = await checkRegistry({
    root,
    async npmRunner() {
      return { status: 0, stdout: presentOutput('0.2.0'), stderr: '' };
    },
  });
  assert.equal(noUrl.state, 'unreadable');
  assert.equal(noUrl.tarball.code, 'missing-tarball-url');
  assert.equal(noUrl.exitCode, 1);
});

test('check-registry CLI supports injected npm, configurable executable/registry, JSON, and exit codes', async (t) => {
  const root = makeReleaseRepo(t, { version: '0.2.0' });
  const requests = [];
  const downloads = [];
  const common = {
    async npmRunner(request) {
      requests.push(request);
      const mode = request.spec === 'fixture-pkg@0.2.0' ? current.mode : 'absent';
      if (mode === 'absent') return { status: 1, stdout: '', stderr: 'npm error code E404\nnpm error 404 Not Found' };
      if (mode === 'unknown') return { status: 1, stdout: '', stderr: 'npm error code ENOTFOUND\nnpm error network failure' };
      if (mode === 'unreadable') {
        return { status: 0, stdout: presentOutput('0.2.0', 'http://127.0.0.1:1/pkg.tgz'), stderr: '' };
      }
      return { status: 0, stdout: presentOutput('0.2.0', 'http://127.0.0.1:1/pkg.tgz', 'sha512-test'), stderr: '' };
    },
  };
  let current = { mode: 'absent' };

  const absent = await invokeMain(registryMain, ['--json', '--root', root], common);
  assert.equal(absent.exitCode, 0);
  assert.equal(JSON.parse(absent.stdout).state, 'absent');
  assert.deepEqual(downloads, []);

  current = { mode: 'present' };
  const presentDeps = {
    ...common,
    async download(url, options) {
      downloads.push({ url, options });
      return { bytes: 12, sha256: 'a'.repeat(64) };
    },
  };
  const present = await invokeMain(
    registryMain,
    ['--json', '--root', root, '--npm', 'fake-npm', '--registry', 'http://127.0.0.1:9/registry', '--timeout-ms', '1234', '--max-bytes', '55'],
    presentDeps,
  );
  assert.equal(present.exitCode, 0);
  const presentJson = JSON.parse(present.stdout);
  assert.equal(presentJson.state, 'present');
  assert.equal(requests.at(-1).executable, 'fake-npm');
  assert.equal(requests.at(-1).registry, 'http://127.0.0.1:9/registry');
  assert.equal(requests.at(-1).timeoutMs, 1234);
  assert.equal(downloads.at(-1).options.maxBytes, 55);
  assert.equal(downloads.at(-1).options.timeoutMs, 1234);

  current = { mode: 'unreadable' };
  const unreadableDeps = {
    ...common,
    async download() {
      throw new DownloadError('http-status', 'tarball request returned HTTP 404');
    },
  };
  const unreadable = await invokeMain(registryMain, ['--json', '--root', root], unreadableDeps);
  assert.equal(unreadable.exitCode, 1);
  assert.equal(JSON.parse(unreadable.stdout).state, 'unreadable');

  current = { mode: 'unknown' };
  const unknown = await invokeMain(registryMain, ['--json', '--root', root], common);
  assert.equal(unknown.exitCode, 3);
  const unknownJson = JSON.parse(unknown.stdout);
  assert.equal(unknownJson.state, 'unknown');
  assert.equal(unknownJson.ok, false);

  current = { mode: 'absent' };
  const text = await invokeMain(registryMain, ['--root', root], common);
  assert.equal(text.exitCode, 0);
  assert.match(text.stdout, /check-registry: absent fixture-pkg@0\.2\.0/);

  const usage = await invokeMain(registryMain, ['--version', 'not-semver']);
  assert.equal(usage.exitCode, 2);
  assert.match(usage.stderr, /Usage: node tools\/release\/check-registry\.mjs/);

  const missingNpm = tempDir(t, 'bt-no-npm-');
  const missingResult = await checkRegistry({
    root,
    version: '0.2.0',
    npmExecutable: path.join(missingNpm, 'missing-npm'),
  });
  assert.equal(missingResult.state, 'unknown');
  assert.equal(missingResult.exitCode, 3);
  assert.equal(missingResult.ok, false);
  assert.equal(missingResult.code, 'npm-unavailable');
});

test('registry diagnostics never leak tokens, authorization headers, or full URLs', async (t) => {
  const root = makeReleaseRepo(t, { version: '0.2.0' });
  const secret = 'super-secret-token-value';
  const stderr = [
    'npm error code E401',
    `npm error Authorization: Bearer ${secret}`,
    `npm error request to https://user:${secret}@registry.example.test/fixture-pkg?token=${secret} failed`,
    `npm error _authToken=${secret}`,
    'npm error npm_abcdefghijklmnopqrstuvwxyz',
    'npm error password=hunter2',
  ].join('\n');
  const deps = {
    root,
    secrets: [secret],
    async npmRunner() {
      return { status: 1, stdout: '', stderr };
    },
  };
  const result = await checkRegistry(deps);
  assert.equal(result.state, 'unknown');
  assert.equal(result.exitCode, 3);
  const serialized = JSON.stringify(result);
  for (const forbidden of [secret, 'hunter2', 'abcdefghijklmnopqrstuvwxyz', 'registry.example.test', 'http://', 'https://']) {
    assert.equal(serialized.includes(forbidden), false, `result leaked ${forbidden}`);
  }
  assert.match(result.message, /\[redacted/);

  const cli = await invokeMain(registryMain, ['--json', '--root', root], deps);
  assert.equal(cli.exitCode, 3);
  assert.equal(cli.stdout.includes(secret), false);
  assert.equal(cli.stdout.includes('registry.example.test'), false);
  assert.equal(cli.stderr.includes(secret), false);

  const direct = redactSecrets(`Authorization: Bearer ${secret}\nhttps://u:${secret}@host/x?token=${secret}\n_authToken=${secret}`, [secret]);
  assert.equal(direct.includes(secret), false);
  assert.equal(direct.includes('http'), false);
  assert.match(direct, /\[redacted-url\]/);
});

// ---------------------------------------------------------------------------
// Content comparison and published tarball verification
// ---------------------------------------------------------------------------

test('content comparison ignores gzip bytes, tar metadata, and entry order', async (t) => {
  const root = makeReleaseRepo(t);
  const localGzip = gzipTar(packageEntries(root), { mtime: 100, level: 1 });
  const reordered = [...packageEntries(root)].reverse();
  const remoteGzip = gzipTar(reordered, { mtime: 200, level: 9 });
  assert.notEqual(sha256Hex(localGzip), sha256Hex(remoteGzip));

  const localVerify = verifyTarballBuffer(localGzip, { root });
  const remoteVerify = verifyTarballBuffer(remoteGzip, { root });
  assert.equal(localVerify.ok, true, JSON.stringify(localVerify.violations));
  assert.equal(remoteVerify.ok, true, JSON.stringify(remoteVerify.violations));

  const localManifest = buildContentManifest(localVerify);
  const remoteManifest = buildContentManifest(remoteVerify);
  assert.deepEqual(localManifest.files.map((file) => file.path), ['lib/hello.txt', 'package.json']);
  assert.equal(localManifest.digest, remoteManifest.digest);

  const comparison = compareTarballContents(localVerify, remoteVerify);
  assert.equal(comparison.ok, true);
  assert.deepEqual(comparison.differences, []);
  assert.equal(comparison.local.digest, comparison.remote.digest);
  assert.equal(comparison.local.fileCount, 2);
  assert.equal(comparison.remote.fileCount, 2);
  assert.equal(comparison.directoriesEqual, true);
});

test('content comparison accepts CRLF/LF-only changes in text files, never binary or content changes', () => {
  const inspect = (path, content) => inspectTarBuffer(buildTar([{ name: path, content }]));
  const local = inspect('README.md', 'first line\nsecond line\n');
  const windows = inspect('README.md', 'first line\r\nsecond line\r\n');
  const equivalent = compareTarballContents(local, windows);
  assert.equal(equivalent.ok, true);
  assert.deepEqual(equivalent.lineEndingNormalized, ['README.md']);
  assert.equal(equivalent.local.digest, equivalent.remote.digest);

  const edited = inspect('README.md', 'first line\nchanged line\n');
  const changed = compareTarballContents(local, edited);
  assert.equal(changed.ok, false);
  assert.deepEqual(changed.lineEndingNormalized, []);
  assert.notEqual(changed.local.digest, changed.remote.digest);

  const binaryLocal = inspect('asset.bin', Buffer.from([0, 13, 10, 1]));
  const binaryOther = inspect('asset.bin', Buffer.from([0, 10, 1]));
  const binary = compareTarballContents(binaryLocal, binaryOther);
  assert.equal(binary.ok, false);
  assert.ok(binary.differences.some((difference) => difference.path === 'asset.bin'));
});

test('canonical package.json entries ignore formatting and key order but detect field changes', () => {
  const first = canonicalPackageJsonEntry(Buffer.from('{"a":1,"b":[1,2],"c":{"d":true}}'));
  const second = canonicalPackageJsonEntry(Buffer.from('{\n  "c": { "d": true },\n  "b": [1, 2],\n  "a": 1\n}\n'));
  assert.deepEqual(first, second);
  const changed = canonicalPackageJsonEntry(Buffer.from('{"a":1,"b":[1,2],"c":{"d":false}}'));
  assert.notDeepEqual(first, changed);
  assert.equal(canonicalPackageJsonEntry(Buffer.from('not json')), null);
  assert.equal(canonicalPackageJsonEntry(null), null);
});

test('content comparison detects changed, missing, and extra files', async (t) => {
  const root = makeReleaseRepo(t);
  const localVerify = verifyTarballBuffer(gzipTar(packageEntries(root)), { root });
  assert.equal(localVerify.ok, true);

  const changedVerify = verifyTarballBuffer(gzipTar(packageEntries(root, { hello: 'hello changed\n' })), { root });
  assert.equal(changedVerify.ok, true);
  const changed = compareTarballContents(localVerify, changedVerify);
  assert.equal(changed.ok, false);
  assert.ok(changed.differences.some((difference) => difference.kind === 'content-mismatch' && difference.path === 'lib/hello.txt'));
  assert.notEqual(changed.local.digest, changed.remote.digest);

  const missingVerify = verifyTarballBuffer(gzipTar(packageEntries(root, { hello: 'hello changed\n' }), { mtime: 5 }), { root });
  const missing = compareTarballContents(
    localVerify,
    { ...missingVerify, files: missingVerify.files.filter((file) => file.path !== 'lib/hello.txt') },
  );
  assert.equal(missing.ok, false);
  assert.ok(missing.differences.some((difference) => difference.kind === 'missing-remote' && difference.path === 'lib/hello.txt'));

  const extraVerify = verifyTarballBuffer(gzipTar(packageEntries(root, { extra: [['package/lib/extra.txt', 'extra\n']] })), { root });
  assert.equal(extraVerify.ok, true);
  const extra = compareTarballContents(localVerify, extraVerify);
  assert.equal(extra.ok, false);
  assert.ok(extra.differences.some((difference) => difference.kind === 'extra-remote' && difference.path === 'lib/extra.txt'));
});

test('verifyTarballBuffer rejects archive entries outside the package whitelist', async (t) => {
  const root = makeReleaseRepo(t);
  const unsafe = gzipTar(packageEntries(root, { extra: [['package/tools/evil.txt', 'should not ship\n']] }));
  const result = verifyTarballBuffer(unsafe, { root });
  assert.equal(result.ok, false);
  assert.ok(result.violations.some((violation) => violation.path === 'tools/evil.txt'));
});

async function makePublishedFixture(t, { remoteEntries, integrity, bindNpm, remotePackageJson } = {}) {
  const root = makeReleaseRepo(t, { version: '1.2.3' });
  const localGzip = gzipTar(packageEntries(root), { mtime: 100, level: 1 });
  const localDirectory = tempDir(t, 'bt-local-pack-');
  const localTarball = path.join(localDirectory, 'local.tgz');
  fs.writeFileSync(localTarball, localGzip);

  let entries = remoteEntries ?? packageEntries(root);
  if (remotePackageJson !== undefined) {
    const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    const replacement = typeof remotePackageJson === 'function' ? remotePackageJson(manifest) : remotePackageJson;
    entries = entries.map((entry) => (entry.name === 'package/package.json'
      ? { ...entry, content: replacement }
      : entry));
  }
  const remoteGzip = gzipTar(entries, { mtime: 200, level: 9 });
  assert.notEqual(sha256Hex(localGzip), sha256Hex(remoteGzip));
  const state = { requests: 0, downloads: 0, paths: [] };
  const { url } = await startServer(t, (request, response) => {
    state.paths.push(request.url);
    if (request.url.startsWith('/pkg.tgz')) {
      state.downloads += 1;
      response.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': remoteGzip.length });
      response.end(remoteGzip);
      return;
    }
    response.writeHead(404);
    response.end();
  });
  const token = 'published-secret-token';
  const tarballUrl = `${url}/pkg.tgz?token=${token}`;
  const declaredIntegrity = integrity === undefined
    ? `sha512-${createHash('sha512').update(remoteGzip).digest('base64')}`
    : integrity;
  const npmRunner = async (request) => {
    state.requests += 1;
    assert.equal(request.spec, 'fixture-pkg@1.2.3');
    if (bindNpm !== undefined) return bindNpm({ request, tarballUrl, declaredIntegrity });
    return {
      status: 0,
      stdout: presentOutput('1.2.3', tarballUrl, declaredIntegrity === null ? undefined : declaredIntegrity),
      stderr: '',
    };
  };
  return {
    root,
    localTarball,
    remoteGzip,
    url,
    token,
    state,
    npmRunner,
    pack: async () => ({ tarball: localTarball, directory: localDirectory, stdout: '', stderr: '' }),
  };
}

test('verifyPublishedTarball matches content from local HTTP, verifies integrity, and is resumable', async (t) => {
  const fixture = await makePublishedFixture(t, {
    remotePackageJson: (manifest) => {
      const reversed = {};
      for (const key of Object.keys(manifest).reverse()) reversed[key] = manifest[key];
      return JSON.stringify(reversed, null, 4);
    },
  });
  const result = await verifyPublishedTarball({
    root: fixture.root,
    version: '1.2.3',
    tag: 'v1.2.3',
    pack: fixture.pack,
    npmRunner: fixture.npmRunner,
    tarballTimeoutMs: 3000,
    maxTarballBytes: 1024 * 1024,
  });
  assert.equal(result.state, 'match');
  assert.equal(result.ok, true);
  assert.equal(result.exitCode, 0);
  assert.equal(result.resumable, true);
  assert.equal(result.action, 'skip-publish');
  assert.equal(result.mustNotRepublish, false);
  assert.equal(result.comparison.ok, true);
  assert.deepEqual(result.comparison.differences, []);
  assert.equal(result.tarball.state, 'available');
  assert.equal(result.tarball.bytes, fixture.remoteGzip.length);
  assert.equal(result.tarball.sha256, sha256Hex(fixture.remoteGzip));
  assert.equal(result.tarball.integrityVerified, true);
  assert.equal(result.local.tarballSha256, sha256Hex(fs.readFileSync(fixture.localTarball)));
  assert.notEqual(result.local.tarballSha256, result.remote.tarballSha256);
  assert.equal(result.local.contentDigest, result.remote.contentDigest);
  assert.equal(result.tarball.contentDigest, result.remote.contentDigest);
  const labels = result.checks.map((check) => check.label);
  for (const label of ['version.package', 'version.tag', 'version.host', 'local.pack', 'local.verify', 'registry.version', 'tarball.download', 'tarball.integrity', 'tarball.verify', 'tarball.content']) {
    assert.ok(labels.includes(label), `missing check label ${label}`);
  }
  assert.ok(result.checks.every((check) => check.status === 'pass'));
  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes(fixture.token), false);
  assert.equal(serialized.includes(fixture.url), false);
  assert.equal(fixture.state.downloads, 1);
});

test('verifyPublishedTarball fails on differing content and never licenses republish', async (t) => {
  const root = makeReleaseRepo(t, { version: '1.2.3' });
  const fixture = await makePublishedFixture(t, {
    remoteEntries: packageEntries(root, { hello: 'different published content\n' }),
  });
  const result = await verifyPublishedTarball({
    root: fixture.root,
    version: '1.2.3',
    pack: fixture.pack,
    npmRunner: fixture.npmRunner,
    tarballTimeoutMs: 3000,
  });
  assert.equal(result.state, 'mismatch');
  assert.equal(result.ok, false);
  assert.equal(result.exitCode, 1);
  assert.equal(result.resumable, false);
  assert.equal(result.action, 'fail');
  assert.equal(result.mustNotRepublish, true);
  assert.equal(result.comparison.ok, false);
  assert.ok(result.comparison.differences.some((difference) => difference.kind === 'content-mismatch'));
  assert.notEqual(result.local.contentDigest, result.remote.contentDigest);
  assert.equal(result.checks.find((check) => check.label === 'tarball.content').status, 'fail');
  assert.equal(result.tarball.state, 'available');
  assert.equal(JSON.stringify(result).includes(fixture.token), false);

  const manifestFixture = await makePublishedFixture(t, {
    remotePackageJson: (manifest) => JSON.stringify({ ...manifest, description: `${manifest.description} (changed)` }, null, 2),
  });
  const manifestResult = await verifyPublishedTarball({
    root: manifestFixture.root,
    version: '1.2.3',
    pack: manifestFixture.pack,
    npmRunner: manifestFixture.npmRunner,
    tarballTimeoutMs: 3000,
  });
  assert.equal(manifestResult.state, 'mismatch');
  assert.equal(manifestResult.ok, false);
  assert.equal(manifestResult.exitCode, 1);
  assert.equal(manifestResult.resumable, false);
  assert.equal(manifestResult.mustNotRepublish, true);
  assert.ok(manifestResult.comparison.differences.some((difference) => difference.kind === 'content-mismatch' && difference.path === 'package.json'));
});

test('verifyPublishedTarball separates absent, unreadable, and unknown states', async (t) => {
  const root = makeReleaseRepo(t, { version: '1.2.3' });
  const base = await makePublishedFixture(t);

  const absent = await verifyPublishedTarball({
    root: base.root,
    version: '1.2.3',
    pack: base.pack,
    async npmRunner() {
      return { status: 1, stdout: '', stderr: 'npm error code E404\nnpm error 404 Not Found' };
    },
  });
  assert.equal(absent.state, 'absent');
  assert.equal(absent.presence, 'absent');
  assert.equal(absent.exitCode, 1);
  assert.equal(absent.resumable, false);
  assert.equal(absent.action, 'publish');
  assert.equal(absent.mustNotRepublish, false);

  const unknown = await verifyPublishedTarball({
    root: base.root,
    version: '1.2.3',
    pack: base.pack,
    async npmRunner() {
      return { status: 1, stdout: '', stderr: 'npm error code ENOTFOUND\nnpm error network failure' };
    },
  });
  assert.equal(unknown.state, 'unknown');
  assert.equal(unknown.exitCode, 3);
  assert.equal(unknown.ok, false);
  assert.equal(unknown.resumable, false);

  const unreadable = await verifyPublishedTarball({
    root: base.root,
    version: '1.2.3',
    pack: base.pack,
    async npmRunner() {
      return {
        status: 0,
        stdout: presentOutput('1.2.3', 'http://127.0.0.1:1/missing.tgz'),
        stderr: '',
      };
    },
    tarballTimeoutMs: 500,
  });
  assert.equal(unreadable.state, 'unreadable');
  assert.equal(unreadable.presence, 'present');
  assert.equal(unreadable.exitCode, 1);
  assert.equal(unreadable.resumable, false);
  assert.equal(unreadable.mustNotRepublish, true);
  assert.equal(unreadable.tarball.state, 'unreadable');
});

test('verifyPublishedTarball rejects integrity mismatch and invalid remote archives', async (t) => {
  const base = await makePublishedFixture(t, { integrity: 'sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==' });
  const integrityMismatch = await verifyPublishedTarball({
    root: base.root,
    version: '1.2.3',
    pack: base.pack,
    npmRunner: base.npmRunner,
    tarballTimeoutMs: 3000,
  });
  assert.equal(integrityMismatch.state, 'integrity-mismatch');
  assert.equal(integrityMismatch.exitCode, 1);
  assert.equal(integrityMismatch.resumable, false);
  assert.equal(integrityMismatch.mustNotRepublish, true);
  assert.equal(integrityMismatch.comparison.ok, true);

  const root = makeReleaseRepo(t, { version: '1.2.3' });
  const unsafe = await makePublishedFixture(t, {
    remoteEntries: packageEntries(root, { extra: [['package/tools/evil.txt', 'not allowed\n']] }),
  });
  const invalidRemote = await verifyPublishedTarball({
    root: unsafe.root,
    version: '1.2.3',
    pack: unsafe.pack,
    npmRunner: unsafe.npmRunner,
    tarballTimeoutMs: 3000,
  });
  assert.equal(invalidRemote.state, 'invalid-remote');
  assert.equal(invalidRemote.exitCode, 1);
  assert.equal(invalidRemote.mustNotRepublish, true);
  assert.equal(invalidRemote.checks.find((check) => check.label === 'tarball.verify').status, 'fail');

  assert.equal(verifyIntegrity(Buffer.from('abc'), null).present, false);
  const digest = createHash('sha512').update('abc').digest('base64');
  assert.equal(verifyIntegrity(Buffer.from('abc'), `sha512-${digest}`).ok, true);
  assert.equal(verifyIntegrity(Buffer.from('abc'), 'sha512-wrong').ok, false);
});

test('check-tarball CLI emits JSON for a match and help without network access', async (t) => {
  const fixture = await makePublishedFixture(t);
  const cli = await invokeMain(
    tarballMain,
    ['--json', '--root', fixture.root, '--version', '1.2.3', '--tag', 'v1.2.3', '--timeout-ms', '3000', '--max-bytes', '1048576'],
    { pack: fixture.pack, npmRunner: fixture.npmRunner },
  );
  assert.equal(cli.exitCode, 0);
  assert.equal(cli.stderr, '');
  const json = JSON.parse(cli.stdout);
  assert.equal(json.state, 'match');
  assert.equal(json.resumable, true);
  assert.equal(json.tarball.state, 'available');

  const usage = await invokeMain(tarballMain, ['--bogus']);
  assert.equal(usage.exitCode, 2);
  assert.match(usage.stderr, /Usage: node tools\/release\/check-tarball\.mjs/);

  for (const cliPath of [PREFLIGHT_CLI, REGISTRY_CLI, TARBALL_CLI]) {
    const run = spawnSync(process.execPath, [cliPath, '--help'], { cwd: REPO_ROOT, encoding: 'utf8', timeout: 10_000 });
    assert.equal(run.status, 0, `${cliPath} --help failed: ${run.stderr}`);
    assert.match(run.stdout, /Usage: node tools\/release\//);
    assert.match(run.stdout, /Exit codes/);
  }
});

// ---------------------------------------------------------------------------
// Bounded download
// ---------------------------------------------------------------------------

test('downloadBounded returns bytes and sha256, follows a redirect, and never logs the URL', async (t) => {
  const payload = Buffer.from('bounded tarball payload');
  const { url } = await startServer(t, (request, response) => {
    if (request.url === '/redirect') {
      response.writeHead(302, { location: '/pkg.tgz?token=redirect-secret' });
      response.end();
      return;
    }
    if (request.url.startsWith('/pkg.tgz')) {
      response.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': payload.length });
      response.end(payload);
      return;
    }
    response.writeHead(404);
    response.end();
  });
  const result = await downloadBounded(`${url}/redirect`, { timeoutMs: 2000, maxBytes: 1024 });
  assert.deepEqual(result.buffer, payload);
  assert.equal(result.bytes, payload.length);
  assert.equal(result.sha256, sha256Hex(payload));
});

test('downloadBounded rejects oversized responses by declared length and streaming size', async (t) => {
  const { url } = await startServer(t, (request, response) => {
    if (request.url === '/declared') {
      response.writeHead(200, { 'content-length': '100000' });
      response.end();
      return;
    }
    response.writeHead(200, { 'content-length': '10' });
    response.end('0123456789');
  });
  await assert.rejects(
    downloadBounded(`${url}/declared`, { maxBytes: 100, timeoutMs: 2000 }),
    (error) => error instanceof DownloadError && error.code === 'too-large',
  );
  await assert.rejects(
    downloadBounded(`${url}/stream`, { maxBytes: 5, timeoutMs: 2000 }),
    (error) => error instanceof DownloadError && error.code === 'too-large',
  );
});

test('downloadBounded times out and keeps URL credentials out of diagnostics', async (t) => {
  const secret = 'download-secret-token';
  const { url } = await startServer(t, (request, response) => {
    if (request.url.startsWith('/slow')) {
      response.writeHead(200, { 'content-type': 'application/octet-stream' });
      response.write('partial');
      return;
    }
    response.writeHead(404);
    response.end();
  });

  await assert.rejects(
    downloadBounded(`${url}/slow?token=${secret}`, { timeoutMs: 80, maxBytes: 1024 }),
    (error) => error instanceof DownloadError && error.code === 'timeout' && !String(error.message).includes(secret) && !String(error.message).includes(url),
  );

  await assert.rejects(
    downloadBounded(`http://user:${secret}@127.0.0.1:${new URL(url).port}/missing.tgz?token=${secret}`, { timeoutMs: 2000, maxBytes: 1024 }),
    (error) => error instanceof DownloadError && error.code === 'http-status' && !String(error.message).includes(secret) && !String(error.message).includes('http'),
  );
});
