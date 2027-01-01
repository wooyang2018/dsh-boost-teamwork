#!/usr/bin/env node
// The only npm writer for this repository. Runs on the maintainer's machine:
// verifies an absent candidate, publishes exactly one tarball, waits up to ten
// minutes for readable metadata and a downloadable tarball whose content,
// integrity, and file list match, then installs the exact registry version in
// an isolated DSH. A version tag is created and pushed only after all of that
// succeeds and --push-tag was requested. Never bumps versions, commits, pushes
// branches, force-moves tags, or calls npm publish twice for the same version.
//
// Exit codes:
//   0 published/resumed and verified (or dry-run plan completed)
//   1 product/contract/content failure, npm publish rejected, install
//     verification failed, or tag conflict/push failure
//   2 invocation/environment failure (bad flags, unreadable repository,
//     registry state unknown before publish, missing tooling or DSH CLI)
//   4 npm accepted the version but it was not verified within the wait window
//     (distinct non-pass state; no tag is created or pushed)
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { isMain } from '../lib/entry.mjs';
import { packFresh } from '../lib/pack.mjs';
import { repoRoot } from '../lib/paths.mjs';
import { sha256Hex } from '../lib/tar.mjs';
import { redactDeep, redactSecrets, truncateText } from './diagnostics.mjs';
import { DEFAULT_MAX_TARBALL_BYTES, DEFAULT_TARBALL_TIMEOUT_MS, downloadBounded } from './http.mjs';
import { DEFAULT_PUBLISH_TIMEOUT_MS, prepareNpmPublish, runNpm, stripNpmTokenEnv } from './npm.mjs';
import { runPreflight } from './preflight.mjs';
import { lookupRegistryVersion } from './registry.mjs';
import { isValidVersion, parseReleaseTag, resolveDistTag, tagForVersion } from './semver.mjs';
import {
  buildContentManifest,
  canonicalPackageJsonFromTarball,
  compareTarballContents,
  verifyIntegrity,
  verifyPublishedTarball,
  verifyTarballBuffer,
} from './tarball.mjs';
import { verifyRegistryInstall } from './verify-registry-install.mjs';

export const EXIT_CODES = Object.freeze({
  success: 0,
  failure: 1,
  environment: 2,
  unverified: 4,
});

export const DEFAULT_VERIFY_TIMEOUT_MS = 10 * 60 * 1000;
export const DEFAULT_POLL_INTERVAL_MS = 5_000;

const COMMIT_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

export const USAGE = [
  'Usage: node tools/release/publish.mjs [options]',
  '  --tag <vX.Y.Z>       optional release tag; default is "v" + package.json version',
  '  --dist-tag <tag>     npm dist-tag; stable defaults to "latest"; prereleases require an explicit non-latest tag',
  '  --dry-run            run checks, pack, and registry queries only; never publish, push, or require npm write auth',
  '  --push-tag           create and push the annotated release tag only after publish and install verification succeed;',
  '                       never pushes branches and never force-moves or deletes tags',
  '  --root <dir>         repository root (default: this checkout)',
  '  --json               print one JSON result object to stdout',
  '  --help, -h           show this help',
  '',
  'Credentials: npm local auth is used when NPM_TOKEN is unset. When NPM_TOKEN is set it is passed only to the npm',
  'child environment; it is never written to config, argv, stdout, stderr, JSON, or errors. OTP arguments are not',
  'accepted. The tool never calls npm publish twice for the same version.',
  '',
  'Exit codes:',
  '  0  published/resumed and verified, or dry-run completed',
  '  1  product/contract/content failure, npm publish rejected, install verification failure, or tag conflict/push failure',
  '  2  invocation/environment failure (bad flags, unreadable repository, registry state unknown before publish,',
  '     missing tooling or DSH CLI)',
  '  4  npm accepted the version but verification did not complete (propagation timeout or install verification could not',
  '     run because tooling/DSH or registry state was unavailable); the immutable version is not republished and no tag is',
  '     created or pushed',
].join('\n');

class CliUsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CliUsageError';
  }
}

const VALUE_FLAGS = new Set(['tag', 'dist-tag', 'root']);

function parseCli(argv) {
  const options = { json: false, help: false, dryRun: false, pushTag: false };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === '--help' || token === '-h') {
      options.help = true;
      continue;
    }
    if (!token.startsWith('--')) throw new CliUsageError(`unknown argument: ${token}`);
    const equals = token.indexOf('=');
    const name = equals === -1 ? token.slice(2) : token.slice(2, equals);
    if (name === 'json' || name === 'dry-run' || name === 'push-tag') {
      if (equals !== -1) throw new CliUsageError(`--${name} does not take a value`);
      const key = name === 'json' ? 'json' : name === 'dry-run' ? 'dryRun' : 'pushTag';
      if (options[key]) throw new CliUsageError(`--${name} may only be given once`);
      options[key] = true;
      continue;
    }
    if (!VALUE_FLAGS.has(name)) throw new CliUsageError(`unknown argument: ${token}`);
    let value;
    if (equals !== -1) {
      value = token.slice(equals + 1);
    } else {
      value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) throw new CliUsageError(`--${name} requires a value`);
      index += 1;
    }
    if (value === '') throw new CliUsageError(`--${name} requires a value`);
    const key = name === 'dist-tag' ? 'distTag' : name;
    if (options[key] !== undefined) throw new CliUsageError(`--${name} may only be given once`);
    options[key] = value;
  }
  return options;
}

