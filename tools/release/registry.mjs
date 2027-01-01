// Registry state for an exact package version, using `npm view` semantics.
//
// Presence states:
//   absent  - confirmed npm E404/404 for the exact package@version
//   present - exact version metadata exists (tarball separately probed)
//   unknown - network/DNS/proxy/auth/timeout/malformed output/spawn failure
//
// Overall state adds "unreadable": version metadata exists but dist.tarball
// could not be retrieved. "unreadable" is never success.
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { repoRoot } from '../lib/paths.mjs';
import { redactSecrets, truncateText } from './diagnostics.mjs';
import { DEFAULT_MAX_TARBALL_BYTES, DEFAULT_TARBALL_TIMEOUT_MS, downloadBounded } from './http.mjs';
import { npmAuthEnv, runNpm } from './npm.mjs';
import { isValidVersion } from './semver.mjs';

export const DEFAULT_VIEW_TIMEOUT_MS = 60_000;
export const REGISTRY_EXIT_CODES = Object.freeze({
  absent: 0,
  present: 0,
  unreadable: 1,
  unknown: 3,
});

const PACKAGE_NAME_RE = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/;

/** Whether a string is a syntactically valid npm package name we accept. */
export function isValidPackageName(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 214 && PACKAGE_NAME_RE.test(value);
}

/** Default npm view runner. Arguments are passed as an array, never a shell. */
export function defaultNpmRunner({ spec, executable, registry, timeoutMs, cwd, env }) {
  const args = ['view', spec, 'version', 'dist.tarball', 'dist.integrity', '--json'];
  if (registry !== undefined && registry !== null && registry !== '') {
    args.push('--registry', registry);
  }
  return runNpm(args, { executable, timeoutMs, cwd, env: npmAuthEnv(env ?? process.env) });
}

/** Default npm view runner for the full published-versions list. */
export function defaultNpmVersionsRunner({ packageName, executable, registry, timeoutMs, cwd, env }) {
  const args = ['view', packageName, 'versions', '--json'];
  if (registry !== undefined && registry !== null && registry !== '') {
    args.push('--registry', registry);
  }
  return runNpm(args, { executable, timeoutMs, cwd, env: npmAuthEnv(env ?? process.env) });
}

/**
 * Confirm registry absence only from a real npm E404/404 for the exact lookup.
 * A 404 on an unrelated route, a port number, or a network error is never
 * treated as absence.
 */
export function isConfirmedRegistryAbsence(text) {
  if (typeof text !== 'string' || text === '') return false;
  if (/\bE404\b/.test(text)) return true;
  if (/\b404\s+Not\s+Found\b/i.test(text)) return true;
  if (/\b404\s+No\s+match\s+found\b/i.test(text)) return true;
  if (/\b404\b[^\n]*(?:is not in this registry|not found|no match found)/i.test(text)) return true;
  return false;
}

function extractNpmErrorCode(text) {
  const match = /npm\s+(?:error\s+)?code\s+([A-Za-z0-9_]+)/i.exec(text);
  if (match !== null) return match[1];
  const bare = /\b(E\d{3}|E[A-Z][A-Z0-9_]+|ERR_[A-Z0-9_]+)\b/.exec(text);
  return bare === null ? null : bare[1];
}

function summarizeNpmFailure(text, secrets) {
  const lines = String(text ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '');
  const tail = lines.slice(-4).join(' | ');
  return truncateText(redactSecrets(tail === '' ? 'no diagnostic output' : tail, secrets), 500);
}

/**
 * Parse `npm view <package>@<version> version dist.tarball dist.integrity --json`
 * output. Returns { ok, version, tarballUrl, integrity } or
 * { ok: false, code, message }.
 */
export function parseNpmViewOutput(stdout, { packageName, version } = {}) {
  const text = typeof stdout === 'string' ? stdout.trim() : '';
  if (text === '') {
    return { ok: false, code: 'malformed-output', message: 'npm view produced no output' };
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, code: 'malformed-output', message: 'npm view output is not valid JSON' };
  }

  let viewVersion = null;
  let tarballUrl = null;
  let integrity = null;
  if (typeof parsed === 'string') {
    viewVersion = parsed;
  } else if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
    viewVersion = parsed.version;
    tarballUrl = parsed['dist.tarball'] ?? parsed.dist?.tarball ?? null;
    integrity = parsed['dist.integrity'] ?? parsed.dist?.integrity ?? null;
  } else {
    return { ok: false, code: 'malformed-output', message: 'npm view output must be a JSON object' };
  }

  if (typeof viewVersion !== 'string' || viewVersion === '') {
    return { ok: false, code: 'malformed-output', message: 'npm view output does not contain a version' };
  }
  if (viewVersion !== version) {
    return {
      ok: false,
      code: 'unexpected-version',
      message: `npm view returned version ${JSON.stringify(truncateText(viewVersion, 80))} instead of the requested exact version ${JSON.stringify(version)}`,
    };
  }
  return {
    ok: true,
    version: viewVersion,
    tarballUrl: typeof tarballUrl === 'string' && tarballUrl !== '' ? tarballUrl : null,
    integrity: typeof integrity === 'string' && integrity !== '' ? integrity : null,
  };
}

