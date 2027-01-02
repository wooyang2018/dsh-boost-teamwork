// Content-based tarball comparison and published-version verification.
// Gzip headers/timestamps and tar entry ordering may differ between packers, so
// comparison uses sorted file entries ({ path, size, sha256 }) from the existing
// tar reader, never the compressed tarball hash alone.
// Other file bytes are compared exactly (line endings are not normalized), so a
// CRLF Windows checkout can differ from an LF-packed tarball. package.json is
// canonicalized from JSON because pnpm and npm reformat/reorder the manifest;
// real manifest field changes still fail.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { WhitelistError, parseFilesWhitelist, verifyFileList } from '../lib/files.mjs';
import { PackError, packFresh } from '../lib/pack.mjs';
import { repoRoot } from '../lib/paths.mjs';
import { inspectTarBuffer, sha256Hex } from '../lib/tar.mjs';
import { verifyTarball } from '../pack/verify-pack.mjs';
import { redactSecrets, truncateText } from './diagnostics.mjs';
import { DEFAULT_MAX_TARBALL_BYTES, DEFAULT_TARBALL_TIMEOUT_MS, downloadBounded } from './http.mjs';
import { isValidPackageName, lookupRegistryVersion } from './registry.mjs';
import { checkVersionIdentity } from './version.mjs';

const DEFAULT_MAX_UNCOMPRESSED_BYTES = 256 * 1024 * 1024;