function defaultRunGit(args, { cwd, timeoutMs = 30_000, env } = {}) {
  const run = spawnSync('git', args, {
    cwd,
    env: stripNpmTokenEnv(env ?? process.env),
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: timeoutMs,
    maxBuffer: 4 * 1024 * 1024,
  });
  return {
    status: run.status ?? null,
    stdout: typeof run.stdout === 'string' ? run.stdout : '',
    stderr: typeof run.stderr === 'string' ? run.stderr : '',
    error: run.error ? { code: run.error.code ?? 'spawn-failed', message: run.error.message } : null,
    timedOut: run.error?.code === 'ETIMEDOUT',
  };
}

function summarizeRunFailure(run, secrets) {
  if (run === null || typeof run !== 'object') return 'runner returned no result';
  if (run.error) return `could not run: ${truncateText(redactSecrets(run.error.message ?? String(run.error), secrets), 400)}`;
  if (run.timedOut) return 'timed out';
  const chatter = `${typeof run.stderr === 'string' ? run.stderr : ''}\n${typeof run.stdout === 'string' ? run.stdout : ''}`.trim();
  const redacted = truncateText(redactSecrets(chatter, secrets), 500);
  return `status ${run.status ?? 'null'}${redacted === '' ? '' : `: ${redacted}`}`;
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

/**
 * Wait up to verifyTimeoutMs over two stages: readable registry metadata for
 * the exact version, then a downloadable tarball whose size, integrity, file
 * list, and content match the local tarball. Transient absence/unreadability
 * and network errors are retried; an explicit different version, invalid
 * tarball, integrity mismatch, or content mismatch stops immediately. Returns
 * { state: 'verified'|'accepted-unverified'|'content-mismatch'|
 *   'integrity-mismatch'|'invalid-remote'|'unexpected-version'|
 *   'invalid-metadata'|'invalid-tarball'|'invalid-local', ... }.
 */
export async function waitForPublishedTarball(options = {}) {
  const root = resolve(options.root ?? repoRoot);
  const {
    packageName,
    version,
    localTarballBuffer,
    secrets = [],
    npmRunner,
    npmExecutable,
    registry,
    viewTimeoutMs,
    download = downloadBounded,
    tarballTimeoutMs = DEFAULT_TARBALL_TIMEOUT_MS,
    maxTarballBytes = DEFAULT_MAX_TARBALL_BYTES,
    env,
    now = () => Date.now(),
    sleep = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms)),
    verifyTimeoutMs = DEFAULT_VERIFY_TIMEOUT_MS,
    pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  } = options;

  let localVerify;
  try {
    localVerify = verifyTarballBuffer(localTarballBuffer, { root });
  } catch (error) {
    return {
      state: 'invalid-local',
      code: 'local-tarball-invalid',
      message: `local tarball could not be inspected: ${redactSecrets(error?.message ?? String(error), secrets)}`,
      attempts: 0,
    };
  }
  if (!localVerify.ok) {
    return {
      state: 'invalid-local',
      code: 'local-tarball-invalid',
      message: `local tarball violates package rules: ${summarizeViolations(localVerify.violations)}`,
      attempts: 0,
    };
  }
  const localPkg = canonicalPackageJsonFromTarball(localTarballBuffer);

  const start = now();
  const deadline = start + verifyTimeoutMs;
  let attempts = 0;
  let last = { state: 'metadata-pending', message: `registry has not exposed ${packageName}@${version} yet` };
  const timeoutResult = () => ({
    state: 'accepted-unverified',
    code: 'verification-timeout',
    message: `npm accepted ${packageName}@${version} but it was not readable and verified within ${verifyTimeoutMs} ms (${attempts} attempt(s)); the version is immutable, so it was not republished and no tag was created or pushed`,
    attempts,
    last,
  });

  for (;;) {
    attempts += 1;
    const lookup = await lookupRegistryVersion({
      packageName,
      version,
      secrets,
      npmRunner,
      npmExecutable,
      registry,
      viewTimeoutMs,
      cwd: root,
      env,
    });
    if (lookup.presence === 'present') {
      if (typeof lookup.tarballUrl !== 'string' || lookup.tarballUrl === '') {
        last = { state: 'tarball-pending', message: `metadata for ${packageName}@${version} has no dist.tarball yet` };
      } else {
        let downloaded = null;
        let downloadError = null;
        try {
          downloaded = await download(lookup.tarballUrl, {
            maxBytes: maxTarballBytes,
            timeoutMs: tarballTimeoutMs,
            secrets,
          });
        } catch (error) {
          downloadError = error;
        }
        if (downloadError !== null) {
          const code = typeof downloadError?.code === 'string' ? downloadError.code : 'download-failed';
          const message = redactSecrets(downloadError?.message ?? String(downloadError), secrets);
          if (code === 'invalid-url' || code === 'too-large') {
            return {
              state: 'invalid-tarball',
              code,
              message: `registry tarball cannot be accepted (${code}): ${message}`,
              attempts,
            };
          }
          last = { state: 'tarball-pending', code, message: `registry tarball is not readable yet (${code}): ${message}` };
        } else {
          const buffer = Buffer.isBuffer(downloaded?.buffer) ? downloaded.buffer : null;
          if (buffer === null) {
            last = { state: 'tarball-pending', code: 'invalid-download-result', message: 'tarball download returned no bytes' };
          } else {
            const integrity = verifyIntegrity(buffer, lookup.integrity ?? null);
            if (integrity.present && !integrity.ok) {
              return {
                state: 'integrity-mismatch',
                code: 'integrity-mismatch',
                message: `downloaded tarball for ${packageName}@${version} does not match registry dist.integrity; refusing to continue and never republishing this version`,
                attempts,
              };
            }
            let remoteVerify;
            try {
              remoteVerify = verifyTarballBuffer(buffer, { root });
            } catch (error) {
              return {
                state: 'invalid-remote',
                code: 'verify-failed',
                message: `registry tarball could not be inspected: ${redactSecrets(error?.message ?? String(error), secrets)}`,
                attempts,
              };
            }
            if (!remoteVerify.ok) {
              return {
                state: 'invalid-remote',
                code: 'invalid-remote',
                message: `registry tarball for ${packageName}@${version} violates package rules: ${summarizeViolations(remoteVerify.violations)}; refusing to continue and never republishing this version`,
                attempts,
              };
            }
            const remotePkg = canonicalPackageJsonFromTarball(buffer);
            let comparison;
            try {
              comparison = compareTarballContents(localVerify, remoteVerify, {
                localOverrides: localPkg === null ? {} : { 'package.json': localPkg },
                remoteOverrides: remotePkg === null ? {} : { 'package.json': remotePkg },
              });
            } catch (error) {
              return {
                state: 'invalid-remote',
                code: 'compare-failed',
                message: `registry tarball content could not be compared: ${redactSecrets(error?.message ?? String(error), secrets)}`,
                attempts,
              };
            }
            if (!comparison.ok) {
              return {
                state: 'content-mismatch',
                code: 'content-mismatch',
                message: `registry tarball content differs from the published local package: ${summarizeDifferences(comparison.differences)}; refusing to continue and never republishing this version`,
                differences: comparison.differences.slice(0, 20).map((difference) => ({
                  kind: difference.kind,
                  path: difference.path,
                })),
                attempts,
              };
            }
            return {
              state: 'verified',
              code: 'ok',
              message: `registry tarball for ${packageName}@${version} is readable, content-identical to the local tarball, and passed integrity verification (${attempts} attempt(s))`,
              attempts,
              tarball: {
                localSha256: sha256Hex(localTarballBuffer),
                remoteSha256: sha256Hex(buffer),
                bytes: buffer.length,
                integrity: lookup.integrity ?? null,
                integrityVerified: integrity.present ? integrity.ok : null,
                contentDigest: comparison.remote.digest,
                localContentDigest: comparison.local.digest,
                fileCount: comparison.remote.fileCount,
                totalBytes: comparison.remote.totalBytes,
              },
            };
          }
        }
      }
    } else if (lookup.presence === 'absent') {
      last = { state: 'metadata-pending', code: lookup.code, message: lookup.message };
    } else {
      const immediate = lookup.code === 'unexpected-version'
        || lookup.code === 'malformed-output'
        || lookup.code === 'invalid-package-name'
        || lookup.code === 'invalid-version';
      if (immediate) {
        return {
          state: lookup.code === 'unexpected-version' ? 'unexpected-version' : 'invalid-metadata',
          code: lookup.code,
          message: lookup.message,
          attempts,
        };
      }
      last = { state: 'metadata-pending', code: lookup.code, message: lookup.message };
    }

    const current = now();
    if (current >= deadline) return timeoutResult();
    await sleep(Math.max(1, Math.min(pollIntervalMs, deadline - current)));
  }
}