/**
 * Classify one npm view process result. Pure: useful for tests with fake
 * output. run: { status, stdout, stderr, error?, timedOut? }.
 */
export function classifyNpmViewRun(run, { packageName, version, secrets = [] } = {}) {
  const stdout = typeof run?.stdout === 'string' ? run.stdout : '';
  const stderr = typeof run?.stderr === 'string' ? run.stderr : '';
  const label = `${packageName}@${version}`;

  if (run?.error) {
    const code = typeof run.error?.code === 'string' ? run.error.code : 'npm-run-failed';
    const message = typeof run.error?.message === 'string' ? run.error.message : String(run.error);
    return {
      presence: 'unknown',
      code: run.timedOut || code === 'ETIMEDOUT' ? 'npm-timeout' : 'npm-unavailable',
      message: redactSecrets(`npm view could not run while checking ${label}: ${message}`, secrets),
    };
  }
  if (run?.timedOut) {
    return {
      presence: 'unknown',
      code: 'npm-timeout',
      message: `npm view timed out while checking ${label}`,
    };
  }

  const status = run?.status;
  if (status !== 0) {
    const combined = `${stderr}\n${stdout}`;
    if (isConfirmedRegistryAbsence(combined)) {
      return {
        presence: 'absent',
        code: 'version-not-found',
        message: `registry reports ${label} as absent (npm E404/404)`,
      };
    }
    const npmCode = extractNpmErrorCode(combined);
    return {
      presence: 'unknown',
      code: 'npm-view-failed',
      ...(npmCode === null ? {} : { npmCode }),
      message: redactSecrets(
        `npm view could not determine registry state for ${label}${npmCode === null ? '' : ` (${npmCode})`}: ${summarizeNpmFailure(combined, secrets)}`,
        secrets,
      ),
    };
  }

  const parsed = parseNpmViewOutput(stdout, { packageName, version });
  if (!parsed.ok) {
    return {
      presence: 'unknown',
      code: parsed.code,
      message: redactSecrets(parsed.message, secrets),
    };
  }
  return {
    presence: 'present',
    code: 'version-present',
    message: `registry contains ${label}`,
    version: parsed.version,
    tarballUrl: parsed.tarballUrl,
    integrity: parsed.integrity,
  };
}

/**
 * Query npm view for the exact package@version without probing the tarball.
 * Returns { presence: 'absent'|'present'|'unknown', code, message, ... }.
 */
export async function lookupRegistryVersion(options = {}) {
  const { packageName, version, secrets = [] } = options;
  if (!isValidPackageName(packageName)) {
    return { presence: 'unknown', code: 'invalid-package-name', message: 'cannot query registry for an invalid package name' };
  }
  if (!isValidVersion(version)) {
    return { presence: 'unknown', code: 'invalid-version', message: 'cannot query registry for an invalid version' };
  }
  const npmRunner = options.npmRunner ?? defaultNpmRunner;
  const spec = `${packageName}@${version}`;
  let run;
  try {
    run = await npmRunner({
      spec,
      packageName,
      version,
      executable: options.npmExecutable,
      registry: options.registry,
      timeoutMs: options.viewTimeoutMs ?? DEFAULT_VIEW_TIMEOUT_MS,
      cwd: options.cwd,
      env: options.env,
    });
  } catch (error) {
    return {
      presence: 'unknown',
      code: 'npm-runner-failed',
      message: redactSecrets(`npm view runner failed while checking ${spec}: ${error?.message ?? String(error)}`, secrets),
    };
  }
  if (run === null || typeof run !== 'object') {
    return {
      presence: 'unknown',
      code: 'malformed-output',
      message: `npm view runner returned no result for ${spec}`,
    };
  }
  return classifyNpmViewRun(run, { packageName, version, secrets });
}

/**
 * Parse `npm view <package> versions --json` output. Returns
 * { ok: true, versions: string[] } or { ok: false, code, message }.
 * A single string is accepted as a one-element list (older npm output).
 */
