#!/usr/bin/env node
// Post-publish isolated install verifier.
//
// Without --tarball: re-check the exact package@version in the registry, ask
// npm pack (argv array, Windows .cmd shim aware) to download that exact tarball
// into a unique .tmp/release-install/run-* directory, validate it structurally
// and against the checked-out package, then install it into a fresh isolated
// DSH sandbox and verify the live plugin state API over loopback.
//
// With --tarball: skip the registry query and validate/compare the supplied file
// before installing it. Metadata alone is never treated as success.
//
// Exit codes:
//   0 verified installed (sandbox started, state API returned HTTP 200 with
//     valid plugin state and the expected version, cleanup completed)
//   1 content/version/product/install/state check failure
//   2 missing tooling/DSH/fetch or other environment failure
//   3 registry state unknown (existing checkRegistry semantics; only without --tarball)
//
// Never writes the live token URL, cookies, or headers to stdout, stderr, or
// the structured result, and never touches the primary DSH profile.
import { gunzipSync } from 'node:zlib';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { canonicalPath, isSameOrInside } from '../lib/dsh-home-guard.mjs';
import { isMain } from '../lib/entry.mjs';
import { PackError, packFresh as defaultPackFresh } from '../lib/pack.mjs';
import { repoRoot } from '../lib/paths.mjs';
import { sha256Hex } from '../lib/tar.mjs';
import { verifyTarball as defaultVerifyTarball } from '../pack/verify-pack.mjs';
import { createSandbox as defaultCreateSandbox } from '../verify/sandbox.mjs';
import { redactSecrets, truncateText } from './diagnostics.mjs';
import { runNpm as defaultRunNpm } from './npm.mjs';
import { checkRegistry as defaultCheckRegistry, isValidPackageName } from './registry.mjs';
import { isValidVersion } from './semver.mjs';
import {
  canonicalPackageJsonEntry,
  compareTarballContents,
  verifyIntegrity,
  verifyTarballBuffer,
} from './tarball.mjs';
import { checkVersionIdentity } from './version.mjs';

export const EXIT_CODES = Object.freeze({
  verified: 0,
  contract: 1,
  environment: 2,
  registryUnknown: 3,
});

const DEFAULT_HTTP_TIMEOUT_MS = 10_000;
const DEFAULT_PACK_TIMEOUT_MS = 120_000;
const MAX_UNCOMPRESSED_BYTES = 256 * 1024 * 1024;

export const USAGE = [
  'Usage: node tools/release/verify-registry-install.mjs [options]',
  '  --version <X.Y.Z>    exact version to verify (default: package.json version)',
  '  --package <name>     package name (default: package.json name)',
  '  --dsh-cli <path>     explicit DSH CLI path (default: DSH_CLI environment variable)',
  '  --tarball <path>     already-downloaded tarball; validate it and skip the registry download',
  '  --json               print one JSON result object to stdout',
  '  --help, -h           show this help',
  '',
  'Exit codes: 0 verified installed, 1 content/version/product check failure,',
  '2 missing tooling/DSH/environment failure, 3 registry state unknown.',
  'The verifier installs into an isolated profile under .tmp/release-install/ and',
  'removes that temporary directory after stopping the sandbox.',
].join('\n');

class CliUsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CliUsageError';
  }
}

function parseCli(argv) {
  const options = { json: false, help: false };
  const valueFlags = new Map([
    ['version', 'version'],
    ['package', 'packageName'],
    ['dsh-cli', 'dshCli'],
    ['tarball', 'tarballPath'],
  ]);
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === '--help' || token === '-h') {
      options.help = true;
      continue;
    }
    if (!token.startsWith('--')) throw new CliUsageError(`unknown argument: ${token}`);
    const equals = token.indexOf('=');
    const name = equals === -1 ? token.slice(2) : token.slice(2, equals);
    if (name === 'json') {
      if (equals !== -1) throw new CliUsageError('--json does not take a value');
      if (options.json) throw new CliUsageError('--json may only be given once');
      options.json = true;
      continue;
    }
    if (!valueFlags.has(name)) throw new CliUsageError(`unknown argument: ${token}`);
    let value;
    if (equals !== -1) {
      value = token.slice(equals + 1);
    } else {
      value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) throw new CliUsageError(`--${name} requires a value`);
      index += 1;
    }
    if (value === '') throw new CliUsageError(`--${name} requires a value`);
    const key = valueFlags.get(name);
    if (options[key] !== undefined) throw new CliUsageError(`--${name} may only be given once`);
    options[key] = value;
  }
  return options;
}

function readCString(buffer) {
  const end = buffer.indexOf(0);
  return (end === -1 ? buffer : buffer.subarray(0, end)).toString('utf8');
}

function parseTarSizeField(field) {
  const text = field.toString('ascii').replace(/\0.*$/s, '').trim();
  if (!/^[0-7]+$/.test(text)) return null;
  const value = Number.parseInt(text, 8);
  return Number.isSafeInteger(value) ? value : null;
}