function parseRemoteTagRefs(stdout, tag) {
  let tagSha = null;
  let peeled = null;
  for (const line of String(stdout ?? '').split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 2) continue;
    const [sha, ref] = parts;
    if (!COMMIT_RE.test(sha)) continue;
    if (ref === `refs/tags/${tag}^{}`) peeled = sha;
    else if (ref === `refs/tags/${tag}`) tagSha = sha;
  }
  if (tagSha === null && peeled === null) return { exists: false, commit: null };
  return { exists: true, commit: peeled ?? tagSha };
}

function readAcceptedMarker(statePath, options) {
  const read = options.readStateFile ?? ((filePath) => readFileSync(filePath, 'utf8'));
  let content;
  try {
    content = read(statePath);
  } catch (error) {
    if (error?.code === 'ENOENT') return { ok: true, record: null };
    return { ok: false, message: `unable to read publish state marker: ${error?.message ?? String(error)}` };
  }
  if (typeof content !== 'string' || content.trim() === '') return { ok: true, record: null };
  let parsed;
  try {
    parsed = JSON.parse(content);
  } catch (error) {
    return { ok: false, message: `publish state marker is not valid JSON: ${error?.message ?? String(error)}` };
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, message: 'publish state marker must contain a JSON object' };
  }
  return { ok: true, record: parsed };
}

function writeAcceptedMarker(statePath, record, options) {
  const write = options.writeStateFile ?? ((filePath, content) => {
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, content);
  });
  write(statePath, `${JSON.stringify(record, null, 2)}\n`);
}

/**
 * Create and push an annotated release tag only when it is safe. Checks the
 * verified HEAD and existing local/remote tag targets first; an existing tag
 * on the same verified commit reports completion, while any tag pointing
 * elsewhere is a conflict. Never force-pushes, moves, or deletes tags and
 * never pushes branches. `runGit` is a thin injectable runner.
 */