export function parseNpmVersionsOutput(stdout) {
  const text = typeof stdout === 'string' ? stdout.trim() : '';
  if (text === '') {
    return { ok: false, code: 'malformed-output', message: 'npm view versions produced no output' };
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, code: 'malformed-output', message: 'npm view versions output is not valid JSON' };
  }
  let values;
  if (Array.isArray(parsed)) values = parsed;
  else if (typeof parsed === 'string') values = [parsed];
  else {
    return { ok: false, code: 'malformed-output', message: 'npm view versions output must be a JSON array' };
  }
  const versions = [];
  for (const value of values) {
    if (typeof value !== 'string' || value.trim() === '') {
      return { ok: false, code: 'malformed-output', message: 'npm view versions output contains a non-string or empty version' };
    }
    versions.push(value.trim());
  }
  return { ok: true, versions };
}

/**
 * Classify one `npm view <package> versions --json` process result.
 * Confirmed E404/404 means the package has no published versions; anything
 * else that fails is unknown, never an empty version list.
 */
export function classifyNpmVersionsRun(run, { packageName, secrets = [] } = {}) {
  const stdout = typeof run?.stdout === 'string' ? run.stdout : '';
  const stderr = typeof run?.stderr === 'string' ? run.stderr : '';
  const label = `${packageName} published versions`;

  if (run?.error) {
    const code = typeof run.error?.code === 'string' ? run.error.code : 'npm-run-failed';
    const message = typeof run.error?.message === 'string' ? run.error.message : String(run.error);
    return {
      presence: 'unknown',
      code: run.timedOut || code === 'ETIMEDOUT' ? 'npm-timeout' : 'npm-unavailable',
      message: redactSecrets(`npm view could not run while listing ${label}: ${message}`, secrets),
    };
  }
  if (run?.timedOut) {
    return { presence: 'unknown', code: 'npm-timeout', message: `npm view timed out while listing ${label}` };
  }
  const status = run?.status;
  if (status !== 0) {
    const combined = `${stderr}\n${stdout}`;
    if (isConfirmedRegistryAbsence(combined)) {
      return {
        presence: 'absent',
        versions: [],
        code: 'package-not-found',
        message: `registry reports ${packageName} as absent (npm E404/404)`,
      };
    }
    const npmCode = extractNpmErrorCode(combined);
    return {
      presence: 'unknown',
      code: 'npm-view-failed',
      ...(npmCode === null ? {} : { npmCode }),
      message: redactSecrets(
        `npm view could not determine published versions for ${packageName}${npmCode === null ? '' : ` (${npmCode})`}: ${summarizeNpmFailure(combined, secrets)}`,
        secrets,
      ),
    };
  }
  const parsed = parseNpmVersionsOutput(stdout);
  if (!parsed.ok) {
    return { presence: 'unknown', code: parsed.code, message: redactSecrets(parsed.message, secrets) };
  }
  return {
    presence: 'present',
    versions: parsed.versions,
    code: 'versions-listed',
    message: `registry lists ${parsed.versions.length} published version(s) of ${packageName}`,
  };
}

/**
 * Query every published version of a package. Returns
 * { presence: 'present'|'absent'|'unknown', versions?, code, message }.
 * Absent is only a confirmed E404/404 for the package itself; unknown means
 * the version list could not be determined and must never be treated as empty.
 */
export async function lookupRegistryVersions(options = {}) {
  const { packageName, secrets = [] } = options;
  if (!isValidPackageName(packageName)) {
    return { presence: 'unknown', code: 'invalid-package-name', message: 'cannot query registry versions for an invalid package name' };
  }
  const npmRunner = options.npmRunner ?? defaultNpmVersionsRunner;
  let run;
  try {
    run = await npmRunner({
      kind: 'versions',
      spec: packageName,
      packageName,
      executable: options.npmExecutable,
      registry: options.registry,
      timeoutMs: options.viewTimeoutMs ?? DEFAULT_VIEW_TIMEOUT_MS,
      cwd: options.cwd,
      env: options.env,
    });
  } catch (error) {
    return {
      presence: 'unknown',
      code: 'npm-runner-failed',
      message: redactSecrets(`npm view versions runner failed while checking ${packageName}: ${error?.message ?? String(error)}`, secrets),
    };
  }
  if (run === null || typeof run !== 'object') {
    return { presence: 'unknown', code: 'malformed-output', message: `npm view versions runner returned no result for ${packageName}` };
  }
  return classifyNpmVersionsRun(run, { packageName, secrets });
}