// Focused package.json lookup from a gzipped tar buffer. The existing tar
// reader (verifyTarballBuffer) remains authoritative for archive safety and
// the file list; this only supplies package.json bytes for canonicalization.
function extractPackageJsonFromGzip(gzipBuffer) {
  if (!Buffer.isBuffer(gzipBuffer)) return null;
  let tarBuffer;
  try {
    tarBuffer = gunzipSync(gzipBuffer, { maxOutputLength: MAX_UNCOMPRESSED_BYTES });
  } catch {
    return null;
  }
  let offset = 0;
  while (offset + 512 <= tarBuffer.length) {
    const header = tarBuffer.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const size = parseTarSizeField(header.subarray(124, 136));
    if (size === null) return null;
    const dataStart = offset + 512;
    if (dataStart + size > tarBuffer.length) return null;
    const type = String.fromCharCode(header[156] || 48);
    const rawName = readCString(header.subarray(0, 100));
    const isUstar = header.subarray(257, 262).toString('latin1') === 'ustar' && header[262] === 0;
    const prefix = isUstar ? readCString(header.subarray(345, 500)) : '';
    const fullName = prefix === '' ? rawName : `${prefix}/${rawName}`;
    let normalized = fullName.replace(/\\/g, '/').replace(/^\.\//, '');
    while (normalized.startsWith('/')) normalized = normalized.slice(1);
    const relative = normalized.startsWith('package/') ? normalized.slice('package/'.length) : normalized;
    if ((type === '0' || type === '7') && relative === 'package.json') {
      return Buffer.from(tarBuffer.subarray(dataStart, dataStart + size));
    }
    offset = dataStart + Math.ceil(size / 512) * 512;
  }
  return null;
}

function isLoopbackHost(hostname) {
  return hostname === '127.0.0.1' || hostname === '::1' || hostname === '[::1]';
}

function isPackEnvironmentFailure(error) {
  return error instanceof PackError
    ? error.code === 'pnpm-not-found' || error.code === 'pnpm-spawn-failed'
    : error?.code === 'ETIMEDOUT';
}

function isSandboxToolingFailure(error) {
  const text = `${error?.code ?? ''} ${error?.message ?? ''}`;
  return /DSH CLI|cli not found|not found on PATH|ENOENT|EACCES|spawn .*fail|Cannot find module/i.test(text);
}

function safeMessage(error, secrets, max = 600) {
  const raw = error === null || error === undefined ? '' : (error.message ?? String(error));
  return truncateText(redactSecrets(raw, secrets), max);
}

function summarizeViolations(violations) {
  const list = Array.isArray(violations) ? violations : [];
  const sample = list.slice(0, 4).map((violation) => {
    const where = violation?.path === null || violation?.path === undefined ? '(archive)' : violation.path;
    return `${violation?.code ?? 'violation'} ${where}: ${violation?.message ?? ''}`;
  }).join('; ');
  return `${list.length} violation(s)${sample === '' ? '' : `: ${sample}`}`;
}

function summarizeDifferences(differences) {
  const list = Array.isArray(differences) ? differences : [];
  const sample = list.slice(0, 6).map((difference) => `${difference.kind} ${difference.path}`).join('; ');
  return `${list.length} difference(s)${sample === '' ? '' : `: ${sample}`}`;
}

function refreshFailures(result) {
  result.failures = result.checks
    .filter((check) => check.status === 'fail' || check.status === 'error')
    .map((check) => ({
      label: check.label,
      status: check.status,
      code: check.code ?? null,
      message: check.message,
    }));
}

function redactDeep(value, secrets) {
  if (typeof value === 'string') return redactSecrets(value, secrets);
  if (Array.isArray(value)) return value.map((item) => redactDeep(item, secrets));
  if (value !== null && typeof value === 'object') {
    const result = {};
    for (const [key, entry] of Object.entries(value)) result[key] = redactDeep(entry, secrets);
    return result;
  }
  return value;
}

function validatePluginState(state, expectedVersion) {
  if (state === null || typeof state !== 'object' || Array.isArray(state)) {
    return { ok: false, code: 'state-shape-invalid', message: 'state API response is not a JSON object' };
  }
  if (typeof state.version !== 'string' || state.version === '') {
    return { ok: false, code: 'state-shape-invalid', message: 'state API response has no version string' };
  }
  if (state.version !== expectedVersion) {
    return {
      ok: false,
      code: 'state-version-mismatch',
      message: `state API reported plugin version ${JSON.stringify(truncateText(state.version, 80))} instead of ${JSON.stringify(expectedVersion)}`,
    };
  }
  if (!Array.isArray(state.runs)) {
    return { ok: false, code: 'state-shape-invalid', message: 'state API response has no runs array' };
  }
  if (typeof state.generatedAt !== 'number' || !Number.isFinite(state.generatedAt)) {
    return { ok: false, code: 'state-shape-invalid', message: 'state API response has no numeric generatedAt' };
  }
  return { ok: true, code: null, message: '' };
}

/**
 * Verify an installed registry/file tarball in a fresh isolated DSH sandbox.
 *
 * All external seams are injectable for tests:
 * { root, packageName, version, dshCli, tarballPath, secrets, checkRegistry,
 *   runNpm, npmExecutable, packFresh, verifyLocal, verifyTarball,
 *   createSandbox, sandboxOptions, fetch, fetchImpl, httpTimeoutMs,
 *   packTimeoutMs, maxTarballBytes, viewTimeoutMs, tarballTimeoutMs,
 *   npmRunner, download }.
 */
export async function verifyRegistryInstall(options = {}) {
  const root = resolve(options.root ?? repoRoot);
  const secrets = Array.isArray(options.secrets) ? options.secrets.filter((value) => typeof value === 'string') : [];
  const checks = [];
  const addCheck = (label, status, message, extra = {}) => {
    checks.push({
      label,
      status,
      message: truncateText(redactSecrets(message, secrets), 1000),
      ...extra,
    });
  };
  const result = {
    schemaVersion: 1,
    ok: false,
    exitCode: EXIT_CODES.environment,
    state: 'environment-failed',
    package: options.packageName ?? null,
    version: options.version ?? null,
    tarball: {
      source: options.tarballPath === undefined ? 'registry' : 'file',
      file: options.tarballPath === undefined ? null : basename(resolve(options.tarballPath)),
      bytes: null,
      sha256: null,
      integrity: null,
      integrityVerified: null,
      contentDigest: null,
      localContentDigest: null,
    },
    install: {
      attempted: false,
      started: false,
      profile: 'verify',
      stateHttpStatus: null,
      stateVersion: null,
      runsIsArray: null,
      runCount: null,
      generatedAtIsNumber: null,
      shapeOk: false,
      versionMatches: false,
    },
    cleanup: { sandboxStopped: null, tempDirectoryRemoved: null, error: null },
    checks,
    failures: [],
    message: '',
  };
  const finish = (exitCode, state, message) => {
    result.exitCode = exitCode;
    result.state = state;
    result.ok = exitCode === 0;
    result.message = truncateText(redactSecrets(message, secrets), 1000);
    refreshFailures(result);
    return result;
  };

  let sandbox = null;
  let workDir = null;

  try {
    let manifest = null;
    let manifestError = null;
    let hostSource = null;
    let hostError = null;
    try {
      manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    } catch (error) {
      manifestError = safeMessage(error, secrets, 300);
    }
    try {
      hostSource = readFileSync(join(root, 'src', 'host', 'index.js'), 'utf8');
    } catch (error) {
      hostError = safeMessage(error, secrets, 300);
    }

    const localName = manifest !== null && typeof manifest === 'object' && typeof manifest.name === 'string' ? manifest.name : null;
    const localVersion = manifest !== null && typeof manifest === 'object' && typeof manifest.version === 'string' ? manifest.version : null;
    const packageName = options.packageName ?? localName;
    const version = options.version ?? localVersion;
    result.package = packageName ?? null;
    result.version = version ?? null;

    // Argument syntax and required tooling fail as environment/invocation errors.
    if (options.packageName !== undefined && !isValidPackageName(options.packageName)) {
      addCheck('arguments.package', 'error', 'package name is not a valid npm package name', { code: 'invalid-package-name' });
      return finish(EXIT_CODES.environment, 'environment-failed', 'invalid package name argument');
    }
    if (options.version !== undefined && !isValidVersion(options.version)) {
      addCheck('arguments.version', 'error', 'version must be a plain SemVer version (X.Y.Z or X.Y.Z-prerelease)', { code: 'invalid-version' });
      return finish(EXIT_CODES.environment, 'environment-failed', 'invalid version argument');
    }
    if (options.tarballPath !== undefined && (typeof options.tarballPath !== 'string' || options.tarballPath.trim() === '')) {
      addCheck('arguments.tarball', 'error', '--tarball requires a file path', { code: 'invalid-tarball-argument' });
      return finish(EXIT_CODES.environment, 'environment-failed', 'invalid tarball argument');
    }
    const dshCli = typeof options.dshCli === 'string' && options.dshCli.trim() !== '' ? options.dshCli : null;
    if (dshCli === null) {
      addCheck('sandbox.cli', 'error', 'an explicit DSH CLI is required via --dsh-cli or DSH_CLI', { code: 'dsh-cli-missing' });
      return finish(EXIT_CODES.environment, 'environment-failed', 'DSH CLI is required');
    }

    const identity = checkVersionIdentity({
      manifest,
      manifestError,
      hostSource,
      hostError,
      expectedVersion: version,
    });
    for (const label of ['version.package', 'version.host']) {
      const failures = identity.failures.filter((failure) => failure.label === label);
      if (failures.length > 0) {
        addCheck(label, 'fail', failures.map((failure) => failure.message).join('; '), { code: failures[0].code });
      } else if (label === 'version.package') {
        addCheck(label, 'pass', `package ${packageName}@${version}`);
      } else {
        addCheck(label, 'pass', `src/host/index.js VERSION matches ${version}`);
      }
    }
    let packageContractFailure = !identity.ok;
    if (localName !== null && !isValidPackageName(localName)) {
      addCheck('local.package', 'fail', `checked-out package.json name ${JSON.stringify(localName)} is not a valid npm package name`, { code: 'package-name-invalid' });
      packageContractFailure = true;
    } else if (packageName !== null && localName !== null && packageName !== localName) {
      addCheck('local.package', 'fail', `requested package ${JSON.stringify(packageName)} does not match checked-out package.json name ${JSON.stringify(localName)}`, { code: 'package-name-mismatch' });
      packageContractFailure = true;
    } else if (localName !== null) {
      addCheck('local.package', 'pass', `checked-out package name ${localName}`);
    }
    if (packageContractFailure) {
      return finish(EXIT_CODES.contract, 'invalid-local', 'checked-out package/version contract failed');
    }

    let tarballBytes = null;
    let tarballPath = null;
    let registryResult = null;

    if (options.tarballPath !== undefined) {
      const resolvedTarball = resolve(options.tarballPath);
      result.tarball.source = 'file';
      result.tarball.file = basename(resolvedTarball);
      try {
        const stats = statSync(resolvedTarball);
        if (!stats.isFile()) throw new Error('path is not a regular file');
        tarballBytes = readFileSync(resolvedTarball);
      } catch (error) {
        addCheck('tarball.file', 'error', `supplied tarball is missing or unreadable: ${safeMessage(error, secrets, 300)}`, { code: 'tarball-unreadable' });
        return finish(EXIT_CODES.environment, 'environment-failed', 'supplied tarball could not be read');
      }
      tarballPath = resolvedTarball;
      result.tarball.bytes = tarballBytes.length;
      result.tarball.sha256 = sha256Hex(tarballBytes);
      addCheck('tarball.file', 'pass', `using supplied tarball ${result.tarball.file} (${tarballBytes.length} bytes, sha256 ${result.tarball.sha256})`);
      addCheck('tarball.integrity', 'skip', 'no registry metadata for a supplied tarball');
      result.tarball.integrityVerified = null;
    } else {
      let registry;
      try {
        const checkRegistryFn = options.checkRegistry ?? defaultCheckRegistry;
        registry = await checkRegistryFn({
          root,
          packageName,
          version,
          npmRunner: options.npmRunner,
          npmExecutable: options.npmExecutable,
          registry: options.registry,
          download: options.download,
          viewTimeoutMs: options.viewTimeoutMs,
          tarballTimeoutMs: options.tarballTimeoutMs,
          maxTarballBytes: options.maxTarballBytes,
          secrets,
        });
      } catch (error) {
        addCheck('registry.version', 'error', `registry check could not run: ${safeMessage(error, secrets, 400)}`, { code: 'registry-check-failed' });
        return finish(EXIT_CODES.environment, 'environment-failed', 'registry check could not run');
      }
      if (registry === null || typeof registry !== 'object' || typeof registry.state !== 'string') {
        addCheck('registry.version', 'error', 'registry check returned an unexpected result', { code: 'registry-result-invalid' });
        return finish(EXIT_CODES.environment, 'environment-failed', 'registry check returned an unexpected result');
      }
      if (registry.state === 'unknown') {
        addCheck('registry.version', 'error', registry.message ?? 'registry state is unknown', { code: registry.code ?? 'registry-unknown' });
        return finish(EXIT_CODES.registryUnknown, 'registry-unknown', 'registry state is unknown; refusing to install');
      }
      if (registry.state === 'absent') {
        addCheck('registry.version', 'fail', registry.message ?? `${packageName}@${version} is absent from the registry`, { code: registry.code ?? 'version-not-found' });
        return finish(EXIT_CODES.contract, 'registry-absent', 'version is absent from the registry');
      }
      if (registry.state === 'unreadable') {
        addCheck('registry.version', 'pass', `registry metadata exists for ${packageName}@${version}`);
        addCheck('tarball.download', 'fail', registry.message ?? 'registry metadata exists but the tarball is unreadable', { code: registry.code ?? 'tarball-unreadable' });
        return finish(EXIT_CODES.contract, 'tarball-unreadable', 'registry metadata exists but its tarball is unreadable');
      }
      if (registry.state !== 'present' || registry.tarball?.state !== 'readable' || typeof registry.tarball?.sha256 !== 'string') {
        addCheck('registry.version', 'fail', `registry check returned unexpected state ${JSON.stringify(registry.state)}`);
        return finish(EXIT_CODES.contract, 'registry-unexpected', 'registry check returned an unexpected result');
      }
      registryResult = registry;
      result.tarball.integrity = typeof registry.tarball.integrity === 'string' ? registry.tarball.integrity : null;
      addCheck('registry.version', 'pass', `registry contains ${packageName}@${version}`);

      // Download the exact registry tarball with npm pack (safe argv, .cmd aware).
      try {
        const parent = join(root, '.tmp', 'release-install');
        mkdirSync(parent, { recursive: true });
        workDir = mkdtempSync(join(parent, 'run-'));
      } catch (error) {
        addCheck('tarball.download', 'error', `unique .tmp/release-install directory could not be created: ${safeMessage(error, secrets, 300)}`, { code: 'temp-dir-failed' });
        return finish(EXIT_CODES.environment, 'environment-failed', 'temporary release-install directory could not be created');
      }
      const spec = `${packageName}@${version}`;
      let packRun;
      try {
        const runNpmFn = options.runNpm ?? defaultRunNpm;
        packRun = await runNpmFn(
          ['pack', spec, '--pack-destination', workDir, '--ignore-scripts'],
          { executable: options.npmExecutable, cwd: root, timeoutMs: options.packTimeoutMs ?? DEFAULT_PACK_TIMEOUT_MS },
        );
      } catch (error) {
        addCheck('tarball.download', 'error', `npm pack could not run: ${safeMessage(error, secrets, 400)}`, { code: 'npm-pack-failed' });
        return finish(EXIT_CODES.environment, 'environment-failed', 'npm pack could not run');
      }
      if (packRun === null || typeof packRun !== 'object' || packRun.error || packRun.timedOut || packRun.status !== 0) {
        const code = packRun?.error?.code ?? (packRun?.timedOut ? 'ETIMEDOUT' : `npm-exit-${packRun?.status ?? 'null'}`);
        const chatter = `${typeof packRun?.stderr === 'string' ? packRun.stderr : ''}\n${typeof packRun?.stdout === 'string' ? packRun.stdout : ''}`.trim();
        addCheck(
          'tarball.download',
          'error',
          `npm pack failed (${code})${chatter === '' ? '' : `: ${truncateText(redactSecrets(chatter, secrets), 500)}`}`,
          { code },
        );
        return finish(EXIT_CODES.environment, 'environment-failed', 'npm pack could not download the exact registry tarball');
      }
      let candidates;
      try {
        candidates = readdirSync(workDir, { withFileTypes: true })
          .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith('.tgz'));
      } catch (error) {
        addCheck('tarball.download', 'error', `could not inspect npm pack output: ${safeMessage(error, secrets, 300)}`, { code: 'npm-pack-output-failed' });
        return finish(EXIT_CODES.environment, 'environment-failed', 'npm pack output could not be inspected');
      }
      if (candidates.length !== 1) {
        addCheck('tarball.download', 'error', `npm pack must produce exactly one .tgz in the unique release-install directory, found ${candidates.length}`, { code: 'unexpected-pack-output' });
        return finish(EXIT_CODES.environment, 'environment-failed', 'npm pack produced unexpected output');
      }
      tarballPath = join(workDir, candidates[0].name);
      try {
        tarballBytes = readFileSync(tarballPath);
      } catch (error) {
        addCheck('tarball.download', 'error', `downloaded tarball is unreadable: ${safeMessage(error, secrets, 300)}`, { code: 'tarball-unreadable' });
        return finish(EXIT_CODES.environment, 'environment-failed', 'downloaded tarball could not be read');
      }
      const sha256 = sha256Hex(tarballBytes);
      result.tarball.bytes = tarballBytes.length;
      result.tarball.sha256 = sha256;
      if (registry.tarball.sha256 !== sha256) {
        addCheck('tarball.download', 'fail', `npm pack tarball sha256 ${sha256} does not match registry tarball sha256 ${registry.tarball.sha256}`, { code: 'registry-tarball-mismatch' });
        return finish(EXIT_CODES.contract, 'content-mismatch', 'npm pack did not return the exact registry tarball bytes');
      }
      const integrityResult = verifyIntegrity(tarballBytes, registry.tarball.integrity);
      if (integrityResult.present) {
        if (!integrityResult.ok) {
          addCheck('tarball.integrity', 'fail', 'downloaded tarball does not match registry dist.integrity', { code: 'integrity-mismatch' });
          result.tarball.integrityVerified = false;
          return finish(EXIT_CODES.contract, 'integrity-mismatch', 'registry tarball integrity mismatch');
        }
        result.tarball.integrityVerified = true;
        addCheck('tarball.integrity', 'pass', `registry dist.integrity verified (${integrityResult.algorithm})`);
      } else {
        result.tarball.integrityVerified = null;
        addCheck('tarball.integrity', 'skip', 'registry metadata has no dist.integrity');
      }
      addCheck('tarball.download', 'pass', `npm pack downloaded the exact registry tarball (${tarballBytes.length} bytes, sha256 ${sha256})`);
    }

    // Structural verification of the downloaded/supplied tarball.
    let remoteVerify;
    try {
      remoteVerify = verifyTarballBuffer(tarballBytes, { root, maxUncompressedBytes: MAX_UNCOMPRESSED_BYTES });
    } catch (error) {
      addCheck('tarball.structure', 'error', `tarball structure could not be verified: ${safeMessage(error, secrets, 400)}`, { code: 'tarball-structure-failed' });
      return finish(EXIT_CODES.environment, 'environment-failed', 'tarball structure could not be verified');
    }
    if (remoteVerify === null || typeof remoteVerify !== 'object' || typeof remoteVerify.ok !== 'boolean' || !Array.isArray(remoteVerify.files)) {
      addCheck('tarball.structure', 'error', 'tarball verifier returned an unexpected result', { code: 'tarball-verifier-invalid' });
      return finish(EXIT_CODES.environment, 'environment-failed', 'tarball verifier returned an unexpected result');
    }
    if (!remoteVerify.ok) {
      addCheck('tarball.structure', 'fail', `tarball violates package rules: ${summarizeViolations(remoteVerify.violations)}`, {
        code: 'tarball-invalid',
        violations: Array.isArray(remoteVerify.violations) ? remoteVerify.violations.length : null,
      });
      return finish(EXIT_CODES.contract, 'tarball-invalid', 'tarball structure or whitelist check failed');
    }
    addCheck('tarball.structure', 'pass', `tarball entries verified: ${remoteVerify.files.length} files, ${remoteVerify.totalBytes} bytes`);

    const remotePackageJsonBytes = extractPackageJsonFromGzip(tarballBytes);
    let remoteManifest = null;
    try {
      remoteManifest = remotePackageJsonBytes === null ? null : JSON.parse(remotePackageJsonBytes.toString('utf8'));
    } catch {
      remoteManifest = null;
    }
    if (remoteManifest === null || typeof remoteManifest !== 'object' || Array.isArray(remoteManifest)) {
      addCheck('tarball.version', 'fail', 'tarball package.json is missing or not a JSON object', { code: 'manifest-invalid' });
      return finish(EXIT_CODES.contract, 'tarball-invalid', 'tarball package.json is missing or invalid');
    }
    if (remoteManifest.name !== packageName || remoteManifest.version !== version) {
      addCheck(
        'tarball.version',
        'fail',
        `tarball package.json declares ${JSON.stringify(truncateText(String(remoteManifest.name), 100))}@${JSON.stringify(truncateText(String(remoteManifest.version), 100))} instead of ${packageName}@${version}`,
        { code: 'version-mismatch' },
      );
      return finish(EXIT_CODES.contract, 'version-mismatch', 'tarball name/version does not match the requested release');
    }
    addCheck('tarball.version', 'pass', `tarball package.json declares ${packageName}@${version}`);

    // Fresh local reference package from the checked-out release source.
    let localTarballPath = null;
    try {
      const packFreshFn = options.packFresh ?? defaultPackFresh;
      const packed = await packFreshFn({ root });
      if (packed === null || typeof packed !== 'object' || typeof packed.tarball !== 'string') {
        throw new Error('packFresh returned no tarball path');
      }
      localTarballPath = packed.tarball;
    } catch (error) {
      const environment = isPackEnvironmentFailure(error);
      addCheck('local.pack', environment ? 'error' : 'fail', `fresh local package could not be created: ${safeMessage(error, secrets, 400)}`, {
        code: error?.code ?? 'pack-failed',
      });
      return finish(
        environment ? EXIT_CODES.environment : EXIT_CODES.contract,
        environment ? 'environment-failed' : 'invalid-local',
        'fresh local reference package could not be created',
      );
    }
    addCheck('local.pack', 'pass', `fresh local reference package created: ${basename(localTarballPath)}`);
    let localVerify;
    try {
      const verifyLocalFn = options.verifyLocal ?? defaultVerifyTarball;
      localVerify = await verifyLocalFn(localTarballPath, { root });
    } catch (error) {
      addCheck('local.verify', 'error', `local reference tarball could not be verified: ${safeMessage(error, secrets, 400)}`, { code: 'local-verify-failed' });
      return finish(EXIT_CODES.environment, 'environment-failed', 'local reference tarball could not be verified');
    }
    if (localVerify === null || typeof localVerify !== 'object' || typeof localVerify.ok !== 'boolean' || !Array.isArray(localVerify.files)) {
      addCheck('local.verify', 'error', 'local tarball verifier returned an unexpected result', { code: 'local-verifier-invalid' });
      return finish(EXIT_CODES.environment, 'environment-failed', 'local tarball verifier returned an unexpected result');
    }
    if (!localVerify.ok) {
      addCheck('local.verify', 'fail', `local reference tarball violates package rules: ${summarizeViolations(localVerify.violations)}`, { code: 'local-tarball-invalid' });
      return finish(EXIT_CODES.contract, 'invalid-local', 'checked-out package tarball is invalid');
    }
    addCheck('local.verify', 'pass', `local reference tarball verified: ${localVerify.files.length} files, ${localVerify.totalBytes} bytes`);

    let localBytes = null;
    try {
      localBytes = readFileSync(localTarballPath);
    } catch {
      localBytes = null;
    }
    const localPackageJson = canonicalPackageJsonEntry(extractPackageJsonFromGzip(localBytes));
    const remotePackageJson = canonicalPackageJsonEntry(remotePackageJsonBytes);
    let comparison;
    try {
      comparison = compareTarballContents(localVerify, remoteVerify, {
        localOverrides: localPackageJson === null ? {} : { 'package.json': localPackageJson },
        remoteOverrides: remotePackageJson === null ? {} : { 'package.json': remotePackageJson },
      });
    } catch (error) {
      addCheck('tarball.content', 'error', `tarball contents could not be compared: ${safeMessage(error, secrets, 400)}`, { code: 'content-compare-failed' });
      return finish(EXIT_CODES.environment, 'environment-failed', 'tarball contents could not be compared');
    }
    result.tarball.localContentDigest = comparison.local.digest;
    result.tarball.contentDigest = comparison.remote.digest;
    if (!comparison.ok) {
      addCheck('tarball.content', 'fail', `tarball content differs from checked-out package: ${summarizeDifferences(comparison.differences)}`, {
        code: 'content-mismatch',
        differences: comparison.differences.slice(0, 20).map((difference) => ({
          kind: difference.kind,
          path: difference.path,
          message: difference.message,
        })),
      });
      return finish(EXIT_CODES.contract, 'content-mismatch', 'tarball content differs from the checked-out package; refusing to install');
    }
    addCheck('tarball.content', 'pass', `tarball content matches checked-out package (content digest ${comparison.remote.digest})`);

    // --tarball performs no earlier download, so create the unique sandbox root now.
    if (workDir === null) {
      try {
        const parent = join(root, '.tmp', 'release-install');
        mkdirSync(parent, { recursive: true });
        workDir = mkdtempSync(join(parent, 'run-'));
      } catch (error) {
        addCheck('sandbox.start', 'error', `unique .tmp/release-install directory could not be created: ${safeMessage(error, secrets, 300)}`, { code: 'temp-dir-failed' });
        return finish(EXIT_CODES.environment, 'environment-failed', 'temporary release-install directory could not be created');
      }
    }

    // Install the verified tarball into a fresh isolated DSH sandbox.
    result.install.attempted = true;
    try {
      const createSandboxFn = options.createSandbox ?? defaultCreateSandbox;
      sandbox = createSandboxFn({
        ...(options.sandboxOptions ?? {}),
        tarball: tarballPath,
        cli: dshCli,
        profile: 'verify',
        root: workDir,
      });
      if (sandbox === null || typeof sandbox !== 'object' || typeof sandbox.start !== 'function') {
        throw new Error('sandbox factory returned no usable sandbox');
      }
    } catch (error) {
      addCheck('sandbox.start', 'error', `isolated DSH sandbox could not be created: ${safeMessage(error, secrets, 600)}`, { code: error?.code ?? 'sandbox-create-failed' });
      return finish(EXIT_CODES.environment, 'environment-failed', 'isolated DSH sandbox could not be created');
    }
    try {
      await sandbox.start();
      result.install.started = true;
      addCheck('sandbox.start', 'pass', 'isolated DSH sandbox started with the verified tarball');
    } catch (error) {
      const environment = isSandboxToolingFailure(error);
      addCheck('sandbox.start', environment ? 'error' : 'fail', `isolated DSH install/start failed: ${safeMessage(error, secrets, 600)}`, {
        code: environment ? 'dsh-tooling-unavailable' : 'install-failed',
      });
      return finish(
        environment ? EXIT_CODES.environment : EXIT_CODES.contract,
        environment ? 'environment-failed' : 'install-failed',
        'isolated DSH install/start failed',
      );
    }

    // Authenticate to the live URL only in memory, then query the plugin state
    // route on loopback. The token URL and cookies never leave this function.
    const liveUrl = sandbox.url;
    let live;
    try {
      live = new URL(liveUrl);
    } catch {
      addCheck('sandbox.auth', 'fail', 'sandbox did not expose a valid live URL', { code: 'invalid-live-url' });
      return finish(EXIT_CODES.contract, 'state-check-failed', 'sandbox live URL is invalid');
    }
    if (live.protocol !== 'http:' || !isLoopbackHost(live.hostname)) {
      addCheck('sandbox.auth', 'fail', 'sandbox live URL is not loopback http', { code: 'non-loopback-url' });
      return finish(EXIT_CODES.contract, 'state-check-failed', 'sandbox live URL is not loopback http');
    }
    const token = live.searchParams.get('token');
    if (token !== null && token !== '') secrets.push(token);
    const safeBase = new URL(live.href);
    safeBase.search = '';
    safeBase.hash = '';
    const fetchImpl = options.fetchImpl ?? options.fetch ?? globalThis.fetch;
    if (typeof fetchImpl !== 'function') {
      addCheck('sandbox.state', 'error', 'fetch is not available for the loopback state request', { code: 'fetch-unavailable' });
      return finish(EXIT_CODES.environment, 'environment-failed', 'fetch is unavailable');
    }
    const requestTimeoutMs = options.httpTimeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
    let cookieHeader = null;
    try {
      const tokenResponse = await fetchImpl(live.href, {
        redirect: 'manual',
        signal: AbortSignal.timeout(requestTimeoutMs),
      });
      if (![200, 302, 303, 307, 308].includes(tokenResponse.status)) {
        addCheck('sandbox.auth', 'fail', `live URL authentication returned HTTP ${tokenResponse.status}`, { code: 'auth-http-status' });
        return finish(EXIT_CODES.contract, 'state-check-failed', 'live URL authentication failed');
      }
      if (tokenResponse.status >= 300) {
        const rawCookies = typeof tokenResponse.headers?.getSetCookie === 'function'
          ? tokenResponse.headers.getSetCookie()
          : [tokenResponse.headers?.get?.('set-cookie')].filter(Boolean);
        if (rawCookies.length === 0) {
          addCheck('sandbox.auth', 'fail', 'live URL did not establish an in-memory auth cookie', { code: 'missing-auth-cookie' });
          return finish(EXIT_CODES.contract, 'state-check-failed', 'live URL authentication did not provide a cookie');
        }
        cookieHeader = rawCookies.map((value) => String(value).split(';')[0]).join('; ');
        secrets.push(cookieHeader);
      }
      if (tokenResponse.body !== null && typeof tokenResponse.body?.cancel === 'function') {
        await tokenResponse.body.cancel().catch(() => {});
      }
    } catch (error) {
      addCheck('sandbox.auth', 'fail', `live URL authentication request failed: ${safeMessage(error, secrets, 400)}`, { code: 'auth-request-failed' });
      return finish(EXIT_CODES.contract, 'state-check-failed', 'live URL authentication request failed');
    }
    addCheck('sandbox.auth', 'pass', cookieHeader === null ? 'live URL accepted without a cookie' : 'authenticated to live URL with an in-memory cookie');

    const stateUrl = new URL('api/boost-teamwork/state', safeBase);
    let stateResponse;
    try {
      stateResponse = await fetchImpl(stateUrl.href, {
        headers: cookieHeader === null ? {} : { cookie: cookieHeader },
        redirect: 'manual',
        signal: AbortSignal.timeout(requestTimeoutMs),
      });
    } catch (error) {
      addCheck('sandbox.state', 'fail', `plugin state request failed: ${safeMessage(error, secrets, 400)}`, { code: 'state-request-failed' });
      return finish(EXIT_CODES.contract, 'state-check-failed', 'plugin state request failed');
    }
    if (stateResponse.status !== 200) {
      addCheck('sandbox.state', 'fail', `plugin state API returned HTTP ${stateResponse.status}`, { code: 'state-http-status' });
      return finish(EXIT_CODES.contract, 'state-check-failed', 'plugin state API did not return HTTP 200');
    }
    let stateJson;
    try {
      stateJson = await stateResponse.json();
    } catch {
      addCheck('sandbox.state', 'fail', 'plugin state API response is not valid JSON', { code: 'state-malformed' });
      return finish(EXIT_CODES.contract, 'state-check-failed', 'plugin state API returned invalid JSON');
    }
    const shape = validatePluginState(stateJson, version);
    result.install.stateHttpStatus = 200;
    result.install.stateVersion = typeof stateJson?.version === 'string' ? stateJson.version : null;
    result.install.runsIsArray = Array.isArray(stateJson?.runs);
    result.install.runCount = Array.isArray(stateJson?.runs) ? stateJson.runs.length : null;
    result.install.generatedAtIsNumber = typeof stateJson?.generatedAt === 'number' && Number.isFinite(stateJson.generatedAt);
    result.install.versionMatches = stateJson?.version === version;
    result.install.shapeOk = shape.ok;
    if (!shape.ok) {
      addCheck('sandbox.state', 'fail', shape.message, { code: shape.code });
      return finish(EXIT_CODES.contract, 'state-check-failed', 'plugin state API shape/version verification failed');
    }
    addCheck('sandbox.state', 'pass', `plugin state API returned HTTP 200 with version ${version} and ${stateJson.runs.length} run(s)`);
    return finish(EXIT_CODES.verified, 'verified', 'verified installed plugin state over loopback HTTP');
  } catch (error) {
    addCheck('verify', 'error', `unexpected verifier failure: ${safeMessage(error, secrets, 600)}`, { code: 'verifier-error' });
    return finish(EXIT_CODES.environment, 'environment-failed', 'unexpected verifier failure');
  } finally {
    if (sandbox !== null && typeof sandbox.stop === 'function') {
      try {
        await sandbox.stop();
        result.cleanup.sandboxStopped = true;
        addCheck('sandbox.stop', 'pass', 'isolated DSH sandbox stopped');
      } catch (error) {
        result.cleanup.sandboxStopped = false;
        const message = safeMessage(error, secrets, 400);
        result.cleanup.error = result.cleanup.error === null ? message : `${result.cleanup.error}; ${message}`;
        addCheck('sandbox.stop', 'error', `isolated DSH sandbox could not be stopped: ${message}`);
      }
    } else {
      result.cleanup.sandboxStopped = null;
      addCheck('sandbox.stop', 'skip', 'no sandbox was started');
    }
    if (workDir !== null) {
      try {
        const canonicalWork = canonicalPath(workDir);
        const canonicalParent = canonicalPath(join(root, '.tmp', 'release-install'));
        if (!isSameOrInside(canonicalWork, canonicalParent)) {
          throw new Error('temporary directory is outside .tmp/release-install');
        }
        // DSH's child process can keep a Windows handle briefly after stop().
        // Give the OS about five seconds to release it before calling cleanup failed.
        rmSync(canonicalWork, { recursive: true, force: true, maxRetries: 25, retryDelay: 200 });
        result.cleanup.tempDirectoryRemoved = true;
        addCheck('cleanup', 'pass', 'temporary .tmp/release-install directory removed');
      } catch (error) {
        result.cleanup.tempDirectoryRemoved = false;
        const message = safeMessage(error, secrets, 300);
        result.cleanup.error = result.cleanup.error === null ? message : `${result.cleanup.error}; ${message}`;
        addCheck('cleanup', 'error', `temporary directory cleanup failed: ${message}`);
      }
    } else {
      result.cleanup.tempDirectoryRemoved = null;
      addCheck('cleanup', 'skip', 'no temporary directory was created');
    }
    if (result.exitCode === 0 && (result.cleanup.sandboxStopped === false || result.cleanup.tempDirectoryRemoved === false || result.cleanup.error !== null)) {
      result.exitCode = EXIT_CODES.environment;
      result.state = 'cleanup-failed';
      result.ok = false;
      result.message = 'verification passed but cleanup did not complete';
    }
    result.ok = result.exitCode === 0;
    refreshFailures(result);
    const sanitized = redactDeep(result, secrets);
    Object.assign(result, sanitized);
  }
}