export async function ensureReleaseTag(options = {}) {
  const { root, tag, version, expectedCommit = null, runGit = defaultRunGit, env, secrets = [] } = options;
  const callGit = async (args) => {
    try {
      const run = await runGit(args, { cwd: root });
      if (run === null || typeof run !== 'object') {
        return { status: null, stdout: '', stderr: '', error: { code: 'no-result', message: 'git runner returned no result' } };
      }
      return run;
    } catch (error) {
      return { status: null, stdout: '', stderr: '', error: { code: 'git-runner-error', message: error?.message ?? String(error) } };
    }
  };
  const environmentFailure = (message, code = 'tag-environment-failed') => ({
    ok: false,
    requested: true,
    action: 'failed',
    state: code,
    exitCode: EXIT_CODES.environment,
    tag,
    message: redactSecrets(message, secrets),
  });
  const conflict = (message, extra = {}) => ({
    ok: false,
    requested: true,
    action: 'refused',
    state: 'tag-conflict',
    exitCode: EXIT_CODES.failure,
    tag,
    message: redactSecrets(message, secrets),
    ...extra,
  });

  const headRun = await callGit(['rev-parse', '--verify', 'HEAD']);
  if (headRun.error || headRun.timedOut) return environmentFailure(`unable to resolve HEAD before tagging: ${headRun.error?.message ?? 'git failed'}`);
  if (headRun.status !== 0) return environmentFailure(`unable to resolve HEAD before tagging (git exited ${headRun.status ?? 'null'})`);
  const head = String(headRun.stdout ?? '').trim();
  if (!COMMIT_RE.test(head)) return environmentFailure('git rev-parse HEAD returned an unexpected commit id');
  if (expectedCommit !== null && head !== expectedCommit) {
    return conflict(`HEAD ${head} changed after verification (expected ${expectedCommit}); refusing to tag`, { commit: head });
  }

  const localRun = await callGit(['rev-parse', '--verify', '--quiet', `refs/tags/${tag}^{commit}`]);
  let localCommit = null;
  if (localRun.error || localRun.timedOut) return environmentFailure(`unable to resolve local tag ${tag}: ${localRun.error?.message ?? 'git failed'}`);
  if (localRun.status === 0) {
    localCommit = String(localRun.stdout ?? '').trim();
    if (!COMMIT_RE.test(localCommit)) return environmentFailure(`local tag ${tag} resolved to an unexpected commit id`);
  } else if (localRun.status !== 1) {
    return environmentFailure(`unable to determine local tag ${tag} state (git exited ${localRun.status ?? 'null'})`);
  }

  // List all tags so annotated tags include their peeled commit line; passing
  // an exact ref pattern suppresses the peeled `^{}` line in git.
  const remoteRun = await callGit(['ls-remote', '--tags', 'origin']);
  if (remoteRun.error || remoteRun.timedOut) return environmentFailure(`unable to list remote tag ${tag}: ${remoteRun.error?.message ?? 'git failed'}`);
  if (remoteRun.status !== 0) {
    const detail = truncateText(redactSecrets(String(remoteRun.stderr ?? '').trim(), secrets), 300);
    return environmentFailure(`unable to list remote tag ${tag} (git exited ${remoteRun.status ?? 'null'}${detail === '' ? '' : `: ${detail}`})`, 'tag-remote-query-failed');
  }
  const remote = parseRemoteTagRefs(remoteRun.stdout, tag);

  if (localCommit !== null && localCommit !== head) {
    return conflict(`local tag ${tag} already points to ${localCommit}, not verified commit ${head}; refusing to move or delete it`, {
      commit: head,
      localCommit,
      remoteCommit: remote.commit,
    });
  }
  if (remote.exists && remote.commit !== head) {
    return conflict(`remote tag ${tag} on origin points to ${remote.commit ?? 'an unknown object'}, not verified commit ${head}; refusing to force or move it`, {
      commit: head,
      localCommit,
      remoteCommit: remote.commit,
    });
  }
  if ((localCommit === head || localCommit === null) && remote.exists && remote.commit === head) {
    return {
      ok: true,
      requested: true,
      action: 'already-present',
      state: 'tag-present',
      exitCode: EXIT_CODES.success,
      tag,
      commit: head,
      localCommit,
      remoteCommit: remote.commit,
      message: `tag ${tag} already points to verified commit ${head}; no tag was created or pushed`,
    };
  }

  let created = false;
  if (localCommit === null) {
    const createRun = await callGit(['tag', '-a', tag, '-m', `Release ${version}`, head]);
    if (createRun.error || createRun.timedOut) return environmentFailure(`unable to create annotated tag ${tag}: ${createRun.error?.message ?? 'git failed'}`);
    if (createRun.status !== 0) {
      const detail = truncateText(redactSecrets(String(createRun.stderr ?? '').trim(), secrets), 300);
      return {
        ok: false,
        requested: true,
        action: 'create-failed',
        state: 'tag-create-failed',
        exitCode: EXIT_CODES.failure,
        tag,
        commit: head,
        message: redactSecrets(`unable to create annotated tag ${tag} (git exited ${createRun.status ?? 'null'}${detail === '' ? '' : `: ${detail}`})`, secrets),
      };
    }
    created = true;
  }

  const pushRun = await callGit(['push', 'origin', `refs/tags/${tag}`]);
  if (pushRun.error || pushRun.timedOut) {
    return {
      ok: false,
      requested: true,
      action: 'push-failed',
      state: 'tag-push-failed',
      exitCode: EXIT_CODES.environment,
      tag,
      commit: head,
      created,
      message: redactSecrets(`unable to push tag ${tag}: ${pushRun.error?.message ?? 'git failed'}; tag was not forced`, secrets),
    };
  }
  if (pushRun.status !== 0) {
    const detail = truncateText(redactSecrets(String(pushRun.stderr ?? '').trim(), secrets), 300);
    return {
      ok: false,
      requested: true,
      action: 'push-failed',
      state: 'tag-push-failed',
      exitCode: EXIT_CODES.failure,
      tag,
      commit: head,
      created,
      message: redactSecrets(`unable to push tag ${tag} (git exited ${pushRun.status ?? 'null'}${detail === '' ? '' : `: ${detail}`}); tag was not forced`, secrets),
    };
  }
  return {
    ok: true,
    requested: true,
    action: created ? 'created-and-pushed' : 'pushed',
    state: 'tag-pushed',
    exitCode: EXIT_CODES.success,
    tag,
    commit: head,
    created,
    message: created ? `created and pushed annotated tag ${tag} at ${head}` : `pushed existing verified tag ${tag} at ${head}`,
  };
}