function compareText(left, right) {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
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

// Focused lookup of one file's bytes in a gzipped tar buffer. Used only for
// package.json, whose formatting packers may rewrite; archive safety and the
// file list still come from the existing inspectTarBuffer/verifyTarball paths.
function extractTarFileFromGzip(gzipBuffer, targetPath, options = {}) {
  if (!Buffer.isBuffer(gzipBuffer)) return null;
  let tarBuffer;
  try {
    tarBuffer = gunzipSync(gzipBuffer, { maxOutputLength: options.maxUncompressedBytes ?? DEFAULT_MAX_UNCOMPRESSED_BYTES });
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
    if ((type === '0' || type === '7') && relative === targetPath) {
      return Buffer.from(tarBuffer.subarray(dataStart, dataStart + size));
    }
    offset = dataStart + Math.ceil(size / 512) * 512;
  }
  return null;
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const keys = Object.keys(value).sort(compareText);
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  const serialized = JSON.stringify(value);
  return serialized === undefined ? 'null' : serialized;
}

/**
 * Canonical content entry for package.json: parse the JSON and hash a stable
 * key-sorted serialization. pnpm pack rewrites package.json formatting/order
 * while npm publishes the original bytes; comparing canonical JSON avoids a
 * false mismatch while still failing on real manifest field changes. Returns
 * { size, sha256 } or null when the content is not a JSON object.
 */
export function canonicalPackageJsonEntry(buffer) {
  if (!Buffer.isBuffer(buffer)) return null;
  let parsed;
  try {
    parsed = JSON.parse(buffer.toString('utf8'));
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const canonical = Buffer.from(canonicalJson(parsed), 'utf8');
  return { size: canonical.length, sha256: sha256Hex(canonical) };
}

/**
 * Canonical package.json content entry from a gzipped tarball buffer, or null
 * when the archive or its package.json cannot be read. Used to compare local
 * and registry packages without reimplementing tar parsing.
 */
export function canonicalPackageJsonFromTarball(buffer, options = {}) {
  return canonicalPackageJsonEntry(extractTarFileFromGzip(buffer, 'package.json', {
    maxUncompressedBytes: options.maxUncompressedBytes,
  }));
}

/**
 * Parse the package.json stored inside a gzipped tarball buffer, or null when
 * the archive cannot be read or does not carry a JSON object manifest.
 * Callers must still run verifyTarball() first: this focused lookup does not
 * validate archive safety or the file whitelist.
 */
export function readPackageJsonFromTarball(buffer, options = {}) {
  const raw = extractTarFileFromGzip(buffer, 'package.json', {
    maxUncompressedBytes: options.maxUncompressedBytes,
  });
  if (raw === null) return null;
  let parsed;
  try {
    parsed = JSON.parse(raw.toString('utf8'));
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  return parsed;
}

/**
 * Inspect a gzipped tarball buffer in memory and verify its entries against the
 * package.json files whitelist. Mirrors verifyTarball() without writing the
 * downloaded archive to disk. Archive defects and whitelist failures are
 * violations; package.json syntax errors throw.
 */
export function verifyTarballBuffer(buffer, options = {}) {
  const root = resolve(options.root ?? repoRoot);
  if (!Buffer.isBuffer(buffer) || buffer.length < 2 || buffer[0] !== 0x1f || buffer[1] !== 0x8b) {
    return {
      files: [],
      directories: [],
      violations: [{ code: 'malformed-gzip', path: null, message: 'archive is not gzip-compressed' }],
      ok: false,
      totalBytes: 0,
      declarations: [],
    };
  }

  let tarBuffer;
  try {
    const maxOutputLength = options.maxUncompressedBytes ?? DEFAULT_MAX_UNCOMPRESSED_BYTES;
    tarBuffer = gunzipSync(buffer, { maxOutputLength });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const code = /larger than|ERR_BUFFER_TOO_LARGE/i.test(message) ? 'archive-too-large' : 'malformed-gzip';
    return {
      files: [],
      directories: [],
      violations: [{ code, path: null, message: `gzip decompression failed: ${message}` }],
      ok: false,
      totalBytes: 0,
      declarations: [],
    };
  }

  const inspection = inspectTarBuffer(tarBuffer);
  let declarations = null;
  let whitelistViolations = [];
  let checkedDeclarations = [];
  try {
    let patterns = options.files;
    if (patterns === undefined) {
      const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
      if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) {
        throw new WhitelistError('invalid-whitelist', 'package.json must contain a JSON object with a "files" array');
      }
      patterns = manifest.files;
    }
    declarations = parseFilesWhitelist(patterns);
  } catch (error) {
    if (!(error instanceof WhitelistError)) throw error;
    whitelistViolations = [{
      code: error.code,
      path: error.pattern ?? 'package.json',
      message: error.message,
    }];
  }

  if (declarations !== null) {
    const checked = verifyFileList({
      files: inspection.files,
      directories: inspection.directories,
      declarations,
      root,
    });
    whitelistViolations = checked.violations;
    checkedDeclarations = checked.declarations;
  }

  const violations = [...inspection.violations, ...whitelistViolations];
  return {
    files: inspection.files,
    directories: inspection.directories,
    violations,
    ok: violations.length === 0,
    totalBytes: inspection.totalBytes,
    declarations: checkedDeclarations,
  };
}

/**
 * Build the canonical content manifest from inspected tarball entries. The
 * digest covers sorted path/size/sha256 file entries only; directory entries
 * are packer-dependent and are recorded separately.
 */
export function buildContentManifest(entries, options = {}) {
  if (entries === null || typeof entries !== 'object' || !Array.isArray(entries.files)) {
    throw new TypeError('content manifest requires an entries object with a files array');
  }
  const overrides = options.overrides ?? {};
  const files = entries.files.map((file, index) => {
    if (
      file === null || typeof file !== 'object'
      || typeof file.path !== 'string'
      || !Number.isSafeInteger(file.size) || file.size < 0
      || typeof file.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(file.sha256)
    ) {
      throw new TypeError(`invalid file entry at index ${index}`);
    }
    if (Object.prototype.hasOwnProperty.call(overrides, file.path)) {
      const override = overrides[file.path];
      if (
        override === null || typeof override !== 'object'
        || !Number.isSafeInteger(override.size) || override.size < 0
        || typeof override.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(override.sha256)
      ) {
        throw new TypeError(`invalid content override for ${file.path}`);
      }
      return { path: file.path, size: override.size, sha256: override.sha256.toLowerCase() };
    }
    return { path: file.path, size: file.size, sha256: file.sha256.toLowerCase() };
  }).sort((left, right) => compareText(left.path, right.path));
  const directories = Array.isArray(entries.directories)
    ? [...entries.directories].filter((entry) => typeof entry === 'string').sort(compareText)
    : [];
  const digest = createHash('sha256').update(JSON.stringify(files)).digest('hex');
  return {
    files,
    directories,
    fileCount: files.length,
    totalBytes: files.reduce((sum, file) => sum + file.size, 0),
    digest,
  };
}

/**
 * Pure content comparison of two inspected tarball entry sets. Returns
 * { ok, differences, lineEndingNormalized, local, remote, directoriesEqual }.
 * Text files compare after CRLF-to-LF normalization because a Windows and a
 * Linux checkout of the same commit legitimately differ in line endings.
 * Binary files, whitespace, and every other byte still compare exactly.
 * Directory entries never cause a content mismatch.
 */
const TEXT_CONTENT_PATH = /\.(?:cjs|mjs|js|json|md|markdown|txt|ya?ml|svg|html?|css|sh|ps1|toml|xml)$/iu;
const TEXT_CONTENT_BASENAME = /^(?:LICENSE|LICENCE|NOTICE|CHANGELOG)$/iu;

function isTextContentPath(filePath) {
  const base = String(filePath).split('/').at(-1) ?? '';
  return TEXT_CONTENT_PATH.test(base) || TEXT_CONTENT_BASENAME.test(base);
}

function comparableEntry(entry) {
  if (entry === null || typeof entry !== 'object' || !isTextContentPath(entry.path)) return entry;
  if (!Number.isSafeInteger(entry.lfSize) || typeof entry.lfSha256 !== 'string') return entry;
  return { path: entry.path, size: entry.lfSize, sha256: entry.lfSha256 };
}

export function compareTarballContents(localEntries, remoteEntries, options = {}) {
  const localFiles = Array.isArray(localEntries) ? localEntries : localEntries.files;
  const remoteFiles = Array.isArray(remoteEntries) ? remoteEntries : remoteEntries.files;
  const localRawByPath = new Map(localFiles.filter(entry => entry && typeof entry.path === 'string').map(entry => [entry.path, entry]));
  const remoteRawByPath = new Map(remoteFiles.filter(entry => entry && typeof entry.path === 'string').map(entry => [entry.path, entry]));
  const localInput = Array.isArray(localEntries)
    ? { files: localFiles.map(comparableEntry) }
    : { ...localEntries, files: localFiles.map(comparableEntry) };
  const remoteInput = Array.isArray(remoteEntries)
    ? { files: remoteFiles.map(comparableEntry) }
    : { ...remoteEntries, files: remoteFiles.map(comparableEntry) };
  const local = buildContentManifest(localInput, { overrides: options.localOverrides ?? {} });
  const remote = buildContentManifest(remoteInput, { overrides: options.remoteOverrides ?? {} });
  const localByPath = new Map(local.files.map((file) => [file.path, file]));
  const remoteByPath = new Map(remote.files.map((file) => [file.path, file]));
  const differences = [];

  for (const file of local.files) {
    const other = remoteByPath.get(file.path);
    if (other === undefined) {
      differences.push({
        kind: 'missing-remote',
        path: file.path,
        message: 'file exists in the local package but is missing from the registry tarball',
        local: file,
        remote: null,
      });
      continue;
    }
    if (other.size !== file.size) {
      differences.push({
        kind: 'size-mismatch',
        path: file.path,
        message: `file size differs (local ${file.size}, registry ${other.size})`,
        local: file,
        remote: other,
      });
    }
    if (other.sha256 !== file.sha256) {
      differences.push({
        kind: 'content-mismatch',
        path: file.path,
        message: 'file content hash differs',
        local: file,
        remote: other,
      });
    }
  }
  for (const file of remote.files) {
    if (!localByPath.has(file.path)) {
      differences.push({
        kind: 'extra-remote',
        path: file.path,
        message: 'file exists in the registry tarball but not in the local package',
        local: null,
        remote: file,
      });
    }
  }

  const lineEndingNormalized = [];
  for (const file of local.files) {
    const rawLocal = localRawByPath.get(file.path);
    const rawRemote = remoteRawByPath.get(file.path);
    if (!isTextContentPath(file.path) || rawLocal === undefined || rawRemote === undefined) continue;
    if (rawLocal.sha256 === rawRemote.sha256 && rawLocal.size === rawRemote.size) continue;
    if (file.sha256 === remoteByPath.get(file.path)?.sha256) lineEndingNormalized.push(file.path);
  }

  return {
    ok: differences.length === 0,
    differences,
    lineEndingNormalized,
    local: { digest: local.digest, fileCount: local.fileCount, totalBytes: local.totalBytes },
    remote: { digest: remote.digest, fileCount: remote.fileCount, totalBytes: remote.totalBytes },
    directoriesEqual: JSON.stringify(local.directories) === JSON.stringify(remote.directories),
  };
}

/**
 * Verify a downloaded tarball against an SRI integrity string. Returns
 * { present, ok, algorithm }. Missing integrity is reported as present: false.
 */
export function verifyIntegrity(buffer, integrity) {
  if (integrity === null || integrity === undefined || integrity === '') {
    return { present: false, ok: true, algorithm: null };
  }
  if (!Buffer.isBuffer(buffer) || typeof integrity !== 'string') {
    return { present: true, ok: false, algorithm: null };
  }
  const supported = new Set(['sha512', 'sha384', 'sha256', 'sha1']);
  for (const token of integrity.trim().split(/\s+/)) {
    const dash = token.indexOf('-');
    if (dash <= 0) continue;
    const algorithm = token.slice(0, dash);
    const expected = token.slice(dash + 1);
    if (!supported.has(algorithm)) continue;
    const actual = createHash(algorithm).update(buffer).digest('base64');
    if (actual === expected) return { present: true, ok: true, algorithm };
  }
  return { present: true, ok: false, algorithm: null };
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

function isEnvironmentPackFailure(error) {
  return error instanceof PackError
    ? error.code === 'pnpm-not-found' || error.code === 'pnpm-spawn-failed'
    : error?.code === 'ETIMEDOUT';
}

/**
 * Download the published tarball for package@version, verify it against the
 * fresh local package, and compare sorted file entries. Nothing is extracted
 * or installed.
 *
 * Returns structured state: match | mismatch | absent | unreadable | unknown |
 * invalid-local | invalid-remote | integrity-mismatch | environment.
 * Exit codes: 0 match; 1 contract/content failure (including absent,
 * unreadable, mismatch); 2 local environment failure; 3 registry unknown.
 * A match sets resumable: true and action: "skip-publish". Any existing
 * registry tarball that differs is never a license to republish.
 */
export async function verifyPublishedTarball(options = {}) {
  const root = resolve(options.root ?? repoRoot);
  const secrets = options.secrets ?? [];
  const checks = [];
  const addCheck = (label, status, message, extra = {}) => {
    checks.push({
      label,
      status,
      message: truncateText(redactSecrets(message, secrets), 1000),
      ...extra,
    });
  };
  const readFile = options.readFile ?? ((filePath) => readFileSync(filePath, 'utf8'));

  let manifest = null;
  let manifestError = null;
  try {
    manifest = JSON.parse(readFile(join(root, 'package.json')));
  } catch (error) {
    manifestError = redactSecrets(error?.message ?? String(error), secrets);
  }
  let hostSource = null;
  let hostError = null;
  try {
    hostSource = readFile(join(root, 'src', 'host', 'index.js'));
  } catch (error) {
    hostError = redactSecrets(error?.message ?? String(error), secrets);
  }

  const identity = checkVersionIdentity({
    manifest,
    manifestError,
    hostSource,
    hostError,
    expectedVersion: options.version,
    tag: options.tag,
  });

  const finalize = (partial) => ({
    schemaVersion: 1,
    package: identity.packageName ?? null,
    version: identity.version ?? null,
    checks,
    ...partial,
    ok: partial.exitCode === 0,
  });

  for (const label of ['version.package', 'version.tag', 'version.host']) {
    const failures = identity.failures.filter((failure) => failure.label === label);
    if (failures.length > 0) {
      addCheck(label, 'fail', failures.map((failure) => failure.message).join('; '), { code: failures[0].code });
    } else if (label === 'version.package') {
      addCheck(label, 'pass', `package ${identity.packageName}@${identity.version}`);
    } else if (label === 'version.tag') {
      addCheck(label, 'pass', identity.tag === null
        ? `no tag supplied; expected ${identity.expectedTag}`
        : `tag ${identity.tag} matches package version`);
    } else {
      addCheck(label, 'pass', `src/host/index.js VERSION matches ${identity.version}`);
    }
  }
  if (!identity.ok) {
    return finalize({
      exitCode: 1,
      state: 'invalid-local',
      resumable: false,
      action: 'fail',
      mustNotRepublish: false,
      message: 'local release version contract failed',
    });
  }
  if (!isValidPackageName(identity.packageName)) {
    addCheck('version.package', 'fail', 'package.json name is not a valid npm package name', { code: 'package-name-invalid' });
    return finalize({
      exitCode: 1,
      state: 'invalid-local',
      resumable: false,
      action: 'fail',
      mustNotRepublish: false,
      message: 'local package name is invalid',
    });
  }

  let localPack;
  try {
    localPack = await (options.pack ?? packFresh)({ root });
  } catch (error) {
    const environment = isEnvironmentPackFailure(error);
    addCheck('local.pack', environment ? 'error' : 'fail', `fresh local package could not be created: ${error?.message ?? String(error)}`, {
      code: error?.code ?? 'pack-failed',
    });
    return finalize({
      exitCode: environment ? 2 : 1,
      state: environment ? 'environment' : 'invalid-local',
      resumable: false,
      action: 'fail',
      mustNotRepublish: false,
      message: 'fresh local pack failed',
    });
  }
  if (localPack === null || typeof localPack !== 'object' || typeof localPack.tarball !== 'string') {
    addCheck('local.pack', 'error', 'fresh local pack returned no tarball path');
    return finalize({
      exitCode: 2,
      state: 'environment',
      resumable: false,
      action: 'fail',
      mustNotRepublish: false,
      message: 'fresh local pack returned no tarball',
    });
  }
  addCheck('local.pack', 'pass', `fresh local tarball created: ${localPack.tarball}`);

  let localVerify;
  try {
    localVerify = await (options.verifyLocal ?? ((tarball, verifyOptions) => verifyTarball(tarball, verifyOptions)))(localPack.tarball, { root });
  } catch (error) {
    addCheck('local.verify', 'error', `unable to verify fresh local tarball: ${error?.message ?? String(error)}`);
    return finalize({
      exitCode: 2,
      state: 'environment',
      resumable: false,
      action: 'fail',
      mustNotRepublish: false,
      message: 'fresh local tarball could not be verified',
    });
  }
  if (localVerify === null || typeof localVerify !== 'object' || typeof localVerify.ok !== 'boolean' || !Array.isArray(localVerify.files)) {
    addCheck('local.verify', 'error', 'local tarball verifier returned an unexpected result');
    return finalize({
      exitCode: 2,
      state: 'environment',
      resumable: false,
      action: 'fail',
      mustNotRepublish: false,
      message: 'local tarball verifier returned an unexpected result',
    });
  }
  if (!localVerify.ok) {
    addCheck('local.verify', 'fail', `fresh local tarball violates package rules: ${summarizeViolations(localVerify.violations)}`, {
      violations: Array.isArray(localVerify.violations) ? localVerify.violations.slice(0, 10) : [],
    });
    return finalize({
      exitCode: 1,
      state: 'invalid-local',
      resumable: false,
      action: 'fail',
      mustNotRepublish: false,
      message: 'fresh local tarball violates package rules',
    });
  }
  addCheck('local.verify', 'pass', `fresh local tarball verified: ${localVerify.files.length} files, ${localVerify.totalBytes} bytes`);

  let localTarballSha256 = null;
  let localTarballBuffer = null;
  try {
    localTarballBuffer = readFileSync(localPack.tarball);
    localTarballSha256 = sha256Hex(localTarballBuffer);
  } catch {
    localTarballBuffer = null;
    localTarballSha256 = null;
  }
  const localPackageJson = canonicalPackageJsonEntry(extractTarFileFromGzip(localTarballBuffer, 'package.json', {
    maxUncompressedBytes: options.maxUncompressedBytes,
  }));
  let localManifest;
  try {
    localManifest = buildContentManifest(localVerify, {
      overrides: localPackageJson === null ? {} : { 'package.json': localPackageJson },
    });
  } catch (error) {
    addCheck('local.verify', 'error', `unable to build local content manifest: ${error?.message ?? String(error)}`);
    return finalize({
      exitCode: 2,
      state: 'environment',
      resumable: false,
      action: 'fail',
      mustNotRepublish: false,
      message: 'local content manifest could not be built',
    });
  }
  const localEvidence = {
    tarballSha256: localTarballSha256,
    contentDigest: localManifest.digest,
    fileCount: localManifest.fileCount,
    totalBytes: localManifest.totalBytes,
  };

  const lookup = await lookupRegistryVersion({
    packageName: identity.packageName,
    version: identity.version,
    secrets,
    npmRunner: options.npmRunner,
    npmExecutable: options.npmExecutable,
    registry: options.registry,
    viewTimeoutMs: options.viewTimeoutMs,
    cwd: root,
    env: options.env,
  });

  if (lookup.presence === 'unknown') {
    addCheck('registry.version', 'error', lookup.message, { code: lookup.code });
    return finalize({
      exitCode: 3,
      state: 'unknown',
      presence: 'unknown',
      resumable: false,
      action: 'fail',
      mustNotRepublish: false,
      message: 'registry state unknown; tarball verification could not run',
      local: localEvidence,
    });
  }
  if (lookup.presence === 'absent') {
    addCheck('registry.version', 'fail', lookup.message, { code: lookup.code });
    return finalize({
      exitCode: 1,
      state: 'absent',
      presence: 'absent',
      resumable: false,
      action: 'publish',
      mustNotRepublish: false,
      message: `${identity.packageName}@${identity.version} is not published; there is no registry tarball to verify`,
      local: localEvidence,
    });
  }
  addCheck('registry.version', 'pass', `registry contains ${identity.packageName}@${identity.version}`, {
    integrity: lookup.integrity ?? null,
  });

  let downloaded;
  try {
    downloaded = await (options.download ?? downloadBounded)(lookup.tarballUrl, {
      maxBytes: options.maxTarballBytes ?? DEFAULT_MAX_TARBALL_BYTES,
      timeoutMs: options.tarballTimeoutMs ?? DEFAULT_TARBALL_TIMEOUT_MS,
      secrets,
    });
  } catch (error) {
    const code = typeof error?.code === 'string' ? error.code : 'download-failed';
    const message = redactSecrets(error?.message ?? String(error), secrets);
    addCheck('tarball.download', 'fail', `registry tarball could not be retrieved (${code}): ${message}`, { code });
    return finalize({
      exitCode: 1,
      state: 'unreadable',
      presence: 'present',
      resumable: false,
      action: 'fail',
      mustNotRepublish: true,
      message: 'registry metadata exists but dist.tarball could not be retrieved',
      tarball: { state: 'unreadable', code, message, integrity: lookup.integrity ?? null },
      local: localEvidence,
    });
  }

  const remoteBuffer = Buffer.isBuffer(downloaded?.buffer) ? downloaded.buffer : null;
  if (remoteBuffer === null) {
    addCheck('tarball.download', 'fail', 'tarball download returned no bytes', { code: 'invalid-download-result' });
    return finalize({
      exitCode: 1,
      state: 'unreadable',
      presence: 'present',
      resumable: false,
      action: 'fail',
      mustNotRepublish: true,
      message: 'registry tarball download returned no usable bytes',
      tarball: { state: 'unreadable', code: 'invalid-download-result', message: 'tarball download returned no bytes', integrity: lookup.integrity ?? null },
      local: localEvidence,
    });
  }
  const remoteBytes = remoteBuffer.length;
  const remoteSha256 = sha256Hex(remoteBuffer);
  const remotePackageJson = canonicalPackageJsonEntry(extractTarFileFromGzip(remoteBuffer, 'package.json', {
    maxUncompressedBytes: options.maxUncompressedBytes,
  }));
  addCheck('tarball.download', 'pass', `registry tarball retrieved: ${remoteBytes} bytes, sha256 ${remoteSha256}`);

  const integrityResult = verifyIntegrity(remoteBuffer, lookup.integrity);
  if (!integrityResult.present) {
    addCheck('tarball.integrity', 'skip', 'registry metadata has no dist.integrity');
  } else if (integrityResult.ok) {
    addCheck('tarball.integrity', 'pass', `registry dist.integrity verified (${integrityResult.algorithm})`);
  } else {
    addCheck('tarball.integrity', 'fail', 'downloaded tarball does not match registry dist.integrity', { code: 'integrity-mismatch' });
  }

  let remoteVerify;
  try {
    remoteVerify = await (options.verifyRemote ?? ((buffer, verifyOptions) => verifyTarballBuffer(buffer, verifyOptions)))(remoteBuffer, {
      root,
      ...(options.maxUncompressedBytes === undefined ? {} : { maxUncompressedBytes: options.maxUncompressedBytes }),
    });
  } catch (error) {
    addCheck('tarball.verify', 'error', `unable to verify registry tarball: ${error?.message ?? String(error)}`);
    return finalize({
      exitCode: 2,
      state: 'environment',
      presence: 'present',
      resumable: false,
      action: 'fail',
      mustNotRepublish: true,
      message: 'registry tarball could not be inspected',
      tarball: { state: 'available', bytes: remoteBytes, sha256: remoteSha256, integrity: lookup.integrity ?? null },
      local: localEvidence,
    });
  }
  if (remoteVerify === null || typeof remoteVerify !== 'object' || typeof remoteVerify.ok !== 'boolean' || !Array.isArray(remoteVerify.files)) {
    addCheck('tarball.verify', 'error', 'registry tarball verifier returned an unexpected result');
    return finalize({
      exitCode: 2,
      state: 'environment',
      presence: 'present',
      resumable: false,
      action: 'fail',
      mustNotRepublish: true,
      message: 'registry tarball verifier returned an unexpected result',
      tarball: { state: 'available', bytes: remoteBytes, sha256: remoteSha256, integrity: lookup.integrity ?? null },
      local: localEvidence,
    });
  }
  if (!remoteVerify.ok) {
    addCheck('tarball.verify', 'fail', `registry tarball violates package rules: ${summarizeViolations(remoteVerify.violations)}`, {
      violations: Array.isArray(remoteVerify.violations) ? remoteVerify.violations.slice(0, 10) : [],
    });
  } else {
    addCheck('tarball.verify', 'pass', `registry tarball entries verified: ${remoteVerify.files.length} files, ${remoteVerify.totalBytes} bytes`);
  }

  let comparison;
  try {
    comparison = compareTarballContents(localVerify, remoteVerify, {
      localOverrides: localPackageJson === null ? {} : { 'package.json': localPackageJson },
      remoteOverrides: remotePackageJson === null ? {} : { 'package.json': remotePackageJson },
    });
  } catch (error) {
    addCheck('tarball.content', 'error', `unable to compare tarball contents: ${error?.message ?? String(error)}`);
    return finalize({
      exitCode: 2,
      state: 'environment',
      presence: 'present',
      resumable: false,
      action: 'fail',
      mustNotRepublish: true,
      message: 'tarball contents could not be compared',
      tarball: { state: 'available', bytes: remoteBytes, sha256: remoteSha256, integrity: lookup.integrity ?? null },
      local: localEvidence,
    });
  }
  const compactDifferences = comparison.differences.map((difference) => ({
    kind: difference.kind,
    path: difference.path,
    message: difference.message,
  }));
  if (comparison.ok) {
    const lineNote = comparison.lineEndingNormalized.length === 0
      ? ''
      : `; CRLF/LF-only differences accepted for ${comparison.lineEndingNormalized.length} text file(s)`;
    addCheck('tarball.content', 'pass', `registry tarball content matches local package (content digest ${comparison.local.digest})${lineNote}`);
  } else {
    addCheck('tarball.content', 'fail', `registry tarball content differs from local package: ${summarizeDifferences(comparison.differences)}`, {
      differences: compactDifferences.slice(0, 20),
    });
  }

  const remoteEvidence = {
    tarballSha256: remoteSha256,
    contentDigest: comparison.remote.digest,
    fileCount: comparison.remote.fileCount,
    totalBytes: comparison.remote.totalBytes,
  };
  const tarballSummary = {
    state: 'available',
    bytes: remoteBytes,
    sha256: remoteSha256,
    integrity: lookup.integrity ?? null,
    integrityVerified: integrityResult.present ? integrityResult.ok : null,
    contentDigest: comparison.remote.digest,
    lineEndingNormalized: comparison.lineEndingNormalized,
  };
  const shared = {
    presence: 'present',
    local: localEvidence,
    remote: remoteEvidence,
    comparison: {
      ok: comparison.ok,
      differences: compactDifferences,
      lineEndingNormalized: comparison.lineEndingNormalized,
      directoriesEqual: comparison.directoriesEqual,
    },
    tarball: tarballSummary,
  };

  if (!comparison.ok || !remoteVerify.ok || (integrityResult.present && !integrityResult.ok)) {
    const state = !remoteVerify.ok ? 'invalid-remote' : ((integrityResult.present && !integrityResult.ok) ? 'integrity-mismatch' : 'mismatch');
    const message = state === 'mismatch'
      ? 'registry tarball content differs from the local package; do not republish this version'
      : state === 'invalid-remote'
        ? 'registry tarball violates package rules; do not republish this version'
        : 'registry tarball integrity differs from dist.integrity; do not republish this version';
    return finalize({
      exitCode: 1,
      state,
      resumable: false,
      action: 'fail',
      mustNotRepublish: true,
      message,
      ...shared,
    });
  }

  return finalize({
    exitCode: 0,
    state: 'match',
    resumable: true,
    action: 'skip-publish',
    mustNotRepublish: false,
    message: 'registry tarball content matches the local package; resumable (skip npm publish), and the tarball is available',
    ...shared,
  });
}