function probeTarball(url, { download, maxBytes, timeoutMs, secrets }) {
  if (typeof url !== 'string' || url === '') {
    return Promise.resolve({ state: 'unreadable', code: 'missing-tarball-url', message: 'registry metadata has no dist.tarball' });
  }
  return Promise.resolve()
    .then(() => download(url, { maxBytes, timeoutMs }))
    .then((fetched) => {
      if (fetched === null || typeof fetched !== 'object' || !Number.isInteger(fetched.bytes) || typeof fetched.sha256 !== 'string') {
        return { state: 'unreadable', code: 'invalid-download-result', message: 'tarball download returned no usable result' };
      }
      return { state: 'readable', bytes: fetched.bytes, sha256: fetched.sha256 };
    })
    .catch((error) => ({
      state: 'unreadable',
      code: typeof error?.code === 'string' ? error.code : 'download-failed',
      message: redactSecrets(error?.message ?? String(error), secrets),
    }));
}

function defaultPackageIdentity(root) {
  try {
    const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    return { packageName: manifest.name, version: manifest.version };
  } catch {
    return { packageName: null, version: null };
  }
}

/**
 * Check the exact package version in the registry and separately verify that
 * its dist.tarball can be retrieved under size/time bounds.
 *
 * Returns a structured result:
 *   state:    absent | present | unreadable | unknown
 *   presence: absent | present | unknown (registry version metadata only)
 *   exitCode: 0 absent/present, 1 unreadable, 3 unknown
 *   ok:       true only for absent or present-with-readable-tarball
 * For state "unreadable", presence is "present".
 */
export async function checkRegistry(options = {}) {
  const root = resolve(options.root ?? repoRoot);
  const defaults = options.packageName === undefined || options.version === undefined
    ? defaultPackageIdentity(root)
    : { packageName: options.packageName, version: options.version };
  const packageName = options.packageName ?? defaults.packageName;
  const version = options.version ?? defaults.version;
  const secrets = options.secrets ?? [];
  const base = { schemaVersion: 1, package: packageName ?? null, version: version ?? null };

  const lookup = await lookupRegistryVersion({
    packageName,
    version,
    secrets,
    npmRunner: options.npmRunner,
    npmExecutable: options.npmExecutable,
    registry: options.registry,
    viewTimeoutMs: options.viewTimeoutMs,
    cwd: options.cwd ?? root,
  });

  if (lookup.presence === 'unknown') {
    return {
      ...base,
      ok: false,
      exitCode: REGISTRY_EXIT_CODES.unknown,
      state: 'unknown',
      presence: 'unknown',
      code: lookup.code,
      ...(lookup.npmCode === undefined ? {} : { npmCode: lookup.npmCode }),
      message: redactSecrets(lookup.message, secrets),
      tarball: { state: 'not-checked', integrity: null },
      resumable: false,
    };
  }
  if (lookup.presence === 'absent') {
    return {
      ...base,
      ok: true,
      exitCode: REGISTRY_EXIT_CODES.absent,
      state: 'absent',
      presence: 'absent',
      code: lookup.code,
      message: redactSecrets(lookup.message, secrets),
      tarball: { state: 'not-checked', integrity: null },
      resumable: false,
    };
  }

  const tarball = await probeTarball(lookup.tarballUrl, {
    download: options.download ?? downloadBounded,
    maxBytes: options.maxTarballBytes ?? DEFAULT_MAX_TARBALL_BYTES,
    timeoutMs: options.tarballTimeoutMs ?? DEFAULT_TARBALL_TIMEOUT_MS,
    secrets,
  });
  const integrity = lookup.integrity ?? null;

  if (tarball.state === 'readable') {
    const result = {
      ...base,
      ok: true,
      exitCode: REGISTRY_EXIT_CODES.present,
      state: 'present',
      presence: 'present',
      code: 'version-present',
      message: `registry contains ${packageName}@${version}; dist.tarball is readable (${tarball.bytes} bytes)`,
      tarball: {
        state: 'readable',
        bytes: tarball.bytes,
        sha256: tarball.sha256,
        integrity,
      },
      resumable: false,
    };
    return result;
  }

  return {
    ...base,
    ok: false,
    exitCode: REGISTRY_EXIT_CODES.unreadable,
    state: 'unreadable',
    presence: 'present',
    code: 'tarball-unreadable',
    message: redactSecrets(`registry contains ${packageName}@${version} but its dist.tarball could not be retrieved: ${tarball.message}`, secrets),
    tarball: {
      state: 'unreadable',
      code: tarball.code,
      message: tarball.message,
      integrity,
    },
    resumable: false,
  };
}