/**
 * Publish or resume the release of package.json's version. All external seams
 * are injectable: { root, tag, distTag, dryRun, pushTag, env, secrets,
 *   readFile, readFileBuffer, runGit, npmRunner, npmExecutable, registry,
 *   viewTimeoutMs, download, tarballTimeoutMs, maxTarballBytes, pack,
 *   verifyTarball, verifyLocal, verifyRemote, checkDocs, runTests,
 *   verifyPublishedTarball, npmPublish, verifyInstall, dshCli, now, sleep,
 *   verifyTimeoutMs, pollIntervalMs }.
 */
export async function runPublish(options = {}) {
  const root = resolve(options.root ?? repoRoot);
  const env = options.env ?? process.env;
  const token = typeof env?.NPM_TOKEN === 'string' && env.NPM_TOKEN !== '' ? env.NPM_TOKEN : null;
  const secrets = [...(Array.isArray(options.secrets) ? options.secrets : []), ...(token === null ? [] : [token])];
  const dryRun = options.dryRun === true;
  const pushTag = options.pushTag === true;
  const now = options.now ?? (() => Date.now());
  const sleep = options.sleep ?? ((ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms)));
  const verifyTimeoutMs = options.verifyTimeoutMs ?? DEFAULT_VERIFY_TIMEOUT_MS;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const readFile = options.readFile ?? ((filePath) => readFileSync(filePath, 'utf8'));
  const readFileBuffer = options.readFileBuffer ?? ((filePath) => readFileSync(filePath));
  const gitRunner = options.runGit ?? defaultRunGit;
  const download = options.download ?? downloadBounded;
  const pack = options.pack ?? ((packOptions) => packFresh(packOptions));
  const statePath = options.statePath ?? join(root, '.tmp', 'release', 'publish-accepted.json');

  let packageName = null;
  let version = null;
  let tag = null;
  let distTag = null;
  const events = [];
  const addEvent = (step, status, message, extra = {}) => {
    events.push({
      step,
      status,
      message: truncateText(redactSecrets(message, secrets), 1000),
      ...extra,
    });
  };
  const finish = (exitCode, state, message, partial = {}) => redactDeep({
    schemaVersion: 1,
    ok: exitCode === 0,
    exitCode,
    state,
    dryRun,
    pushTag,
    package: packageName,
    version,
    tag,
    distTag,
    events,
    ...partial,
    message: truncateText(redactSecrets(message, secrets), 1200),
  }, secrets);

  // Local manifest identity is needed before the first registry lookup.
  let manifest;
  try {
    manifest = JSON.parse(readFile(join(root, 'package.json')));
  } catch (error) {
    return finish(EXIT_CODES.failure, 'invalid-local', `unable to read package.json: ${error?.message ?? String(error)}`);
  }
  if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return finish(EXIT_CODES.failure, 'invalid-local', 'package.json must contain a JSON object');
  }
  packageName = typeof manifest.name === 'string' && manifest.name !== '' ? manifest.name : null;
  version = typeof manifest.version === 'string' && isValidVersion(manifest.version) ? manifest.version : null;
  if (packageName === null || version === null) {
    return finish(EXIT_CODES.failure, 'invalid-local', 'package.json must declare a non-empty name and a valid SemVer version');
  }

  if (options.tag !== undefined && options.tag !== null && options.tag !== '') {
    const parsedTag = parseReleaseTag(options.tag);
    if (parsedTag === null) {
      return finish(EXIT_CODES.environment, 'invalid-tag', `--tag must be "v" followed by a valid SemVer version; got ${JSON.stringify(options.tag)}`);
    }
    if (parsedTag.version !== version) {
      return finish(EXIT_CODES.failure, 'invalid-local', `release tag "${options.tag}" does not match package.json version "${tagForVersion(version)}"`);
    }
    tag = options.tag;
  } else {
    tag = tagForVersion(version);
  }
  const distTagResult = resolveDistTag({ version, distTag: options.distTag });
  if (!distTagResult.ok) {
    return finish(EXIT_CODES.failure, 'invalid-dist-tag', distTagResult.failures.map((failure) => failure.message).join('; '));
  }
  distTag = distTagResult.distTag;
  addEvent('local.identity', 'pass', `candidate ${packageName}@${version} (tag ${tag}, dist-tag ${distTag})`);

  const preflightBase = {
    root,
    version,
    tag,
    distTag,
    secrets,
    env,
    readFile,
    readBuffer: options.readBuffer,
    statFile: options.statFile,
    runGit: gitRunner,
    npmRunner: options.npmRunner,
    npmExecutable: options.npmExecutable,
    registry: options.registry,
    viewTimeoutMs: options.viewTimeoutMs,
    checkDocs: options.checkDocs,
    runTests: options.runTests,
    pack: options.pack,
    verifyTarball: options.verifyTarball,
    skipTests: options.skipTests === true,
  };
  const verifyInstall = options.verifyInstall ?? verifyRegistryInstall;
  const dshCli = options.dshCli ?? (typeof env.DSH_CLI === 'string' && env.DSH_CLI !== '' ? env.DSH_CLI : undefined);

  const runInstallVerification = async (context) => {
    let installResult;
    try {
      installResult = await verifyInstall({
        root,
        packageName,
        version,
        dshCli,
        secrets,
      });
    } catch (error) {
      addEvent('install.verify', 'error', `isolated DSH install verification could not run: ${error?.message ?? String(error)}`);
      return {
        failed: finish(EXIT_CODES.environment, 'install-environment-failed', `isolated DSH install verification could not run: ${error?.message ?? String(error)}`, context),
      };
    }
    if (installResult === null || typeof installResult !== 'object' || typeof installResult.ok !== 'boolean' || typeof installResult.exitCode !== 'number') {
      addEvent('install.verify', 'error', 'isolated DSH install verifier returned an unexpected result');
      return {
        failed: finish(EXIT_CODES.environment, 'install-environment-failed', 'isolated DSH install verifier returned an unexpected result', context),
      };
    }
    addEvent(
      'install.verify',
      installResult.ok && installResult.exitCode === 0 ? 'pass' : 'fail',
      installResult.message ?? (installResult.ok ? 'isolated DSH install verified' : 'isolated DSH install verification failed'),
    );
    if (!installResult.ok || installResult.exitCode !== 0) {
      const incomplete = installResult.exitCode === 2 || installResult.exitCode === 3;
      const exitCode = incomplete ? EXIT_CODES.unverified : EXIT_CODES.failure;
      const state = incomplete ? 'accepted-unverified' : 'install-failed';
      return {
        failed: finish(
          exitCode,
          state,
          installResult.message ?? (incomplete
            ? 'npm accepted the version but isolated DSH install verification could not complete; refusing to create or push a tag'
            : 'isolated DSH install verification did not pass; refusing to create or push a tag'),
          { ...context, install: installResult },
        ),
      };
    }
    return { installResult };
  };

  const runTagStep = async (context, commit) => {
    let tagResult = { requested: pushTag, action: 'not-requested', state: 'tag-not-requested', tag, commit, ok: true, message: 'tag creation and push not requested' };
    if (pushTag) {
      tagResult = await ensureReleaseTag({
        root,
        tag,
        version,
        expectedCommit: commit ?? null,
        runGit: gitRunner,
        env,
        secrets,
      });
      addEvent('tag', tagResult.ok ? 'pass' : 'fail', tagResult.message ?? `tag ${tag}: ${tagResult.state ?? 'unknown'}`);
      if (!tagResult.ok) {
        return {
          failed: finish(
            tagResult.exitCode ?? EXIT_CODES.failure,
            tagResult.state ?? 'tag-failed',
            tagResult.message ?? 'unable to create or push the release tag',
            { ...context, tagResult },
          ),
        };
      }
    }
    return { tagResult };
  };

  // 1. Initial exact-version lookup separates first publish from resume.
  const lookup = await lookupRegistryVersion({
    packageName,
    version,
    secrets,
    npmRunner: options.npmRunner,
    npmExecutable: options.npmExecutable,
    registry: options.registry,
    viewTimeoutMs: options.viewTimeoutMs,
    cwd: root,
    env,
  });
  if (lookup.presence === 'unknown') {
    addEvent('registry.lookup', 'error', `registry state is unknown before publish: ${lookup.message}`);
    return finish(
      EXIT_CODES.environment,
      'registry-unknown',
      `registry state for ${packageName}@${version} could not be determined before publish; refusing to treat it as absent`,
      { registry: { state: 'unknown', code: lookup.code, message: lookup.message } },
    );
  }
  addEvent(
    'registry.lookup',
    'pass',
    lookup.presence === 'present'
      ? `registry already contains ${packageName}@${version}; checking resumable content instead of publishing`
      : `registry reports ${packageName}@${version} as absent (confirmed 404)`,
  );

  if (lookup.presence === 'present') {
    // 2a. Existing version: local checks without a second pack, then content match.
    const preflight = await runPreflight({ ...preflightBase, mode: 'existing', skipPack: true });
    addEvent('preflight', preflight.exitCode === 0 ? 'pass' : 'fail', `local checks for existing ${packageName}@${version} ${preflight.exitCode === 0 ? 'passed' : 'failed'} (exit ${preflight.exitCode})`);
    if (preflight.exitCode !== 0) {
      return finish(
        preflight.exitCode,
        'local-checks-failed',
        `local checks failed for existing ${packageName}@${version}; refusing to resume or publish`,
        { preflight },
      );
    }

    const verifyPublished = options.verifyPublishedTarball ?? verifyPublishedTarball;
    let published;
    try {
      published = await verifyPublished({
        root,
        version,
        tag,
        secrets,
        pack,
        verifyLocal: options.verifyLocal,
        verifyRemote: options.verifyRemote,
        npmRunner: options.npmRunner,
        npmExecutable: options.npmExecutable,
        registry: options.registry,
        viewTimeoutMs: options.viewTimeoutMs,
        download,
        tarballTimeoutMs: options.tarballTimeoutMs,
        maxTarballBytes: options.maxTarballBytes,
        env,
      });
    } catch (error) {
      addEvent('registry.tarball', 'error', `published tarball verification could not run: ${error?.message ?? String(error)}`);
      return finish(
        EXIT_CODES.environment,
        'verification-environment',
        `published tarball verification could not run: ${error?.message ?? String(error)}`,
        { preflight },
      );
    }
    if (published === null || typeof published !== 'object' || typeof published.state !== 'string') {
      addEvent('registry.tarball', 'error', 'published tarball verification returned an unexpected result');
      return finish(EXIT_CODES.environment, 'verification-environment', 'published tarball verification returned an unexpected result', { preflight });
    }
    addEvent('registry.tarball', published.state === 'match' ? 'pass' : 'fail', published.message ?? `registry tarball state ${published.state}`);
    if (published.state !== 'match') {
      if (published.state === 'unknown') {
        return finish(EXIT_CODES.environment, 'registry-unknown', published.message ?? 'registry state is unknown while verifying the published tarball', { preflight, verification: published });
      }
      if (published.state === 'environment') {
        return finish(EXIT_CODES.environment, 'verification-environment', published.message ?? 'published tarball verification could not run', { preflight, verification: published });
      }
      if (published.state === 'absent') {
        return finish(EXIT_CODES.failure, 'registry-inconsistent', 'registry version disappeared between lookup and tarball verification; refusing to publish', { preflight, verification: published });
      }
      return finish(
        EXIT_CODES.failure,
        `present-${published.state}`,
        published.message ?? `existing ${packageName}@${version} cannot be resumed (${published.state}); refusing to publish`,
        { preflight, verification: published },
      );
    }
    if (dryRun) {
      return finish(
        EXIT_CODES.success,
        'dry-run-would-resume',
        `existing ${packageName}@${version} matches the local package; dry-run would resume install verification without npm publish`,
        { preflight, verification: published, action: 'dry-run-resume' },
      );
    }

    // 3. Resume verification with the existing readable, content-identical version.
    const install = await runInstallVerification({ preflight, verification: published });
    if (install.failed !== undefined) return install.failed;
    const tagStep = await runTagStep({ preflight, verification: published, install: install.installResult }, preflight.git?.commit ?? null);
    if (tagStep.failed !== undefined) return tagStep.failed;
    return finish(
      EXIT_CODES.success,
      'resumed-verified',
      `existing ${packageName}@${version} matches the local package; skipped npm publish and verified isolated DSH install`,
      { preflight, verification: published, install: install.installResult, tagResult: tagStep.tagResult, action: 'resume' },
    );
  }

  // 2b. Absent version: full candidate preflight, then at most one npm publish.
  // A local marker records a version npm already accepted so a rerun can never
  // call npm publish again while registry metadata is still propagating.
  const marker = readAcceptedMarker(statePath, options);
  if (!marker.ok) {
    addEvent('state.marker', 'error', marker.message);
    return finish(EXIT_CODES.environment, 'state-unreadable', marker.message);
  }
  const priorAcceptance = marker.record !== null
    && marker.record.package === packageName
    && marker.record.version === version;
  const preflight = await runPreflight({ ...preflightBase, mode: 'candidate', skipPack: false });
  addEvent('preflight', preflight.exitCode === 0 ? 'pass' : 'fail', `candidate preflight for ${packageName}@${version} ${preflight.exitCode === 0 ? 'passed' : 'failed'} (exit ${preflight.exitCode})`);
  if (preflight.exitCode !== 0) {
    return finish(
      preflight.exitCode,
      'preflight-failed',
      `candidate preflight failed for ${packageName}@${version}; refusing to publish`,
      { preflight },
    );
  }
  if (dryRun) {
    if (priorAcceptance) {
      return finish(
        EXIT_CODES.success,
        'dry-run-would-verify-pending',
        `npm previously accepted ${packageName}@${version}; dry-run would wait for metadata and verify without publishing again`,
        { preflight, action: 'dry-run-resume' },
      );
    }
    return finish(
      EXIT_CODES.success,
      'dry-run-would-publish',
      `candidate preflight passed for absent ${packageName}@${version}; dry-run did not publish, install, or push anything`,
      { preflight, action: 'dry-run-publish' },
    );
  }

  const tarballPath = preflight.tarball?.path;
  if (typeof tarballPath !== 'string' || tarballPath === '') {
    addEvent('local.tarball', 'error', 'candidate preflight returned no fresh tarball path');
    return finish(EXIT_CODES.environment, 'pack-missing', 'candidate preflight did not produce a tarball to publish', { preflight });
  }
  let localBuffer;
  try {
    localBuffer = readFileBuffer(tarballPath);
  } catch (error) {
    return finish(EXIT_CODES.environment, 'local-tarball-unreadable', `fresh tarball could not be read: ${error?.message ?? String(error)}`, { preflight });
  }
  if (!Buffer.isBuffer(localBuffer)) {
    return finish(EXIT_CODES.environment, 'local-tarball-unreadable', 'fresh tarball reader returned no bytes', { preflight });
  }
  let localVerify;
  try {
    localVerify = verifyTarballBuffer(localBuffer, { root });
  } catch (error) {
    return finish(EXIT_CODES.environment, 'local-tarball-invalid', `fresh tarball could not be inspected: ${error?.message ?? String(error)}`, { preflight });
  }
  if (!localVerify.ok) {
    return finish(EXIT_CODES.failure, 'local-tarball-invalid', `fresh tarball violates package rules: ${summarizeViolations(localVerify.violations)}`, { preflight });
  }
  const localPackageJson = canonicalPackageJsonFromTarball(localBuffer);
  let localManifest;
  try {
    localManifest = buildContentManifest(localVerify, {
      overrides: localPackageJson === null ? {} : { 'package.json': localPackageJson },
    });
  } catch (error) {
    return finish(EXIT_CODES.environment, 'local-tarball-invalid', `fresh tarball content manifest could not be built: ${error?.message ?? String(error)}`, { preflight });
  }
  if (priorAcceptance && typeof marker.record.contentDigest === 'string' && marker.record.contentDigest !== localManifest.digest) {
    addEvent('npm.publish', 'skip', 'npm already accepted this version; the current local tarball content differs from that accepted publish');
    return finish(
      EXIT_CODES.failure,
      'accepted-mismatch',
      `current local tarball content (${localManifest.digest}) differs from the tarball previously accepted by npm (${marker.record.contentDigest}); the version is immutable and must not be republished`,
      { preflight },
    );
  }
  addEvent('local.tarball', 'pass', `publishing exact verified tarball ${tarballPath} (${localBuffer.length} bytes)`);

  // Publish exactly once. A failed/timed-out publish is never retried here, and
  // a prior accepted publish recorded in the marker is never repeated.
  if (priorAcceptance) {
    addEvent('npm.publish', 'skip', `npm already accepted ${packageName}@${version} in a previous run; waiting for metadata and resuming verification without republishing`);
  } else {
    const prepared = prepareNpmPublish({ tarball: tarballPath, distTag, env });
    const npmPublish = options.npmPublish ?? ((request) => runNpm(request.args, {
      executable: options.npmExecutable,
      cwd: root,
      env: request.env,
      timeoutMs: options.publishTimeoutMs ?? DEFAULT_PUBLISH_TIMEOUT_MS,
    }));
    let publishRun;
    try {
      publishRun = await npmPublish({
        args: prepared.args,
        env: prepared.env,
        cwd: root,
        packageName,
        version,
        distTag,
        tarball: tarballPath,
      });
    } catch (error) {
      addEvent('npm.publish', 'fail', `npm publish could not run: ${error?.message ?? String(error)}`);
      return finish(
        EXIT_CODES.failure,
        'publish-failed',
        `npm publish could not run: ${error?.message ?? String(error)}; it was not retried, and the version must never be published twice`,
        { preflight },
      );
    }
    const publishAccepted = publishRun !== null && typeof publishRun === 'object'
      && !publishRun.error && !publishRun.timedOut && publishRun.status === 0;
    if (!publishAccepted) {
      const failure = summarizeRunFailure(publishRun, secrets);
      addEvent('npm.publish', 'fail', `npm publish did not succeed: ${failure}`);
      return finish(
        EXIT_CODES.failure,
        'publish-failed',
        `npm publish did not succeed (${failure}); it was not retried, and the version must never be published twice`,
        { preflight },
      );
    }
    addEvent('npm.publish', 'pass', `npm accepted ${packageName}@${version} from the exact tarball ${tarballPath}`);
    try {
      writeAcceptedMarker(statePath, {
        schemaVersion: 1,
        package: packageName,
        version,
        tag,
        distTag,
        contentDigest: localManifest.digest,
        tarballSha256: sha256Hex(localBuffer),
        status: 'accepted-unverified',
        acceptedAt: new Date(now()).toISOString(),
      }, options);
      addEvent('state.marker', 'pass', `recorded accepted publish state for ${packageName}@${version}`);
    } catch (error) {
      addEvent('state.marker', 'error', `unable to record accepted publish state: ${error?.message ?? String(error)}`);
    }
  }

  // 4-5. Wait for readable metadata and content-identical tarball (10 minute cap).
  const verification = await waitForPublishedTarball({
    root,
    packageName,
    version,
    localTarballBuffer: localBuffer,
    secrets,
    npmRunner: options.npmRunner,
    npmExecutable: options.npmExecutable,
    registry: options.registry,
    viewTimeoutMs: options.viewTimeoutMs,
    download,
    tarballTimeoutMs: options.tarballTimeoutMs,
    maxTarballBytes: options.maxTarballBytes,
    env,
    now,
    sleep,
    verifyTimeoutMs,
    pollIntervalMs,
  });
  addEvent(
    'registry.propagation',
    verification.state === 'verified' ? 'pass' : 'fail',
    verification.message ?? `registry verification state ${verification.state}`,
    { attempts: verification.attempts ?? null },
  );
  if (verification.state !== 'verified') {
    if (verification.state === 'accepted-unverified') {
      return finish(EXIT_CODES.unverified, 'accepted-unverified', verification.message, { preflight, verification });
    }
    if (verification.state === 'invalid-local') {
      return finish(EXIT_CODES.failure, 'local-tarball-invalid', verification.message, { preflight, verification });
    }
    return finish(
      EXIT_CODES.failure,
      verification.state,
      verification.message ?? `published version could not be verified (${verification.state})`,
      { preflight, verification },
    );
  }

  const install = await runInstallVerification({ preflight, verification });
  if (install.failed !== undefined) return install.failed;
  const tagStep = await runTagStep({ preflight, verification, install: install.installResult }, preflight.git?.commit ?? null);
  if (tagStep.failed !== undefined) return tagStep.failed;
  return finish(
    EXIT_CODES.success,
    'published-verified',
    `published and verified ${packageName}@${version} from the exact tarball; isolated DSH install passed${tagStep.tagResult.action === 'not-requested' ? '' : `; tag ${tagStep.tagResult.action}`}`,
    { preflight, verification, install: install.installResult, tagResult: tagStep.tagResult, action: 'publish' },
  );
}

