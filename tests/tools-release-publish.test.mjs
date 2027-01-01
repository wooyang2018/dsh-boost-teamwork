import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { DownloadError } from '../tools/release/http.mjs';
import { formatResult, main as publishMain, runPublish } from '../tools/release/publish.mjs';
import { sha256Hex } from '../tools/lib/tar.mjs';

const COMMIT = 'a'.repeat(40);
const OTHER_COMMIT = 'b'.repeat(40);

function tempDir(t, prefix = 'bt-publish-') {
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

function makeReleaseRepo(t, { version = '0.1.1', name = 'fixture-pkg' } = {}) {
  const root = tempDir(t, 'bt-publish-repo-');
  writeText(root, 'package.json', `${JSON.stringify({ name, version, files: ['lib'] }, null, 2)}\n`);
  writeText(root, 'src/host/index.js', `const VERSION = '${version}';\n`);
  writeText(root, 'lib/hello.txt', 'hello\n');
  const references = `Install ${name}@${version} or use ${name}-${version}.tgz (DSH 0.4.0-rc.2 is unrelated).\n`;
  writeText(root, 'README.md', references);
  writeText(root, 'README.zh.md', references);
  writeText(root, 'docs/installation.md', references);
  writeText(root, 'tools/install/install-desktop.ps1', `[string]$Tarball = '${name}-${version}.tgz` + "'\n");
  writeText(root, 'CHANGELOG.md', `# Changelog\n\n## ${version}\n\n- Release notes for ${version}.\n`);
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

function sri512(buffer) {
  return `sha512-${createHash('sha512').update(buffer).digest('base64')}`;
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

/**
 * Build a synthetic publish repository with fakes for npm, registry HTTP,
 * git, isolated DSH install, and the clock. Nothing here touches a real
 * registry, remote, package manager, or DSH profile.
 */
function makeHarness(t, options = {}) {
  const version = options.version ?? '0.1.1';
  const packageName = options.name ?? 'fixture-pkg';
  const root = makeReleaseRepo(t, { version, name: packageName });
  const localDirectory = tempDir(t, 'bt-publish-local-');
  const localTarball = path.join(localDirectory, `${packageName}-${version}.tgz`);
  const localBuffer = gzipTar(packageEntries(root), { mtime: 100, level: 1 });
  fs.writeFileSync(localTarball, localBuffer);

  const remoteEntries = typeof options.remoteEntries === 'function'
    ? options.remoteEntries(root)
    : (options.remoteEntries ?? packageEntries(root));
  const remoteBuffer = gzipTar(remoteEntries, { mtime: 200, level: 9 });
  const remoteDirectory = tempDir(t, 'bt-publish-remote-');
  fs.writeFileSync(path.join(remoteDirectory, 'remote.tgz'), remoteBuffer);
  const integrity = options.integrity === undefined ? sri512(remoteBuffer) : options.integrity;

  const clock = { now: 0 };
  const order = [];
  const state = {
    published: options.present === true,
    metadataReadsRemaining: options.metadataDelay ?? 0,
    tarballDownloadsRemaining: options.tarballDelay ?? 0,
    publishCalls: [],
    packCalls: 0,
    installCalls: [],
    gitCalls: [],
    npmRunnerCalls: [],
    downloadCalls: [],
    tagCreateCalls: [],
    pushCalls: [],
    order,
  };

  const npmRunner = async (request) => {
    state.npmRunnerCalls.push(request);
    if (request.kind === 'versions') {
      if (options.versionsRun !== undefined) {
        const custom = typeof options.versionsRun === 'function' ? options.versionsRun(request, state) : options.versionsRun;
        if (custom !== undefined) return custom;
      }
      return { status: 0, stdout: JSON.stringify(options.versions ?? ['0.0.1', '0.1.0']), stderr: '' };
    }
    if (options.exactRun !== undefined) {
      const custom = typeof options.exactRun === 'function' ? options.exactRun(request, state) : options.exactRun;
      if (custom !== undefined) return custom;
    }
    if (!state.published) {
      return { status: 1, stdout: '', stderr: 'npm error code E404\nnpm error 404 Not Found' };
    }
    if (state.metadataReadsRemaining > 0) {
      state.metadataReadsRemaining -= 1;
      return { status: 1, stdout: '', stderr: 'npm error code E404\nnpm error 404 Not Found' };
    }
    const tarballUrl = options.tarballUrl ?? 'http://127.0.0.1:9/pkg.tgz?token=registry-secret-token';
    return {
      status: 0,
      stdout: JSON.stringify({
        version: options.returnedVersion ?? version,
        'dist.tarball': tarballUrl,
        ...(integrity === null ? {} : { 'dist.integrity': integrity }),
      }),
      stderr: '',
    };
  };

  const download = async (url, downloadOptions) => {
    state.downloadCalls.push({ url, options: downloadOptions });
    if (options.downloadFail !== undefined) {
      const custom = typeof options.downloadFail === 'function' ? options.downloadFail(url, downloadOptions, state) : options.downloadFail;
      if (custom !== undefined) {
        if (custom instanceof Error) throw custom;
        return custom;
      }
    }
    if (state.tarballDownloadsRemaining > 0) {
      state.tarballDownloadsRemaining -= 1;
      throw new DownloadError('http-status', 'tarball request returned HTTP 404');
    }
    return { buffer: remoteBuffer, bytes: remoteBuffer.length, sha256: sha256Hex(remoteBuffer) };
  };

  const pack = async () => {
    state.packCalls += 1;
    return { tarball: localTarball, directory: localDirectory, stdout: '', stderr: '' };
  };

  const npmPublish = async (request) => {
    state.publishCalls.push(request);
    order.push('npm-publish');
    if (options.publishRun !== undefined) {
      const result = typeof options.publishRun === 'function' ? options.publishRun(request, state) : options.publishRun;
      if (result !== undefined) {
        if (result !== null && typeof result === 'object' && result.status === 0) state.published = true;
        return result;
      }
    }
    state.published = true;
    return { status: 0, stdout: `+ ${packageName}@${version}`, stderr: '' };
  };

  const verifyInstall = async (request) => {
    state.installCalls.push(request);
    order.push('install');
    if (options.installResult !== undefined) {
      return typeof options.installResult === 'function' ? options.installResult(request, state) : options.installResult;
    }
    return { ok: true, exitCode: 0, state: 'verified', message: 'isolated DSH install verified (fake)' };
  };

  const runGit = async (args) => {
    state.gitCalls.push(args);
    if (args[0] === 'rev-parse' && args[1] === '--verify' && args[2] === 'HEAD') {
      return { status: 0, stdout: `${COMMIT}\n`, stderr: '' };
    }
    if (args[0] === 'status') return { status: 0, stdout: '', stderr: '' };
    if (args[0] === 'fetch') return { status: 0, stdout: '', stderr: '' };
    if (args[0] === 'merge-base') return { status: 0, stdout: '', stderr: '' };
    if (args[0] === 'rev-parse' && args[1] === '--verify' && args[2] === '--quiet') {
      const ref = args[3] ?? '';
      if (ref.endsWith('^{commit}')) {
        if (options.localTagTarget !== undefined) return { status: 0, stdout: `${options.localTagTarget}\n`, stderr: '' };
        return { status: 1, stdout: '', stderr: '' };
      }
      // Candidate preflight checks the plain tag ref: absent so publish may run.
      return { status: 1, stdout: '', stderr: '' };
    }
    if (args[0] === 'ls-remote') {
      if (args.length <= 3) {
        if (options.remoteTagOutput !== undefined) return { status: 0, stdout: options.remoteTagOutput, stderr: '' };
        return { status: 0, stdout: '', stderr: '' };
      }
      // Candidate preflight asks with a single pattern: no remote tag.
      return { status: 0, stdout: '', stderr: '' };
    }
    if (args[0] === 'tag') {
      state.tagCreateCalls.push(args);
      order.push('tag-create');
      return { status: 0, stdout: '', stderr: '' };
    }
    if (args[0] === 'push') {
      state.pushCalls.push(args);
      order.push('tag-push');
      return { status: 0, stdout: '', stderr: '' };
    }
    return { status: 128, stdout: '', stderr: `unexpected git arguments: ${args.join(' ')}` };
  };

  const dependencies = {
    root,
    env: options.env ?? {},
    now: () => clock.now,
    sleep: async (ms) => { clock.now += ms; },
    verifyTimeoutMs: options.verifyTimeoutMs ?? 600_000,
    pollIntervalMs: options.pollIntervalMs ?? 30_000,
    runGit,
    npmRunner,
    download,
    pack,
    npmPublish,
    verifyInstall,
    checkDocs: options.checkDocs ?? (async () => ({ errors: [], pageCount: 4, linkCount: 7 })),
    runTests: options.runTests ?? (async () => ({ ok: true, status: 'pass', message: 'test suite passed (fake)' })),
    readFile: options.readFile,
    readBuffer: options.readBuffer,
    statFile: options.statFile,
  };
  return {
    root,
    packageName,
    version,
    commit: COMMIT,
    localTarball,
    localBuffer,
    remoteBuffer,
    integrity,
    clock,
    order,
    state,
    dependencies,
  };
}

function assertNoForceOrBranchPush(state) {
  for (const args of state.gitCalls) {
    assert.equal(args.includes('--force'), false, `force flag found: ${args.join(' ')}`);
    assert.equal(args.includes('-f'), false, `force flag found: ${args.join(' ')}`);
    assert.equal(args.includes('--delete'), false, `delete flag found: ${args.join(' ')}`);
    assert.equal(args.includes('-d'), false, `delete flag found: ${args.join(' ')}`);
    if (args[0] === 'tag') {
      assert.equal(args.includes('-d'), false);
      assert.equal(args.includes('--delete'), false);
      assert.equal(args.includes('--force'), false);
    }
    if (args[0] === 'push') {
      for (const arg of args.slice(3)) {
        assert.equal(arg.startsWith('refs/heads/'), false, `branch push found: ${args.join(' ')}`);
        assert.equal(arg === 'main' || arg === 'HEAD', false, `branch push found: ${args.join(' ')}`);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// First publish and tag ordering
// ---------------------------------------------------------------------------

test('absent version publishes the exact tarball once, verifies it, and leaves tags untouched by default', async (t) => {
  const harness = makeHarness(t);
  const result = await runPublish(harness.dependencies);
  assert.equal(result.exitCode, 0);
  assert.equal(result.ok, true);
  assert.equal(result.state, 'published-verified');
  assert.equal(result.action, 'publish');
  assert.equal(result.package, 'fixture-pkg');
  assert.equal(result.version, '0.1.1');
  assert.equal(result.tag, 'v0.1.1');
  assert.equal(result.distTag, 'latest');
  assert.equal(harness.state.packCalls, 1);
  assert.equal(harness.state.publishCalls.length, 1);
  const publishRequest = harness.state.publishCalls[0];
  assert.deepEqual(publishRequest.args, ['publish', harness.localTarball, '--tag', 'latest']);
  assert.equal(publishRequest.packageName, 'fixture-pkg');
  assert.equal(publishRequest.version, '0.1.1');
  assert.equal(publishRequest.distTag, 'latest');
  assert.equal(harness.state.installCalls.length, 1);
  assert.equal(harness.state.installCalls[0].version, '0.1.1');
  assert.equal(harness.state.installCalls[0].packageName, 'fixture-pkg');
  assert.equal(harness.state.installCalls[0].tarballPath, undefined, 'install verification must use the exact registry version');
  assert.equal(result.verification.state, 'verified');
  assert.equal(result.verification.attempts, 1);
  assert.equal(result.verification.tarball.integrityVerified, true);
  assert.equal(result.verification.tarball.contentDigest, result.verification.tarball.localContentDigest);
  assert.notEqual(result.verification.tarball.localSha256, result.verification.tarball.remoteSha256);
  assert.equal(result.tagResult.action, 'not-requested');
  assert.equal(harness.state.tagCreateCalls.length, 0);
  assert.equal(harness.state.pushCalls.length, 0);
  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes('registry-secret-token'), false);
  assert.equal(serialized.includes('127.0.0.1'), false);
  assertNoForceOrBranchPush(harness.state);
});

test('--push-tag creates an annotated tag and pushes only the tag after install verification', async (t) => {
  const harness = makeHarness(t);
  const result = await runPublish({ ...harness.dependencies, pushTag: true });
  assert.equal(result.exitCode, 0);
  assert.equal(result.state, 'published-verified');
  assert.equal(result.tagResult.action, 'created-and-pushed');
  assert.equal(result.tagResult.state, 'tag-pushed');
  assert.equal(result.tagResult.commit, harness.commit);
  assert.equal(harness.state.tagCreateCalls.length, 1);
  assert.deepEqual(harness.state.tagCreateCalls[0], ['tag', '-a', 'v0.1.1', '-m', 'Release 0.1.1', harness.commit]);
  assert.equal(harness.state.pushCalls.length, 1);
  assert.deepEqual(harness.state.pushCalls[0], ['push', 'origin', 'refs/tags/v0.1.1']);
  const installIndex = harness.order.indexOf('install');
  const createIndex = harness.order.indexOf('tag-create');
  const pushIndex = harness.order.indexOf('tag-push');
  assert.ok(installIndex >= 0 && createIndex > installIndex && pushIndex > createIndex, `unexpected tag/install order: ${harness.order.join(', ')}`);
  assertNoForceOrBranchPush(harness.state);
});

test('a failed npm publish is never retried in the same run and never produces a tag', async (t) => {
  const harness = makeHarness(t, {
    publishRun: { status: 1, stdout: '', stderr: 'npm error code E401\nnpm error 401 Unauthorized' },
  });
  const result = await runPublish({ ...harness.dependencies, pushTag: true });
  assert.equal(result.exitCode, 1);
  assert.equal(result.ok, false);
  assert.equal(result.state, 'publish-failed');
  assert.equal(harness.state.publishCalls.length, 1);
  assert.equal(harness.state.installCalls.length, 0);
  assert.equal(harness.state.tagCreateCalls.length, 0);
  assert.equal(harness.state.pushCalls.length, 0);
});

// ---------------------------------------------------------------------------
// Existing-version resume states
// ---------------------------------------------------------------------------

test('present matching version skips npm publish, packs once, and resumes install verification', async (t) => {
  const harness = makeHarness(t, { present: true });
  const result = await runPublish(harness.dependencies);
  assert.equal(result.exitCode, 0);
  assert.equal(result.state, 'resumed-verified');
  assert.equal(result.action, 'resume');
  assert.equal(harness.state.publishCalls.length, 0);
  assert.equal(harness.state.packCalls, 1);
  assert.equal(harness.state.installCalls.length, 1);
  assert.equal(harness.state.installCalls[0].version, '0.1.1');
  assert.equal(harness.state.tagCreateCalls.length, 0);
  assert.equal(result.preflight.mode, 'existing');
  const preflightChecks = new Map(result.preflight.checks.map((check) => [check.label, check]));
  for (const label of ['git.origin-main', 'tag.local', 'tag.remote', 'registry.exact', 'registry.monotonic', 'pack.fresh', 'pack.verify']) {
    assert.equal(preflightChecks.get(label).status, 'skip', `${label} should be skipped in existing mode`);
  }
  assert.equal(preflightChecks.get('version.references').status, 'pass');
  assert.equal(preflightChecks.get('changelog.top').status, 'pass');
  assert.equal(preflightChecks.get('docs.gate').status, 'pass');
  assert.equal(preflightChecks.get('tests.unit').status, 'pass');
  assertNoForceOrBranchPush(harness.state);
});

test('rerunning after a successful publish resumes verification without publishing again', async (t) => {
  const harness = makeHarness(t);
  const first = await runPublish(harness.dependencies);
  assert.equal(first.state, 'published-verified');
  assert.equal(harness.state.publishCalls.length, 1);
  const second = await runPublish(harness.dependencies);
  assert.equal(second.exitCode, 0);
  assert.equal(second.state, 'resumed-verified');
  assert.equal(harness.state.publishCalls.length, 1, 'npm publish must never be called twice for the same version');
  assert.equal(harness.state.packCalls, 2, 'each run packs exactly once for its own comparison');
  assert.equal(harness.state.installCalls.length, 2);
});

test('present version with different content stops before install and never republishes', async (t) => {
  const harness = makeHarness(t, {
    present: true,
    remoteEntries: (root) => packageEntries(root, { hello: 'different published content\n' }),
  });
  const result = await runPublish({ ...harness.dependencies, pushTag: true });
  assert.equal(result.exitCode, 1);
  assert.equal(result.ok, false);
  assert.equal(result.state, 'present-mismatch');
  assert.equal(result.verification.state, 'mismatch');
  assert.equal(result.verification.mustNotRepublish, true);
  assert.equal(harness.state.publishCalls.length, 0);
  assert.equal(harness.state.installCalls.length, 0);
  assert.equal(harness.state.tagCreateCalls.length, 0);
  assert.equal(harness.state.pushCalls.length, 0);
});

test('present version with unreadable tarball stops without publishing or installing', async (t) => {
  const harness = makeHarness(t, {
    present: true,
    downloadFail: new DownloadError('http-status', 'tarball request returned HTTP 404'),
  });
  const result = await runPublish({ ...harness.dependencies, pushTag: true });
  assert.equal(result.exitCode, 1);
  assert.equal(result.state, 'present-unreadable');
  assert.equal(result.verification.state, 'unreadable');
  assert.equal(harness.state.publishCalls.length, 0);
  assert.equal(harness.state.installCalls.length, 0);
  assert.equal(harness.state.tagCreateCalls.length, 0);
});

test('present version with unknown registry state stops before local packing or publishing', async (t) => {
  const harness = makeHarness(t, {
    present: true,
    exactRun: { status: 1, stdout: '', stderr: 'npm error code ENOTFOUND\nnpm error network failure' },
  });
  const result = await runPublish({ ...harness.dependencies, pushTag: true });
  assert.equal(result.exitCode, 2);
  assert.equal(result.ok, false);
  assert.equal(result.state, 'registry-unknown');
  assert.equal(harness.state.publishCalls.length, 0);
  assert.equal(harness.state.packCalls, 0);
  assert.equal(harness.state.installCalls.length, 0);
  assert.equal(harness.state.tagCreateCalls.length, 0);
});

test('present version with unsupported dist-tag still fails before any registry write', async (t) => {
  const harness = makeHarness(t, { present: true });
  const result = await runPublish({ ...harness.dependencies, distTag: 'next' });
  assert.equal(result.exitCode, 1);
  assert.equal(result.state, 'invalid-dist-tag');
  assert.equal(harness.state.publishCalls.length, 0);
  assert.equal(harness.state.installCalls.length, 0);
});

// ---------------------------------------------------------------------------
// Post-publish propagation: delayed visibility, timeout, and mismatch
// ---------------------------------------------------------------------------

test('accepted publish waits through delayed metadata and delayed tarball availability', async (t) => {
  const harness = makeHarness(t, { metadataDelay: 2, tarballDelay: 2 });
  const result = await runPublish(harness.dependencies);
  assert.equal(result.exitCode, 0);
  assert.equal(result.state, 'published-verified');
  assert.equal(result.verification.state, 'verified');
  assert.equal(result.verification.attempts, 5);
  assert.equal(harness.state.publishCalls.length, 1);
  assert.equal(harness.state.installCalls.length, 1);
  assert.equal(harness.clock.now, 4 * 30_000);
  assert.equal(result.verification.tarball.integrityVerified, true);
  assert.equal(JSON.stringify(result).includes('registry-secret-token'), false);
});

test('accepted publish that never becomes readable times out with exit 4 and no tag', async (t) => {
  const harness = makeHarness(t, {
    exactRun: { status: 1, stdout: '', stderr: 'npm error code E404\nnpm error 404 Not Found' },
  });
  const result = await runPublish({ ...harness.dependencies, pushTag: true });
  assert.equal(result.exitCode, 4);
  assert.equal(result.ok, false);
  assert.equal(result.state, 'accepted-unverified');
  assert.equal(result.verification.state, 'accepted-unverified');
  assert.equal(harness.state.publishCalls.length, 1);
  assert.equal(harness.state.installCalls.length, 0);
  assert.equal(harness.state.tagCreateCalls.length, 0);
  assert.equal(harness.state.pushCalls.length, 0);
  assert.equal(harness.clock.now, 600_000);
  assert.match(result.message, /not republished/i);
  assert.match(result.message, /no tag/i);
});

test('rerun after an accepted-but-unpropagated timeout resumes waiting without calling npm publish again', async (t) => {
  const harness = makeHarness(t, {
    exactRun: { status: 1, stdout: '', stderr: 'npm error code E404\nnpm error 404 Not Found' },
  });
  const first = await runPublish(harness.dependencies);
  assert.equal(first.exitCode, 4);
  assert.equal(first.state, 'accepted-unverified');
  assert.equal(harness.state.publishCalls.length, 1);

  const second = await runPublish({ ...harness.dependencies, pushTag: true });
  assert.equal(second.exitCode, 4);
  assert.equal(second.state, 'accepted-unverified');
  assert.equal(harness.state.publishCalls.length, 1, 'the accepted publish must never be repeated while metadata is absent');
  assert.equal(harness.state.installCalls.length, 0);
  assert.equal(harness.state.tagCreateCalls.length, 0);
  assert.equal(harness.state.packCalls, 2, 'each run packs exactly once for its own check');
  assert.equal(second.events.some((event) => event.step === 'npm.publish' && event.status === 'skip'), true);
  assert.equal(JSON.stringify(second).includes('registry-secret-token'), false);
});

test('accepted publish with a content mismatch stops immediately, never waits, and never tags', async (t) => {
  const harness = makeHarness(t, {
    remoteEntries: (root) => packageEntries(root, { hello: 'tampered after publish\n' }),
  });
  const result = await runPublish({ ...harness.dependencies, pushTag: true });
  assert.equal(result.exitCode, 1);
  assert.equal(result.ok, false);
  assert.equal(result.state, 'content-mismatch');
  assert.equal(result.verification.state, 'content-mismatch');
  assert.equal(result.verification.attempts, 1);
  assert.equal(harness.clock.now, 0, 'content mismatch must fail immediately without waiting');
  assert.equal(harness.state.publishCalls.length, 1);
  assert.equal(harness.state.installCalls.length, 0);
  assert.equal(harness.state.tagCreateCalls.length, 0);
  assert.equal(harness.state.pushCalls.length, 0);
});

test('accepted publish with an integrity mismatch stops immediately and never tags', async (t) => {
  const harness = makeHarness(t, {
    integrity: `sha512-${Buffer.alloc(64, 0).toString('base64')}`,
  });
  const result = await runPublish({ ...harness.dependencies, pushTag: true });
  assert.equal(result.exitCode, 1);
  assert.equal(result.state, 'integrity-mismatch');
  assert.equal(result.verification.attempts, 1);
  assert.equal(harness.clock.now, 0);
  assert.equal(harness.state.publishCalls.length, 1);
  assert.equal(harness.state.installCalls.length, 0);
  assert.equal(harness.state.tagCreateCalls.length, 0);
  assert.equal(harness.state.pushCalls.length, 0);
});

test('accepted publish with an explicit different version stops immediately and never tags', async (t) => {
  const harness = makeHarness(t, { returnedVersion: '9.9.9' });
  const result = await runPublish({ ...harness.dependencies, pushTag: true });
  assert.equal(result.exitCode, 1);
  assert.equal(result.state, 'unexpected-version');
  assert.equal(result.verification.attempts, 1);
  assert.equal(harness.clock.now, 0);
  assert.equal(harness.state.publishCalls.length, 1);
  assert.equal(harness.state.installCalls.length, 0);
  assert.equal(harness.state.tagCreateCalls.length, 0);
});

// ---------------------------------------------------------------------------
// Install verification failures and tag safety
// ---------------------------------------------------------------------------

test('isolated DSH install failure blocks the tag and reports a distinct non-pass state', async (t) => {
  const harness = makeHarness(t, {
    installResult: { ok: false, exitCode: 1, state: 'install-failed', message: 'state API reported the old version' },
  });
  const result = await runPublish({ ...harness.dependencies, pushTag: true });
  assert.equal(result.exitCode, 1);
  assert.equal(result.ok, false);
  assert.equal(result.state, 'install-failed');
  assert.equal(result.install.ok, false);
  assert.equal(harness.state.publishCalls.length, 1);
  assert.equal(harness.state.installCalls.length, 1);
  assert.equal(harness.state.tagCreateCalls.length, 0);
  assert.equal(harness.state.pushCalls.length, 0);
});

test('install environment or registry-unknown failures never create a tag', async (t) => {
  for (const [installResult, expectedExit, expectedState] of [
    [{ ok: false, exitCode: 2, state: 'environment-failed', message: 'DSH CLI is required' }, 4, 'accepted-unverified'],
    [{ ok: false, exitCode: 3, state: 'registry-unknown', message: 'registry state is unknown; refusing to install' }, 4, 'accepted-unverified'],
  ]) {
    const harness = makeHarness(t, { installResult });
    const result = await runPublish({ ...harness.dependencies, pushTag: true });
    assert.equal(result.exitCode, expectedExit, expectedState);
    assert.equal(result.ok, false);
    assert.equal(result.state, expectedState);
    assert.equal(result.install.exitCode, installResult.exitCode);
    assert.equal(harness.state.installCalls.length, 1);
    assert.equal(harness.state.tagCreateCalls.length, 0);
    assert.equal(harness.state.pushCalls.length, 0);
  }
});

test('existing tag on a different local commit is a conflict and is never moved or forced', async (t) => {
  const harness = makeHarness(t, { localTagTarget: OTHER_COMMIT });
  const result = await runPublish({ ...harness.dependencies, pushTag: true });
  assert.equal(result.exitCode, 1);
  assert.equal(result.ok, false);
  assert.equal(result.state, 'tag-conflict');
  assert.equal(result.install.ok, true);
  assert.equal(harness.state.installCalls.length, 1);
  assert.equal(harness.state.tagCreateCalls.length, 0);
  assert.equal(harness.state.pushCalls.length, 0);
  assertNoForceOrBranchPush(harness.state);
});

test('existing remote tag on a different commit is a conflict and is never force-pushed', async (t) => {
  const remoteOutput = `${'c'.repeat(40)}\trefs/tags/v0.1.1\n${OTHER_COMMIT}\trefs/tags/v0.1.1^{}\n`;
  const harness = makeHarness(t, { remoteTagOutput: remoteOutput });
  const result = await runPublish({ ...harness.dependencies, pushTag: true });
  assert.equal(result.exitCode, 1);
  assert.equal(result.ok, false);
  assert.equal(result.state, 'tag-conflict');
  assert.equal(result.tagResult.action, 'refused');
  assert.equal(harness.state.tagCreateCalls.length, 0);
  assert.equal(harness.state.pushCalls.length, 0);
  assertNoForceOrBranchPush(harness.state);
});

test('existing tag on the verified commit reports completion without creating or pushing again', async (t) => {
  const remoteOutput = `${COMMIT}\trefs/tags/v0.1.1\n${COMMIT}\trefs/tags/v0.1.1^{}\n`;
  const harness = makeHarness(t, { remoteTagOutput: remoteOutput });
  const result = await runPublish({ ...harness.dependencies, pushTag: true });
  assert.equal(result.exitCode, 0);
  assert.equal(result.ok, true);
  assert.equal(result.state, 'published-verified');
  assert.equal(result.tagResult.action, 'already-present');
  assert.equal(result.tagResult.state, 'tag-present');
  assert.equal(harness.state.tagCreateCalls.length, 0);
  assert.equal(harness.state.pushCalls.length, 0);
  assertNoForceOrBranchPush(harness.state);
});

test('an existing local tag on the verified commit is pushed but never recreated', async (t) => {
  const harness = makeHarness(t, { localTagTarget: COMMIT });
  const result = await runPublish({ ...harness.dependencies, pushTag: true });
  assert.equal(result.exitCode, 0);
  assert.equal(result.tagResult.action, 'pushed');
  assert.equal(harness.state.tagCreateCalls.length, 0);
  assert.equal(harness.state.pushCalls.length, 1);
  assert.deepEqual(harness.state.pushCalls[0], ['push', 'origin', 'refs/tags/v0.1.1']);
  assertNoForceOrBranchPush(harness.state);
});

// ---------------------------------------------------------------------------
// Credentials, dry-run, CLI, and preflight failure paths
// ---------------------------------------------------------------------------

test('NPM_TOKEN reaches only the npm child environment and never leaks into args, results, or files', async (t) => {
  const token = 'npm-secret-token-1234567890';
  const harness = makeHarness(t, {
    env: { NPM_TOKEN: token },
    publishRun: {
      status: 1,
      stdout: '',
      stderr: [
        'npm error code E401',
        `npm error Authorization: Bearer ${token}`,
        `npm error request to https://user:${token}@registry.example.test/fixture-pkg?token=${token} failed`,
        `npm error _authToken=${token}`,
      ].join('\n'),
    },
  });
  const result = await runPublish({ ...harness.dependencies, pushTag: true });
  assert.equal(result.exitCode, 1);
  assert.equal(result.state, 'publish-failed');
  assert.equal(harness.state.publishCalls.length, 1);
  const request = harness.state.publishCalls[0];
  assert.equal(request.args.some((arg) => arg.includes(token)), false);
  assert.equal(request.env.NODE_AUTH_TOKEN, token);
  assert.equal(request.env['npm_config_//registry.npmjs.org/:_authToken'], token);
  assert.equal('NPM_TOKEN' in request.env, false, 'the raw NPM_TOKEN is mapped, never forwarded as an argv-like field');
  const serialized = JSON.stringify(result);
  const text = formatResult(result);
  for (const output of [serialized, text]) {
    assert.equal(output.includes(token), false);
    assert.equal(output.includes('registry.example.test'), false);
  }
  assert.match(result.message, /\[redacted/);
  assert.equal(fs.existsSync(path.join(harness.root, '.npmrc')), false);

  const successHarness = makeHarness(t, { env: { NPM_TOKEN: token } });
  const success = await runPublish(successHarness.dependencies);
  assert.equal(success.exitCode, 0);
  assert.equal(JSON.stringify(success).includes(token), false);
  assert.equal(formatResult(success).includes(token), false);
  assert.equal(successHarness.state.gitCalls.some((args) => JSON.stringify(args).includes(token)), false);
});

test('dry-run on an absent version packs and queries but never publishes, installs, or tags', async (t) => {
  const harness = makeHarness(t);
  const result = await runPublish({ ...harness.dependencies, dryRun: true, pushTag: true });
  assert.equal(result.exitCode, 0);
  assert.equal(result.ok, true);
  assert.equal(result.state, 'dry-run-would-publish');
  assert.equal(result.action, 'dry-run-publish');
  assert.equal(result.dryRun, true);
  assert.equal(harness.state.packCalls, 1);
  assert.equal(harness.state.publishCalls.length, 0);
  assert.equal(harness.state.installCalls.length, 0);
  assert.equal(harness.state.tagCreateCalls.length, 0);
  assert.equal(harness.state.pushCalls.length, 0);
  assert.ok(harness.state.npmRunnerCalls.length > 0, 'dry-run should still query the registry read-only');
  assert.ok(harness.state.downloadCalls.length === 0);
});

test('dry-run on a present matching version checks content and never publishes, installs, or tags', async (t) => {
  const harness = makeHarness(t, { present: true });
  const result = await runPublish({ ...harness.dependencies, dryRun: true, pushTag: true });
  assert.equal(result.exitCode, 0);
  assert.equal(result.ok, true);
  assert.equal(result.state, 'dry-run-would-resume');
  assert.equal(result.action, 'dry-run-resume');
  assert.equal(harness.state.packCalls, 1);
  assert.equal(harness.state.publishCalls.length, 0);
  assert.equal(harness.state.installCalls.length, 0);
  assert.equal(harness.state.tagCreateCalls.length, 0);
  assert.equal(harness.state.pushCalls.length, 0);
});

test('candidate preflight failure stops before packing or publishing', async (t) => {
  const harness = makeHarness(t, { versions: ['0.0.1', '0.2.0'] });
  const result = await runPublish({ ...harness.dependencies, pushTag: true });
  assert.equal(result.exitCode, 1);
  assert.equal(result.ok, false);
  assert.equal(result.state, 'preflight-failed');
  assert.equal(result.preflight.mode, 'candidate');
  assert.equal(result.preflight.checks.find((check) => check.label === 'registry.monotonic').code, 'version-not-monotonic');
  assert.equal(harness.state.packCalls, 0);
  assert.equal(harness.state.publishCalls.length, 0);
  assert.equal(harness.state.installCalls.length, 0);
  assert.equal(harness.state.tagCreateCalls.length, 0);
});

test('publish CLI supports --json/--tag/--dist-tag, rejects unknown and OTP flags, and prints help', async (t) => {
  const harness = makeHarness(t);
  const json = await invokeMain(publishMain, ['--json', '--root', harness.root, '--tag', 'v0.1.1', '--dist-tag', 'latest'], harness.dependencies);
  assert.equal(json.exitCode, 0);
  assert.equal(json.stderr, '');
  const parsed = JSON.parse(json.stdout);
  assert.equal(parsed.state, 'published-verified');
  assert.equal(parsed.ok, true);
  assert.equal(harness.state.publishCalls.length, 1);
  assert.deepEqual(harness.state.publishCalls[0].args, ['publish', harness.localTarball, '--tag', 'latest']);

  const otpDeps = makeHarness(t);
  const otp = await invokeMain(publishMain, ['--otp', '123456'], otpDeps.dependencies);
  assert.equal(otp.exitCode, 2);
  assert.match(otp.stderr, /unknown argument: --otp/);
  assert.match(otp.stderr, /Usage: node tools\/release\/publish\.mjs/);
  assert.equal(otpDeps.state.publishCalls.length, 0);

  const unknown = await invokeMain(publishMain, ['--root', harness.root, '--bogus'], harness.dependencies);
  assert.equal(unknown.exitCode, 2);
  assert.match(unknown.stderr, /unknown argument: --bogus/);

  const help = await invokeMain(publishMain, ['--help']);
  assert.equal(help.exitCode, 0);
  assert.match(help.stdout, /Usage: node tools\/release\/publish\.mjs/);
  assert.match(help.stdout, /Exit codes/);
  assert.match(help.stdout, /NPM_TOKEN/);

  const badTag = await invokeMain(publishMain, ['--root', harness.root, '--tag', '0.1.1'], harness.dependencies);
  assert.equal(badTag.exitCode, 2);
  assert.equal(badTag.stderr.includes('Usage'), false);

  const mismatchTag = await invokeMain(publishMain, ['--root', harness.root, '--tag', 'v0.1.0'], harness.dependencies);
  assert.equal(mismatchTag.exitCode, 1);
  assert.match(mismatchTag.stdout, /invalid-local/);

  const textHarness = makeHarness(t);
  const text = await invokeMain(publishMain, ['--root', textHarness.root], textHarness.dependencies);
  assert.equal(text.exitCode, 0);
  assert.match(text.stdout, /publish: pass \(published-verified/);
});

test('prerelease versions require an explicit non-latest dist-tag and publish with it', async (t) => {
  const missing = makeHarness(t, { version: '0.2.0-rc.1', versions: ['0.1.0'] });
  const missingResult = await runPublish(missing.dependencies);
  assert.equal(missingResult.exitCode, 1);
  assert.equal(missingResult.state, 'invalid-dist-tag');
  assert.equal(missing.state.publishCalls.length, 0);

  const latest = makeHarness(t, { version: '0.2.0-rc.1', versions: ['0.1.0'] });
  const latestResult = await runPublish({ ...latest.dependencies, distTag: 'latest' });
  assert.equal(latestResult.exitCode, 1);
  assert.equal(latestResult.state, 'invalid-dist-tag');
  assert.equal(latest.state.publishCalls.length, 0);

  const next = makeHarness(t, { version: '0.2.0-rc.1', versions: ['0.1.0'] });
  const nextResult = await runPublish({ ...next.dependencies, distTag: 'next' });
  assert.equal(nextResult.exitCode, 0);
  assert.equal(nextResult.state, 'published-verified');
  assert.equal(nextResult.tag, 'v0.2.0-rc.1');
  assert.equal(next.state.publishCalls.length, 1);
  assert.deepEqual(next.state.publishCalls[0].args, ['publish', next.localTarball, '--tag', 'next']);
});