export function formatResult(result) {
  const lines = [`verify-registry-install: ${result.state} ${result.package ?? '(unknown package)'}@${result.version ?? '(unknown version)'}`];
  if (result.message) lines.push(`  ${result.message}`);
  if (result.tarball?.sha256) {
    lines.push(`  tarball: ${result.tarball.source}${result.tarball.file === null ? '' : ` ${result.tarball.file}`} sha256=${result.tarball.sha256}`);
  }
  for (const check of result.checks ?? []) {
    lines.push(`  [${check.status.toUpperCase()}] ${check.label}: ${check.message}`);
  }
  if (result.install?.shapeOk) {
    lines.push(`  installed state: HTTP ${result.install.stateHttpStatus}, version ${result.install.stateVersion}, runs=${result.install.runCount}`);
  }
  if (result.cleanup?.error) lines.push(`  cleanup error: ${result.cleanup.error}`);
  lines.push(`  ok=${result.ok} exit=${result.exitCode}`);
  return `${lines.join('\n')}\n`;
}

/**
 * Run the CLI. dependencies is injected by tests (root, checkRegistry, runNpm,
 * packFresh, createSandbox, fetchImpl, etc.).
 */
export async function main(
  argv = process.argv.slice(2),
  io = { stdout: process.stdout, stderr: process.stderr },
  dependencies = {},
) {
  let options;
  try {
    options = parseCli(argv);
  } catch (error) {
    io.stderr.write(`verify-registry-install: ${error.message}\n${USAGE}\n`);
    return EXIT_CODES.environment;
  }
  if (options.help) {
    io.stdout.write(`${USAGE}\n`);
    return EXIT_CODES.verified;
  }
  try {
    if (options.version !== undefined && !isValidVersion(options.version)) {
      throw new CliUsageError('--version must be a plain SemVer version (X.Y.Z or X.Y.Z-prerelease)');
    }
    if (options.packageName !== undefined && !isValidPackageName(options.packageName)) {
      throw new CliUsageError('--package must be a valid npm package name');
    }
    const root = resolve(dependencies.root ?? repoRoot);
    let manifest;
    try {
      manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    } catch (error) {
      io.stderr.write(`verify-registry-install: unable to read package.json: ${redactSecrets(error?.message ?? String(error))}\n`);
      return EXIT_CODES.environment;
    }
    const version = options.version ?? manifest.version;
    const packageName = options.packageName ?? manifest.name;
    if (!isValidVersion(version)) throw new CliUsageError('package.json version must be a valid SemVer version');
    if (!isValidPackageName(packageName)) throw new CliUsageError('package.json name must be a valid npm package name');
    const request = { ...dependencies, root, packageName, version };
    if (options.dshCli !== undefined) request.dshCli = options.dshCli;
    else if (typeof process.env.DSH_CLI === 'string' && process.env.DSH_CLI !== '') request.dshCli = process.env.DSH_CLI;
    else if (dependencies.dshCli !== undefined) request.dshCli = dependencies.dshCli;
    else request.dshCli = null;
    if (options.tarballPath !== undefined) request.tarballPath = options.tarballPath;
    const result = await verifyRegistryInstall(request);
    if (options.json) {
      io.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      io.stdout.write(formatResult(result));
      if (!result.ok) io.stderr.write(`verify-registry-install: ${result.state}: ${result.message}\n`);
    }
    return result.exitCode;
  } catch (error) {
    if (error instanceof CliUsageError) {
      io.stderr.write(`verify-registry-install: ${error.message}\n${USAGE}\n`);
    } else {
      io.stderr.write(`verify-registry-install: ${redactSecrets(error?.message ?? String(error))}\n`);
    }
    return EXIT_CODES.environment;
  }
}

if (isMain(import.meta.url)) {
  process.exitCode = await main();
}