export function formatResult(result) {
  const lines = result.events.map((event) => `[${event.status.toUpperCase()}] ${event.step}: ${event.message}`);
  lines.push(
    `publish: ${result.ok ? 'pass' : 'fail'} (${result.state}; ${result.package ?? '(unknown package)'}@${result.version ?? '(unknown version)'}, tag ${result.tag ?? '(none)'}, dist-tag ${result.distTag ?? '(none)'}; exit ${result.exitCode})${result.message === '' ? '' : `: ${result.message}`}`,
  );
  return `${lines.join('\n')}\n`;
}

/**
 * Run the CLI. `dependencies` is injected by tests (git/npm/registry/install/
 * clock seams). Unknown flags including any OTP argument fail with exit 2.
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
    io.stderr.write(`publish: ${error.message}\n${USAGE}\n`);
    return EXIT_CODES.environment;
  }
  if (options.help) {
    io.stdout.write(`${USAGE}\n`);
    return EXIT_CODES.success;
  }
  try {
    const root = options.root === undefined ? repoRoot : resolve(options.root);
    const request = { ...dependencies, root };
    if (options.tag !== undefined) request.tag = options.tag;
    if (options.distTag !== undefined) request.distTag = options.distTag;
    if (options.dryRun) request.dryRun = true;
    if (options.pushTag) request.pushTag = true;
    const result = await runPublish(request);
    if (options.json) {
      io.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      io.stdout.write(formatResult(result));
    }
    return result.exitCode;
  } catch (error) {
    io.stderr.write(`publish: ${redactSecrets(error?.message ?? String(error))}\n`);
    return EXIT_CODES.environment;
  }
}

if (isMain(import.meta.url)) {
  process.exitCode = await main();
}
