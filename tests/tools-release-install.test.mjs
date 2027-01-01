import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { packFresh } from '../tools/lib/pack.mjs';
import { repoRoot } from '../tools/lib/paths.mjs';
import {
  EXIT_CODES,
  formatResult,
  main as installMain,
  verifyRegistryInstall,
} from '../tools/release/verify-registry-install.mjs';
import { listenOnSafePort } from './helpers/loopback-server.mjs';

function tempDir(t, prefix = 'bt-install-') {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function writeText(root, relative, content) {
  const full = path.join(root, ...relative.split('/'));
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function makeRepo(t, { version = '1.2.3', hostVersion = version, name = 'fixture-pkg' } = {}) {
  const root = tempDir(t, 'bt-install-repo-');
  writeText(root, 'package.json', `${JSON.stringify({ name, version, files: ['lib'] }, null, 2)}\n`);
  writeText(root, 'src/host/index.js', `const VERSION = '${hostVersion}';\n`);
  writeText(root, 'lib/hello.txt', 'hello\n');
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

function writeTgz(directory, name, entries, { mtime = 0, level = 6 } = {}) {
  const file = path.join(directory, name);
  const bytes = gzipSync(buildTar(entries, { mtime }), { level });
  fs.writeFileSync(file, bytes);
  return { file, bytes };
}

function packageEntries(root, { hello, manifestText, extra = [] } = {}) {
  const entries = [
    { name: 'package/lib/hello.txt', content: hello ?? fs.readFileSync(path.join(root, 'lib', 'hello.txt')) },
    { name: 'package/package.json', content: manifestText ?? fs.readFileSync(path.join(root, 'package.json')) },
  ];
  for (const [name, content] of extra) entries.push({ name, content });
  return entries;
}

function reformatManifest(manifestText) {
  const manifest = JSON.parse(manifestText);
  const reversed = {};
  for (const key of Object.keys(manifest).reverse()) reversed[key] = manifest[key];
  return `${JSON.stringify(reversed, null, 4)}\n`;
}

function stateFixture(version, runs = []) {
  return { version, generatedAt: 1700000000000, runs };
}

async function startAuthServer(t, options = {}) {
  const {
    state = stateFixture('1.2.3'),
    tokenStatus = 303,
    stateStatus = 200,
    expectedCookie = 'dsh_auth=fixture-cookie-secret',
    tokenValue = 'fixture-live-token-secret',
    rawStateBody,
  } = options;
  const requests = [];
  const server = http.createServer((request, response) => {
    requests.push({ url: request.url, headers: request.headers });
    const pathname = new URL(request.url ?? '/', 'http://127.0.0.1').pathname;
    if (pathname === '/') {
      if (tokenStatus !== 303) {
        response.writeHead(tokenStatus, { 'content-type': 'text/html' });
        response.end('<html></html>');
        return;
      }
      response.writeHead(303, {
        'set-cookie': `${expectedCookie}; HttpOnly; Path=/; SameSite=Lax`,
        location: '/',
      });
      response.end();
      return;
    }
    if (pathname === '/api/boost-teamwork/state') {
      if (request.headers.cookie !== expectedCookie) {
        response.writeHead(401, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      response.writeHead(stateStatus, { 'content-type': 'application/json' });
      response.end(rawStateBody === undefined ? JSON.stringify(state) : rawStateBody);
      return;
    }
    response.writeHead(404);
    response.end();
  });
  await listenOnSafePort(server);
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(() => resolve()));
  });
  const address = server.address();
  return { server, requests, url: `http://127.0.0.1:${address.port}`, expectedCookie, tokenValue };
}

function makeFakeSandbox({ url, startError = null, stopError = null } = {}) {
  const events = { starts: 0, stops: 0, options: null };
  const sandbox = {
    url: null,
    async start() {
      events.starts += 1;
      if (startError !== null) throw startError;
      sandbox.url = typeof url === 'function' ? url() : url;
      return sandbox;
    },
    async stop() {
      events.stops += 1;
      if (stopError !== null) throw stopError;
      return sandbox;
    },
  };
  return {
    sandbox,
    events,
    factory(options) {
      events.options = options;
      return sandbox;
    },
  };
}

async function verifiedFixture(t, { version = '1.2.3', serverOptions = {}, sandboxOptions = {} } = {}) {
  const root = makeRepo(t, { version });
  const localDir = tempDir(t, 'bt-install-local-');
  const local = writeTgz(localDir, `${version}-local.tgz`, packageEntries(root), { mtime: 100, level: 1 });
  const remoteDir = tempDir(t, 'bt-install-remote-');
  const manifestText = reformatManifest(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const remote = writeTgz(remoteDir, `${path.basename(root)}-${version}.tgz`, packageEntries(root, { manifestText }), { mtime: 200, level: 9 });
  const server = await startAuthServer(t, { state: stateFixture(version), ...serverOptions });
  const fake = makeFakeSandbox({
    url: `${server.url}/?token=${server.tokenValue}`,
    ...sandboxOptions,
  });
  return { root, local, remote, server, fake };
}

test('verifier validates a supplied tarball, installs it in isolation, and verifies live plugin state over loopback', async (t) => {
  const fixture = await verifiedFixture(t);
  const cliPath = path.join(fixture.root, 'fake-dsh-cli');
  const result = await verifyRegistryInstall({
    root: fixture.root,
    version: '1.2.3',
    dshCli: cliPath,
    tarballPath: fixture.remote.file,
    packFresh: async () => ({ tarball: fixture.local.file }),
    createSandbox: fixture.fake.factory,
  });

  assert.equal(result.exitCode, EXIT_CODES.verified);
  assert.equal(result.ok, true);
  assert.equal(result.state, 'verified');
  assert.equal(result.tarball.source, 'file');
  assert.equal(result.tarball.sha256, sha256(fixture.remote.bytes));
  assert.equal(result.tarball.bytes, fixture.remote.bytes.length);
  assert.equal(result.tarball.integrityVerified, null);
  assert.equal(result.install.attempted, true);
  assert.equal(result.install.started, true);
  assert.equal(result.install.stateHttpStatus, 200);
  assert.equal(result.install.stateVersion, '1.2.3');
  assert.equal(result.install.runsIsArray, true);
  assert.equal(result.install.runCount, 0);
  assert.equal(result.install.generatedAtIsNumber, true);
  assert.equal(result.install.shapeOk, true);
  assert.equal(result.install.versionMatches, true);

  assert.equal(fixture.fake.events.starts, 1);
  assert.equal(fixture.fake.events.stops, 1);
  const options = fixture.fake.events.options;
  assert.equal(options.cli, cliPath);
  assert.equal(options.profile, 'verify');
  assert.equal(options.tarball, path.resolve(fixture.remote.file));
  assert.ok(options.root.startsWith(path.join(fixture.root, '.tmp', 'release-install')));
  assert.equal(fs.existsSync(options.root), false);
  assert.equal(result.cleanup.sandboxStopped, true);
  assert.equal(result.cleanup.tempDirectoryRemoved, true);
  assert.equal(result.cleanup.error, null);

  const stateRequests = fixture.server.requests.filter((request) => request.url === '/api/boost-teamwork/state');
  assert.equal(stateRequests.length, 1);
  assert.equal(stateRequests[0].headers.cookie, fixture.server.expectedCookie);
  assert.ok(fixture.server.requests.some((request) => request.url.includes(`token=${fixture.server.tokenValue}`)));
  assert.ok(result.checks.some((check) => check.label === 'tarball.content' && check.status === 'pass'));
  assert.ok(result.checks.some((check) => check.label === 'sandbox.state' && check.status === 'pass'));
  assert.ok(result.checks.some((check) => check.label === 'cleanup' && check.status === 'pass'));

  const serialized = JSON.stringify(result);
  for (const forbidden of [fixture.server.tokenValue, 'fixture-cookie-secret', 'dsh_auth', 'set-cookie', 'authorization', 'http://', fixture.server.url]) {
    assert.equal(serialized.includes(forbidden), false, `result leaked ${forbidden}`);
  }
  assert.equal(JSON.stringify(result).includes('fixture-live-token-secret'), false);
});

test('verifier refuses a supplied tarball with different content before creating a sandbox', async (t) => {
  const fixture = await verifiedFixture(t);
  const changedDir = tempDir(t, 'bt-install-changed-');
  const changed = writeTgz(changedDir, 'changed.tgz', packageEntries(fixture.root, { hello: 'different content\n' }));
  let sandboxCalls = 0;
  const result = await verifyRegistryInstall({
    root: fixture.root,
    version: '1.2.3',
    dshCli: 'fake-dsh',
    tarballPath: changed.file,
    packFresh: async () => ({ tarball: fixture.local.file }),
    createSandbox: () => {
      sandboxCalls += 1;
      return fixture.fake.sandbox;
    },
  });
  assert.equal(result.exitCode, EXIT_CODES.contract);
  assert.equal(result.ok, false);
  assert.equal(result.state, 'content-mismatch');
  assert.equal(result.install.attempted, false);
  assert.equal(sandboxCalls, 0);
  assert.equal(result.checks.find((check) => check.label === 'tarball.content').status, 'fail');
  assert.equal(result.cleanup.tempDirectoryRemoved, null);
});

test('verifier rejects structurally invalid tarballs and tarball version mismatches before packing or installing', async (t) => {
  const fixture = await verifiedFixture(t);
  let packCalls = 0;
  let sandboxCalls = 0;
  const baseOptions = {
    root: fixture.root,
    version: '1.2.3',
    dshCli: 'fake-dsh',
    packFresh: async () => {
      packCalls += 1;
      return { tarball: fixture.local.file };
    },
    createSandbox: () => {
      sandboxCalls += 1;
      return fixture.fake.sandbox;
    },
  };

  const deniedDir = tempDir(t, 'bt-install-denied-');
  const denied = writeTgz(deniedDir, 'denied.tgz', packageEntries(fixture.root, {
    extra: [['package/tools/evil.txt', 'not allowed\n']],
  }));
  const structural = await verifyRegistryInstall({ ...baseOptions, tarballPath: denied.file });
  assert.equal(structural.exitCode, EXIT_CODES.contract);
  assert.equal(structural.state, 'tarball-invalid');
  assert.equal(structural.checks.find((check) => check.label === 'tarball.structure').status, 'fail');
  assert.equal(packCalls, 0);
  assert.equal(sandboxCalls, 0);

  const wrongDir = tempDir(t, 'bt-install-wrong-version-');
  const wrongManifest = JSON.stringify({ name: 'fixture-pkg', version: '9.9.9', files: ['lib'] });
  const wrong = writeTgz(wrongDir, 'wrong-version.tgz', packageEntries(fixture.root, { manifestText: wrongManifest }));
  const versionResult = await verifyRegistryInstall({ ...baseOptions, tarballPath: wrong.file });
  assert.equal(versionResult.exitCode, EXIT_CODES.contract);
  assert.equal(versionResult.state, 'version-mismatch');
  assert.equal(versionResult.checks.find((check) => check.label === 'tarball.version').status, 'fail');
  assert.equal(packCalls, 0);
  assert.equal(sandboxCalls, 0);

  const missing = path.join(tempDir(t, 'bt-install-missing-'), 'missing.tgz');
  const missingResult = await verifyRegistryInstall({ ...baseOptions, tarballPath: missing });
  assert.equal(missingResult.exitCode, EXIT_CODES.environment);
  assert.equal(missingResult.state, 'environment-failed');
  assert.equal(missingResult.checks.find((check) => check.label === 'tarball.file').status, 'error');
  assert.equal(packCalls, 0);
  assert.equal(sandboxCalls, 0);
});

test('verifier fails local version, package-name, and host VERSION contract mismatches before touching tarballs', async (t) => {
  const fixture = await verifiedFixture(t);
  let packCalls = 0;
  let sandboxCalls = 0;
  const baseOptions = {
    root: fixture.root,
    dshCli: 'fake-dsh',
    tarballPath: fixture.remote.file,
    packFresh: async () => {
      packCalls += 1;
      return { tarball: fixture.local.file };
    },
    createSandbox: () => {
      sandboxCalls += 1;
      return fixture.fake.sandbox;
    },
  };

  const versionMismatch = await verifyRegistryInstall({ ...baseOptions, version: '2.0.0' });
  assert.equal(versionMismatch.exitCode, EXIT_CODES.contract);
  assert.equal(versionMismatch.state, 'invalid-local');
  assert.equal(versionMismatch.checks.find((check) => check.label === 'version.package').status, 'fail');
  assert.equal(packCalls, 0);
  assert.equal(sandboxCalls, 0);

  const packageMismatch = await verifyRegistryInstall({ ...baseOptions, version: '1.2.3', packageName: 'other-pkg' });
  assert.equal(packageMismatch.exitCode, EXIT_CODES.contract);
  assert.equal(packageMismatch.state, 'invalid-local');
  assert.equal(packageMismatch.checks.find((check) => check.label === 'local.package').status, 'fail');
  assert.equal(packCalls, 0);
  assert.equal(sandboxCalls, 0);

  const driftRoot = makeRepo(t, { version: '1.2.3', hostVersion: '1.2.2' });
  const drift = await verifyRegistryInstall({ ...baseOptions, root: driftRoot, version: '1.2.3' });
  assert.equal(drift.exitCode, EXIT_CODES.contract);
  assert.equal(drift.state, 'invalid-local');
  assert.equal(drift.checks.find((check) => check.label === 'version.host').status, 'fail');
  assert.equal(packCalls, 0);
  assert.equal(sandboxCalls, 0);
});

test('verifier without --tarball downloads the exact registry tarball via safe npm pack argv, verifies integrity/content, and installs it', async (t) => {
  const fixture = await verifiedFixture(t);
  const integrity = `sha512-${createHash('sha512').update(fixture.remote.bytes).digest('base64')}`;
  const registryRequests = [];
  const npmCalls = [];
  let packDestination = null;
  const checkRegistry = async (request) => {
    registryRequests.push(request);
    return {
      state: 'present',
      presence: 'present',
      ok: true,
      exitCode: 0,
      package: 'fixture-pkg',
      version: '1.2.3',
      tarball: {
        state: 'readable',
        bytes: fixture.remote.bytes.length,
        sha256: sha256(fixture.remote.bytes),
        integrity,
      },
    };
  };
  const runNpm = async (args, options) => {
    npmCalls.push({ args, options });
    const destinationIndex = args.indexOf('--pack-destination');
    packDestination = args[destinationIndex + 1];
    fs.writeFileSync(path.join(packDestination, 'fixture-pkg-1.2.3.tgz'), fixture.remote.bytes);
    return { status: 0, stdout: 'fixture-pkg-1.2.3.tgz\n', stderr: '', error: null, timedOut: false };
  };
  const result = await verifyRegistryInstall({
    root: fixture.root,
    version: '1.2.3',
    dshCli: 'fake-dsh',
    npmExecutable: 'fake-npm',
    checkRegistry,
    runNpm,
    packFresh: async () => ({ tarball: fixture.local.file }),
    createSandbox: fixture.fake.factory,
  });

  assert.equal(result.exitCode, EXIT_CODES.verified);
  assert.equal(result.ok, true);
  assert.equal(result.state, 'verified');
  assert.equal(result.tarball.source, 'registry');
  assert.equal(result.tarball.sha256, sha256(fixture.remote.bytes));
  assert.equal(result.tarball.integrity, integrity);
  assert.equal(result.tarball.integrityVerified, true);
  assert.equal(result.install.stateHttpStatus, 200);
  assert.equal(result.cleanup.sandboxStopped, true);
  assert.equal(result.cleanup.tempDirectoryRemoved, true);

  assert.equal(registryRequests.length, 1);
  assert.equal(registryRequests[0].packageName, 'fixture-pkg');
  assert.equal(registryRequests[0].version, '1.2.3');
  assert.equal(npmCalls.length, 1);
  assert.deepEqual(npmCalls[0].args, ['pack', 'fixture-pkg@1.2.3', '--pack-destination', packDestination, '--ignore-scripts']);
  assert.equal(npmCalls[0].options.executable, 'fake-npm');
  assert.equal(npmCalls[0].options.cwd, fixture.root);
  assert.ok(packDestination.startsWith(path.join(fixture.root, '.tmp', 'release-install')));
  assert.equal(fs.existsSync(packDestination), false);
  assert.equal(fixture.fake.events.options.tarball, path.join(packDestination, 'fixture-pkg-1.2.3.tgz'));
  for (const label of ['registry.version', 'tarball.download', 'tarball.integrity', 'tarball.structure', 'tarball.content', 'sandbox.state', 'cleanup']) {
    assert.ok(result.checks.some((check) => check.label === label && check.status === 'pass'), `missing pass check ${label}`);
  }
  const serialized = JSON.stringify(result);
  for (const forbidden of [fixture.server.tokenValue, 'fixture-cookie-secret', 'dsh_auth', 'http://', fixture.server.url]) {
    assert.equal(serialized.includes(forbidden), false, `result leaked ${forbidden}`);
  }
});

test('registry absent, unreadable, and unknown states stop with the documented exit codes and no install', async (t) => {
  const fixture = await verifiedFixture(t);
  let npmCalls = 0;
  let sandboxCalls = 0;
  const baseOptions = {
    root: fixture.root,
    version: '1.2.3',
    dshCli: 'fake-dsh',
    packFresh: async () => ({ tarball: fixture.local.file }),
    runNpm: async () => {
      npmCalls += 1;
      return { status: 0, stdout: '', stderr: '', error: null, timedOut: false };
    },
    createSandbox: () => {
      sandboxCalls += 1;
      return fixture.fake.sandbox;
    },
  };

  const unknown = await verifyRegistryInstall({
    ...baseOptions,
    checkRegistry: async () => ({ state: 'unknown', presence: 'unknown', ok: false, exitCode: 3, code: 'npm-view-failed', message: 'network unavailable' }),
  });
  assert.equal(unknown.exitCode, EXIT_CODES.registryUnknown);
  assert.equal(unknown.state, 'registry-unknown');
  assert.equal(unknown.checks.find((check) => check.label === 'registry.version').status, 'error');
  assert.equal(unknown.cleanup.tempDirectoryRemoved, null);

  const absent = await verifyRegistryInstall({
    ...baseOptions,
    checkRegistry: async () => ({ state: 'absent', presence: 'absent', ok: true, exitCode: 0, code: 'version-not-found', message: 'registry reports fixture-pkg@1.2.3 as absent (E404)' }),
  });
  assert.equal(absent.exitCode, EXIT_CODES.contract);
  assert.equal(absent.state, 'registry-absent');
  assert.equal(absent.checks.find((check) => check.label === 'registry.version').status, 'fail');

  const unreadable = await verifyRegistryInstall({
    ...baseOptions,
    checkRegistry: async () => ({ state: 'unreadable', presence: 'present', ok: false, exitCode: 1, code: 'tarball-unreadable', message: 'registry tarball returned HTTP 404' }),
  });
  assert.equal(unreadable.exitCode, EXIT_CODES.contract);
  assert.equal(unreadable.state, 'tarball-unreadable');
  assert.equal(unreadable.checks.find((check) => check.label === 'tarball.download').status, 'fail');
  assert.equal(npmCalls, 0);
  assert.equal(sandboxCalls, 0);
});

test('npm pack failures and downloaded tarball mismatch or integrity mismatch stop before install and redact diagnostics', async (t) => {
  const fixture = await verifiedFixture(t);
  let sandboxCalls = 0;
  const baseOptions = {
    root: fixture.root,
    version: '1.2.3',
    dshCli: 'fake-dsh',
    packFresh: async () => ({ tarball: fixture.local.file }),
    createSandbox: () => {
      sandboxCalls += 1;
      return fixture.fake.sandbox;
    },
  };
  const presentRegistry = async () => ({
    state: 'present',
    presence: 'present',
    ok: true,
    exitCode: 0,
    package: 'fixture-pkg',
    version: '1.2.3',
    tarball: {
      state: 'readable',
      bytes: fixture.remote.bytes.length,
      sha256: sha256(fixture.remote.bytes),
      integrity: `sha512-${createHash('sha512').update(fixture.remote.bytes).digest('base64')}`,
    },
  });

  const packError = await verifyRegistryInstall({
    ...baseOptions,
    checkRegistry: presentRegistry,
    runNpm: async () => ({
      status: 1,
      stdout: '',
      stderr: 'npm error code ENOTFOUND request to https://user:supersecret@registry.example/pkg?token=supersecret failed',
      error: null,
      timedOut: false,
    }),
  });
  assert.equal(packError.exitCode, EXIT_CODES.environment);
  assert.equal(packError.state, 'environment-failed');
  assert.equal(packError.checks.find((check) => check.label === 'tarball.download').status, 'error');
  assert.equal(packError.cleanup.tempDirectoryRemoved, true);
  assert.equal(JSON.stringify(packError).includes('supersecret'), false);
  assert.equal(JSON.stringify(packError).includes('registry.example'), false);

  const changedBytes = gzipSync(buildTar(packageEntries(fixture.root, { hello: 'other bytes\n' }), { mtime: 42 }));
  const mismatch = await verifyRegistryInstall({
    ...baseOptions,
    checkRegistry: presentRegistry,
    runNpm: async (args) => {
      const destination = args[args.indexOf('--pack-destination') + 1];
      fs.writeFileSync(path.join(destination, 'fixture-pkg-1.2.3.tgz'), changedBytes);
      return { status: 0, stdout: '', stderr: '', error: null, timedOut: false };
    },
  });
  assert.equal(mismatch.exitCode, EXIT_CODES.contract);
  assert.equal(mismatch.state, 'content-mismatch');
  assert.equal(mismatch.checks.find((check) => check.label === 'tarball.download').status, 'fail');
  assert.equal(mismatch.cleanup.tempDirectoryRemoved, true);

  const integrityMismatch = await verifyRegistryInstall({
    ...baseOptions,
    checkRegistry: async () => ({
      ...(await presentRegistry()),
      tarball: {
        state: 'readable',
        bytes: fixture.remote.bytes.length,
        sha256: sha256(fixture.remote.bytes),
        integrity: `sha512-${createHash('sha512').update('different bytes').digest('base64')}`,
      },
    }),
    runNpm: async (args) => {
      const destination = args[args.indexOf('--pack-destination') + 1];
      fs.writeFileSync(path.join(destination, 'fixture-pkg-1.2.3.tgz'), fixture.remote.bytes);
      return { status: 0, stdout: '', stderr: '', error: null, timedOut: false };
    },
  });
  assert.equal(integrityMismatch.exitCode, EXIT_CODES.contract);
  assert.equal(integrityMismatch.state, 'integrity-mismatch');
  assert.equal(integrityMismatch.tarball.integrityVerified, false);
  assert.equal(integrityMismatch.cleanup.tempDirectoryRemoved, true);
  assert.equal(sandboxCalls, 0);
});

test('sandbox start failures map missing tooling to exit 2, install failures to exit 1, and still stop/clean up', async (t) => {
  const cliError = await verifiedFixture(t, { sandboxOptions: { startError: new Error('DSH CLI not found on PATH') } });
  const cliResult = await verifyRegistryInstall({
    root: cliError.root,
    version: '1.2.3',
    dshCli: 'missing-dsh',
    tarballPath: cliError.remote.file,
    packFresh: async () => ({ tarball: cliError.local.file }),
    createSandbox: cliError.fake.factory,
  });
  assert.equal(cliResult.exitCode, EXIT_CODES.environment);
  assert.equal(cliResult.state, 'environment-failed');
  assert.equal(cliResult.checks.find((check) => check.label === 'sandbox.start').status, 'error');
  assert.equal(cliError.fake.events.stops, 1);
  assert.equal(cliResult.cleanup.sandboxStopped, true);
  assert.equal(cliResult.cleanup.tempDirectoryRemoved, true);

  const installError = await verifiedFixture(t, { sandboxOptions: { startError: new Error('DSH plugin install exited with code 1') } });
  const installResult = await verifyRegistryInstall({
    root: installError.root,
    version: '1.2.3',
    dshCli: 'fake-dsh',
    tarballPath: installError.remote.file,
    packFresh: async () => ({ tarball: installError.local.file }),
    createSandbox: installError.fake.factory,
  });
  assert.equal(installResult.exitCode, EXIT_CODES.contract);
  assert.equal(installResult.state, 'install-failed');
  assert.equal(installResult.checks.find((check) => check.label === 'sandbox.start').status, 'fail');
  assert.equal(installError.fake.events.stops, 1);
  assert.equal(installResult.cleanup.tempDirectoryRemoved, true);
});

test('state API HTTP, JSON, shape, and version failures exit 1, never verify, and still stop/clean up', async (t) => {
  const cases = [
    {
      name: 'http 500',
      serverOptions: { stateStatus: 500 },
      expectedCode: 'state-http-status',
      shapeOk: false,
    },
    {
      name: 'malformed state object',
      serverOptions: { state: { version: '1.2.3', generatedAt: 1 } },
      expectedCode: 'state-shape-invalid',
      shapeOk: false,
    },
    {
      name: 'malformed JSON body',
      serverOptions: { rawStateBody: 'not json' },
      expectedCode: 'state-malformed',
      shapeOk: false,
    },
    {
      name: 'wrong plugin version',
      serverOptions: { state: { version: '0.0.1', generatedAt: 1, runs: [] } },
      expectedCode: 'state-version-mismatch',
      shapeOk: false,
    },
    {
      name: 'token URL auth failure',
      serverOptions: { tokenStatus: 500 },
      expectedCode: 'auth-http-status',
      shapeOk: false,
    },
  ];
  for (const testCase of cases) {
    const fixture = await verifiedFixture(t, { serverOptions: testCase.serverOptions });
    const result = await verifyRegistryInstall({
      root: fixture.root,
      version: '1.2.3',
      dshCli: 'fake-dsh',
      tarballPath: fixture.remote.file,
      packFresh: async () => ({ tarball: fixture.local.file }),
      createSandbox: fixture.fake.factory,
    });
    assert.equal(result.exitCode, EXIT_CODES.contract, testCase.name);
    assert.equal(result.ok, false, testCase.name);
    assert.equal(result.state, 'state-check-failed', testCase.name);
    assert.equal(result.install.shapeOk, testCase.shapeOk, testCase.name);
    assert.equal(fixture.fake.events.starts, 1, testCase.name);
    assert.equal(fixture.fake.events.stops, 1, testCase.name);
    assert.equal(result.cleanup.sandboxStopped, true, testCase.name);
    assert.equal(result.cleanup.tempDirectoryRemoved, true, testCase.name);
    const failed = result.checks.find((check) => (check.label === 'sandbox.state' || check.label === 'sandbox.auth')
      && (check.status === 'fail' || check.status === 'error'));
    assert.equal(failed.code, testCase.expectedCode, testCase.name);
    const serialized = JSON.stringify(result);
    for (const forbidden of [fixture.server.tokenValue, 'fixture-cookie-secret', 'dsh_auth', 'set-cookie', 'authorization', 'http://']) {
      assert.equal(serialized.includes(forbidden), false, `${testCase.name} leaked ${forbidden}`);
    }
  }
});

test('cleanup failure after a verified state is reported as exit 2 and is redacted', async (t) => {
  const fixture = await verifiedFixture(t, {
    sandboxOptions: { stopError: new Error('stop failed at http://user:stop-secret@127.0.0.1:1/?token=stop-secret') },
  });
  const result = await verifyRegistryInstall({
    root: fixture.root,
    version: '1.2.3',
    dshCli: 'fake-dsh',
    tarballPath: fixture.remote.file,
    packFresh: async () => ({ tarball: fixture.local.file }),
    createSandbox: fixture.fake.factory,
  });
  assert.equal(result.exitCode, EXIT_CODES.environment);
  assert.equal(result.state, 'cleanup-failed');
  assert.equal(result.ok, false);
  assert.equal(result.cleanup.sandboxStopped, false);
  assert.equal(result.cleanup.tempDirectoryRemoved, true);
  assert.match(result.cleanup.error, /stop failed/);
  assert.equal(JSON.stringify(result).includes('stop-secret'), false);
  assert.equal(JSON.stringify(result).includes('http://'), false);
});

test('missing DSH CLI and invalid arguments fail with exit 2 before registry or install work', async (t) => {
  const fixture = await verifiedFixture(t);
  const saved = process.env.DSH_CLI;
  delete process.env.DSH_CLI;
  let registryCalls = 0;
  let sandboxCalls = 0;
  try {
    const missingCli = await verifyRegistryInstall({
      root: fixture.root,
      version: '1.2.3',
      tarballPath: fixture.remote.file,
      checkRegistry: async () => {
        registryCalls += 1;
        return { state: 'absent' };
      },
      createSandbox: () => {
        sandboxCalls += 1;
        return fixture.fake.sandbox;
      },
    });
    assert.equal(missingCli.exitCode, EXIT_CODES.environment);
    assert.equal(missingCli.state, 'environment-failed');
    assert.equal(missingCli.checks.find((check) => check.label === 'sandbox.cli').status, 'error');
    assert.equal(registryCalls, 0);
    assert.equal(sandboxCalls, 0);
    assert.equal(missingCli.cleanup.tempDirectoryRemoved, null);

    const badVersion = await verifyRegistryInstall({
      root: fixture.root,
      version: 'not-semver',
      dshCli: 'fake-dsh',
      tarballPath: fixture.remote.file,
    });
    assert.equal(badVersion.exitCode, EXIT_CODES.environment);
    assert.equal(badVersion.state, 'environment-failed');
    assert.equal(badVersion.checks.find((check) => check.label === 'arguments.version').status, 'error');
    assert.equal(sandboxCalls, 0);
  } finally {
    if (saved === undefined) delete process.env.DSH_CLI;
    else process.env.DSH_CLI = saved;
  }
});

test('CLI supports help, structured JSON, text output, --dsh-cli, and DSH_CLI fallback without leaking secrets', async (t) => {
  const fixture = await verifiedFixture(t);
  const cliPath = path.join(fixture.root, 'fake-dsh-cli');
  const dependencies = {
    root: fixture.root,
    packFresh: async () => ({ tarball: fixture.local.file }),
    createSandbox: fixture.fake.factory,
  };

  const help = await runMain(installMain, ['--help'], dependencies);
  assert.equal(help.exitCode, 0);
  assert.match(help.stdout, /Usage: node tools\/release\/verify-registry-install\.mjs/);
  assert.match(help.stdout, /Exit codes: 0 verified installed/);

  const usage = await runMain(installMain, ['--version', 'not-semver'], dependencies);
  assert.equal(usage.exitCode, 2);
  assert.match(usage.stderr, /--version must be a plain SemVer version/);

  const json = await runMain(installMain, ['--json', '--version', '1.2.3', '--dsh-cli', cliPath, '--tarball', fixture.remote.file], dependencies);
  assert.equal(json.exitCode, 0, json.stderr);
  assert.equal(json.stderr, '');
  const parsed = JSON.parse(json.stdout);
  assert.equal(parsed.state, 'verified');
  assert.equal(parsed.ok, true);
  assert.equal(fixture.fake.events.options.cli, cliPath);
  for (const forbidden of [fixture.server.tokenValue, 'fixture-cookie-secret', 'dsh_auth', 'http://']) {
    assert.equal(json.stdout.includes(forbidden), false, `CLI leaked ${forbidden}`);
    assert.equal(json.stderr.includes(forbidden), false, `CLI stderr leaked ${forbidden}`);
  }

  const textFixture = await verifiedFixture(t);
  const text = await runMain(installMain, ['--version', '1.2.3', '--dsh-cli', cliPath, '--tarball', textFixture.remote.file], {
    root: textFixture.root,
    packFresh: async () => ({ tarball: textFixture.local.file }),
    createSandbox: textFixture.fake.factory,
  });
  assert.equal(text.exitCode, 0, text.stderr);
  assert.match(text.stdout, /verify-registry-install: verified fixture-pkg@1\.2\.3/);
  assert.match(text.stdout, /\[PASS\] sandbox\.state/);
  assert.doesNotMatch(text.stdout, /fixture-live-token-secret|fixture-cookie-secret|dsh_auth|http:\/\//);

  const envFixture = await verifiedFixture(t);
  const saved = process.env.DSH_CLI;
  process.env.DSH_CLI = cliPath;
  try {
    const envResult = await runMain(installMain, ['--json', '--version', '1.2.3', '--tarball', envFixture.remote.file], {
      root: envFixture.root,
      packFresh: async () => ({ tarball: envFixture.local.file }),
      createSandbox: envFixture.fake.factory,
    });
    assert.equal(envResult.exitCode, 0, envResult.stderr);
    assert.equal(envFixture.fake.events.options.cli, cliPath);
  } finally {
    if (saved === undefined) delete process.env.DSH_CLI;
    else process.env.DSH_CLI = saved;
  }

  const packageMismatch = await runMain(installMain, ['--json', '--version', '1.2.3', '--package', 'other-pkg', '--dsh-cli', cliPath, '--tarball', fixture.remote.file], dependencies);
  assert.equal(packageMismatch.exitCode, 1);
  const mismatchJson = JSON.parse(packageMismatch.stdout);
  assert.equal(mismatchJson.state, 'invalid-local');
  assert.match(formatResult(mismatchJson), /verify-registry-install: invalid-local/);
});

async function runMain(mainFunction, argv, dependencies = {}) {
  let stdout = '';
  let stderr = '';
  const io = {
    stdout: { write(chunk) { stdout += chunk; } },
    stderr: { write(chunk) { stderr += chunk; } },
  };
  const exitCode = await mainFunction(argv, io, dependencies);
  return { exitCode, stdout, stderr };
}

function createFakeCli(baseDir, version) {
  const dir = path.join(baseDir, 'fake-dsh-bin');
  fs.mkdirSync(dir, { recursive: true });
  const js = path.join(dir, 'fake-cli.mjs');
  const source = [
    "import fs from 'node:fs';",
    "import path from 'node:path';",
    "import http from 'node:http';",
    "import { randomInt } from 'node:crypto';",
    '',
    'const argv = process.argv.slice(2);',
    `const STATE_VERSION = ${JSON.stringify(version)};`,
    "if (argv.includes('--dump-config')) {",
    "  process.stdout.write('# fake dump config\\n[]\\n');",
    '  process.exit(0);',
    '}',
    "if (argv[0] === 'plugin') {",
    '  if (!process.env.DSH_HOME) {',
    "    process.stderr.write('fake dsh: DSH_HOME is required\\n');",
    '    process.exit(4);',
    '  }',
    "  const profileIndex = argv.indexOf('--profile');",
    "  const profile = profileIndex >= 0 ? argv[profileIndex + 1] : 'web';",
    "  const addIndex = argv.indexOf('add');",
    "  const tarball = addIndex >= 0 ? argv[addIndex + 1] : '';",
    '  if (!tarball || !fs.existsSync(tarball)) {',
    "    process.stderr.write('fake dsh: tarball missing: ' + tarball + '\\n');",
    '    process.exit(5);',
    '  }',
    '  if (process.env.FAKE_DSH_RECORD) {',
    "    fs.writeFileSync(process.env.FAKE_DSH_RECORD, JSON.stringify({ argv, tarball, dshHome: process.env.DSH_HOME || null }), 'utf8');",
    '  }',
    "  const profileDir = path.join(process.env.DSH_HOME, 'profiles', profile);",
    '  fs.mkdirSync(profileDir, { recursive: true });',
    "  fs.writeFileSync(path.join(profileDir, 'package.json'), JSON.stringify({",
    '    name: `dsh-profile-${profile}`,',
    '    private: true,',
    "    dependencies: { 'dsh-boost-teamwork': `file:${tarball}` },",
    "    dsh: { profile: { bundles: ['@deepseek-ai/dsh-web-app', 'dsh-boost-teamwork'] } },",
    '  }, null, 2));',
    "  process.stdout.write('fake dsh plugin add ok: ' + profile + '\\n');",
    '  process.exit(0);',
    '}',
    "const server = http.createServer((req, res) => {",
    "  const pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;",
    "  if (pathname === '/') {",
    "    if ((req.headers.cookie || '').includes('dsh_auth=')) {",
    "      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });",
    "      res.end('<!doctype html><title>fake dsh</title>');",
    '      return;',
    '    }',
    "    const cookie = `dsh_auth=FAKE_COOKIE_${process.pid}; HttpOnly; Path=/; SameSite=Lax`;",
    "    res.writeHead(303, { 'set-cookie': cookie, location: '/' });",
    '    res.end();',
    '    return;',
    '  }',
    "  if (pathname === '/api/boost-teamwork/state') {",
    "    if (!(req.headers.cookie || '').includes('dsh_auth=')) {",
    "      res.writeHead(401, { 'content-type': 'application/json' });",
    "      res.end(JSON.stringify({ error: 'unauthorized' }));",
    '      return;',
    '    }',
    "    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });",
    '    res.end(JSON.stringify({ version: STATE_VERSION, generatedAt: Date.now(), runs: [] }));',
    '    return;',
    '  }',
    '  res.writeHead(404);',
    '  res.end();',
    '});',
    'const listen = (attempt) => {',
    "  const port = 30000 + randomInt(0, 15000);",
    '  const onError = (error) => {',
    "    if (error?.code === 'EADDRINUSE' && attempt < 20) {",
    "      server.off('listening', onListening);",
    '      listen(attempt + 1);',
    '      return;',
    '    }',
    '    throw error;',
    '  };',
    '  const onListening = () => {',
    "    server.off('error', onError);",
    '    process.stdout.write(`dsh web: http://127.0.0.1:${port}/?token=FAKE_SANDBOX_TOKEN_${process.pid}\\n`);',
    '  };',
    "  server.once('error', onError);",
    "  server.once('listening', onListening);",
    "  server.listen(port, '127.0.0.1');",
    '};',
    'listen(0);',
    '',
  ].join('\n');
  fs.writeFileSync(js, source, 'utf8');
  if (process.platform === 'win32') {
    const cmd = path.join(dir, 'dsh.cmd');
    fs.writeFileSync(cmd, `@echo off\r\nsetlocal DisableDelayedExpansion\r\n"${process.execPath}" "${js}" %*\r\nexit /b %errorlevel%\r\n`, 'utf8');
    return cmd;
  }
  const sh = path.join(dir, 'dsh');
  fs.writeFileSync(sh, `#!/bin/sh\nexec "${process.execPath}" "${js}" "$@"\n`, 'utf8');
  fs.chmodSync(sh, 0o755);
  return sh;
}

function copyPackInputs(repo, t) {
  const manifest = JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8'));
  const copyRoot = tempDir(t, 'bt-install-pack-root-');
  fs.copyFileSync(path.join(repo, 'package.json'), path.join(copyRoot, 'package.json'));
  for (const entry of manifest.files) {
    const source = path.join(repo, ...entry.split('/'));
    const destination = path.join(copyRoot, ...entry.split('/'));
    if (entry.includes('*')) {
      const directory = path.dirname(source);
      const segment = path.basename(source);
      if (!fs.existsSync(directory)) continue;
      const pattern = new RegExp(`^${segment.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*')}$`);
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      for (const name of fs.readdirSync(directory)) {
        if (pattern.test(name)) fs.copyFileSync(path.join(directory, name), path.join(path.dirname(destination), name));
      }
      continue;
    }
    if (!fs.existsSync(source)) continue;
    if (fs.statSync(source).isDirectory()) {
      fs.cpSync(source, destination, { recursive: true });
    } else {
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      fs.copyFileSync(source, destination);
    }
  }
  return copyRoot;
}

test('real createSandbox path installs a supplied tarball with an explicit fake DSH CLI and verifies state', async (t) => {
  const manifest = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  // Pack from an isolated copy of the shipped inputs so this test cannot race
  // other pack tests that clean their own .tmp/pack-verify directories.
  const copyRoot = copyPackInputs(repoRoot, t);
  const packed = packFresh({ root: copyRoot });
  const cliBase = tempDir(t, 'bt-install-fake-dsh-');
  const fakeCli = createFakeCli(cliBase, manifest.version);
  const recordFile = path.join(cliBase, 'record.json');
  const savedRecord = process.env.FAKE_DSH_RECORD;
  process.env.FAKE_DSH_RECORD = recordFile;
  try {
    const result = await verifyRegistryInstall({
      root: repoRoot,
      version: manifest.version,
      packageName: manifest.name,
      dshCli: fakeCli,
      tarballPath: packed.tarball,
      packFresh: async () => ({ tarball: packed.tarball }),
    });
    assert.equal(result.exitCode, EXIT_CODES.verified, JSON.stringify(result.failures));
    assert.equal(result.ok, true);
    assert.equal(result.state, 'verified');
    assert.equal(result.tarball.source, 'file');
    assert.equal(result.tarball.sha256, sha256(fs.readFileSync(packed.tarball)));
    assert.equal(result.install.attempted, true);
    assert.equal(result.install.started, true);
    assert.equal(result.install.stateHttpStatus, 200);
    assert.equal(result.install.stateVersion, manifest.version);
    assert.equal(result.install.shapeOk, true);
    assert.equal(result.cleanup.sandboxStopped, true);
    assert.equal(result.cleanup.tempDirectoryRemoved, true);
    assert.equal(result.cleanup.error, null);
    const record = JSON.parse(fs.readFileSync(recordFile, 'utf8'));
    assert.equal(record.tarball, path.resolve(packed.tarball));
    assert.ok(record.argv.includes('plugin'));
    assert.ok(record.argv.includes('add'));
    assert.ok(record.dshHome !== null);
    const serialized = JSON.stringify(result);
    for (const forbidden of ['FAKE_SANDBOX_TOKEN_', 'FAKE_COOKIE_', 'dsh_auth', 'set-cookie', 'authorization', 'http://']) {
      assert.equal(serialized.includes(forbidden), false, `real sandbox result leaked ${forbidden}`);
    }
  } finally {
    if (savedRecord === undefined) delete process.env.FAKE_DSH_RECORD;
    else process.env.FAKE_DSH_RECORD = savedRecord;
  }
});
