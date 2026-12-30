#!/usr/bin/env node
// Preflight release checks: version/tag/host drift, dist-tag policy, clean git
// state (detached HEAD supported), docs, tests, and a fresh pack verified by
// tools/pack/verify-pack.mjs. Never bumps a version, commits, publishes, or
// treats an unavailable tool as success.
//
// Exit codes:
//   0 pass (all required checks passed; --skip-tests skips docs/tests explicitly)
//   1 product/contract failure (version, tag, host drift, dist-tag, dirty tree,
//     docs, tests, or tarball verification)
//   2 environment failure (git/npm/pnpm/tests/docs could not be run)
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { checkDocumentation } from '../lib/docs.mjs';
import { isMain } from '../lib/entry.mjs';
import { PackError, packFresh } from '../lib/pack.mjs';
import { repoRoot } from '../lib/paths.mjs';
import { sha256Hex } from '../lib/tar.mjs';
import { verifyTarball } from '../pack/verify-pack.mjs';
import { redactSecrets, truncateText } from './diagnostics.mjs';
import { parseSemver, resolveDistTag } from './semver.mjs';
import { checkVersionIdentity } from './version.mjs';

export const USAGE = [
  'Usage: node tools/release/preflight.mjs [options]',
  '  --tag <vX.Y.Z>       optional release tag; must match package.json version',
  '  --version <X.Y.Z>    optional plain release version; must match package.json version',
  '  --dist-tag <tag>     npm dist-tag; stable defaults to "latest"; prereleases require an explicit non-latest tag',
  '  --skip-tests         skip the docs gate and unit test suite (only for a publish job that already ran them);',
  '                       version, git cleanliness, fresh pack, and tarball verification still run',
  '  --root <dir>         repository root (default: this checkout)',
  '  --json               print one JSON result object to stdout',
  '  --help, -h           show this help',
  '',
  'Exit codes: 0 pass, 1 product/contract failure, 2 invocation/environment failure.',
].join('\n');

const CHECK_ORDER = [
  'version.package',
  'version.tag',
  'version.host',
  'release.dist-tag',
  'git.head',
  'git.clean',
  'docs.gate',
  'tests.unit',
  'pack.fresh',
  'pack.verify',
];

class CliUsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CliUsageError';
  }
}

const VALUE_FLAGS = new Set(['tag', 'version', 'dist-tag', 'root']);

function parseCli(argv) {
  const options = { json: false, help: false, skipTests: false };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === '--help' || token === '-h') {
      options.help = true;
      continue;
    }
    if (!token.startsWith('--')) throw new CliUsageError(`unknown argument: ${token}`);
    const equals = token.indexOf('=');
    const name = equals === -1 ? token.slice(2) : token.slice(2, equals);
    if (name === 'json' || name === 'skip-tests') {
      if (equals !== -1) throw new CliUsageError(`--${name} does not take a value`);
      if (options[name === 'json' ? 'json' : 'skipTests']) throw new CliUsageError(`--${name} may only be given once`);
      if (name === 'json') options.json = true;
      else options.skipTests = true;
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

function defaultRunGit(args, { cwd, timeoutMs = 30_000 } = {}) {
  const run = spawnSync('git', args, {
    cwd,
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

function tailOf(stdout, stderr) {
  const chatter = `${stderr}\n${stdout}`.trim();
  const redacted = redactSecrets(chatter);
  return redacted.length <= 700 ? redacted : `...${redacted.slice(-697)}`;
}

async function defaultRunTests(root) {
  let files;
  try {
    const directory = join(root, 'tests');
    files = readdirSync(directory)
      .filter((name) => name.endsWith('.test.mjs'))
      .sort()
      .map((name) => join(directory, name));
  } catch (error) {
    return { ok: false, status: 'error', message: `unable to list tests/: ${error?.message ?? String(error)}` };
  }
  if (files.length === 0) {
    return { ok: false, status: 'error', message: 'no tests/*.test.mjs files found; cannot verify the test suite' };
  }
  const run = spawnSync(process.execPath, ['--test', ...files], {
    cwd: root,
    // Inherit CI as provided by the caller; do not force CI=true locally,
    // which changes behavior for timing-sensitive tests.
    env: { ...process.env, NO_COLOR: '1' },
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: 900_000,
    maxBuffer: 32 * 1024 * 1024,
  });
  if (run.error) {
    return { ok: false, status: 'error', message: `unable to run test suite: ${run.error.message}` };
  }
  if (run.status !== 0) {
    const tail = tailOf(run.stdout, run.stderr);
    return { ok: false, status: 'fail', message: `test suite exited with status ${run.status}${tail === '' ? '' : `: ${tail}`}` };
  }
  return { ok: true, status: 'pass', message: `test suite passed (${files.length} test files)` };
}

function summarizeViolations(violations) {
  const list = Array.isArray(violations) ? violations : [];
  const sample = list.slice(0, 4).map((violation) => {
    const where = violation?.path === null || violation?.path === undefined ? '(archive)' : violation.path;
    return `${violation?.code ?? 'violation'} ${where}: ${violation?.message ?? ''}`;
  }).join('; ');
  return `${list.length} violation(s)${sample === '' ? '' : `: ${sample}`}`;
}

function isPackEnvironmentFailure(error) {
  return error instanceof PackError
    ? error.code === 'pnpm-not-found' || error.code === 'pnpm-spawn-failed'
    : error?.code === 'ETIMEDOUT';
}

/**
 * Run the complete preflight. All external steps are injectable for tests:
 * { root, version, tag, distTag, skipTests, secrets, readFile, runGit,
 *   checkDocs, runTests, pack, verifyTarball }.
 */
export async function runPreflight(options = {}) {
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
  const skipMissing = (reason) => {
    for (const label of CHECK_ORDER) {
      if (!checks.some((check) => check.label === label)) addCheck(label, 'skip', reason);
    }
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
  const release = {
    version: identity.version,
    tag: identity.tag,
    expectedTag: identity.expectedTag,
    distTag: null,
    channel: null,
    prerelease: null,
  };
  const git = { commit: null, clean: null };
  let packEvidence = null;
  let verifiedTarball = null;
  let tarballSha256 = null;

  const finalize = (exitCode) => {
    const failures = checks
      .filter((check) => check.status === 'fail' || check.status === 'error')
      .map((check) => ({
        label: check.label,
        status: check.status,
        code: check.code ?? null,
        message: check.message,
      }));
    return {
      schemaVersion: 1,
      ok: exitCode === 0,
      exitCode,
      package: identity.packageName ?? manifest?.name ?? null,
      release,
      git,
      checks,
      failures,
      tarball: packEvidence === null
        ? null
        : {
          path: packEvidence.tarball,
          sha256: tarballSha256,
          files: Array.isArray(verifiedTarball?.files) ? verifiedTarball.files.length : null,
          totalBytes: verifiedTarball?.totalBytes ?? null,
        },
    };
  };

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
    skipMissing('not run because the local version contract failed');
    return finalize(1);
  }

  const parsedVersion = parseSemver(identity.version);
  release.prerelease = parsedVersion.isPrerelease;
  release.channel = parsedVersion.isPrerelease ? 'prerelease' : 'stable';
  const distTagResult = resolveDistTag({ version: identity.version, distTag: options.distTag });
  if (!distTagResult.ok) {
    addCheck('release.dist-tag', 'fail', distTagResult.failures.map((failure) => failure.message).join('; '), {
      code: distTagResult.failures[0]?.code ?? 'dist-tag-invalid',
    });
    skipMissing('not run because the dist-tag contract failed');
    return finalize(1);
  }
  release.distTag = distTagResult.distTag;
  addCheck('release.dist-tag', 'pass', `dist-tag "${distTagResult.distTag}" for ${release.channel} ${identity.version}`, {
    distTag: distTagResult.distTag,
    channel: release.channel,
  });

  const runGit = options.runGit ?? defaultRunGit;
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

  const headRun = await callGit(['rev-parse', '--verify', 'HEAD']);
  let gitEnvironmentFailure = false;
  if (headRun.error || headRun.timedOut) {
    addCheck('git.head', 'error', `unable to run git: ${headRun.error?.message ?? 'git failed'}`, { code: headRun.error?.code ?? 'git-unavailable' });
    gitEnvironmentFailure = true;
  } else if (headRun.status !== 0) {
    const detail = truncateText(redactSecrets(String(headRun.stderr ?? '').trim(), secrets), 300);
    addCheck('git.head', 'error', `unable to determine git HEAD (git exited ${headRun.status ?? 'null'}${detail === '' ? '' : `: ${detail}`})`, { code: 'git-head-unavailable' });
    gitEnvironmentFailure = true;
  } else {
    const commit = String(headRun.stdout ?? '').trim();
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(commit)) {
      addCheck('git.head', 'error', 'git rev-parse HEAD returned an unexpected commit id', { code: 'git-head-invalid' });
      gitEnvironmentFailure = true;
    } else {
      git.commit = commit;
      addCheck('git.head', 'pass', `HEAD ${commit}`);
    }
  }

  const statusRun = await callGit(['status', '--porcelain=v1', '--untracked-files=all']);
  let dirtyFailure = false;
  if (statusRun.error || statusRun.timedOut) {
    addCheck('git.clean', 'error', `unable to check git status: ${statusRun.error?.message ?? 'git failed'}`, { code: statusRun.error?.code ?? 'git-unavailable' });
    gitEnvironmentFailure = true;
  } else if (statusRun.status !== 0) {
    const detail = truncateText(redactSecrets(String(statusRun.stderr ?? '').trim(), secrets), 300);
    addCheck('git.clean', 'error', `unable to check git status (git exited ${statusRun.status ?? 'null'}${detail === '' ? '' : `: ${detail}`})`, { code: 'git-status-unavailable' });
    gitEnvironmentFailure = true;
  } else {
    const dirty = String(statusRun.stdout ?? '').trim();
    if (dirty !== '') {
      const entries = dirty.split(/\r?\n/).filter((line) => line.trim() !== '');
      git.clean = false;
      dirtyFailure = true;
      addCheck(
        'git.clean',
        'fail',
        `worktree is dirty; refusing to pack uncommitted files (${entries.length} entries: ${truncateText(redactSecrets(entries.slice(0, 3).join(' | '), secrets), 300)})`,
        { code: 'worktree-dirty', entries: entries.length },
      );
    } else {
      git.clean = true;
      addCheck('git.clean', 'pass', 'worktree is clean');
    }
  }
  if (gitEnvironmentFailure) {
    skipMissing('not run because git state could not be determined');
    return finalize(2);
  }
  if (dirtyFailure) {
    skipMissing('not run because the worktree is dirty');
    return finalize(1);
  }

  if (options.skipTests === true) {
    addCheck('docs.gate', 'skip', 'skipped by --skip-tests (publish job already ran the documentation gate)');
    addCheck('tests.unit', 'skip', 'skipped by --skip-tests (publish job already ran the test suite)');
  } else {
    let docsStatus = 'pass';
    try {
      const runDocs = options.checkDocs ?? ((rootPath) => checkDocumentation(rootPath));
      const docs = await runDocs(root);
      if (docs === null || typeof docs !== 'object' || !Array.isArray(docs.errors)) {
        docsStatus = 'error';
        addCheck('docs.gate', 'error', 'documentation gate returned an unexpected result');
      } else if (docs.errors.length > 0) {
        docsStatus = 'fail';
        addCheck(
          'docs.gate',
          'fail',
          `documentation gate reported ${docs.errors.length} error(s): ${truncateText(redactSecrets(docs.errors.slice(0, 3).join(' | '), secrets), 600)}`,
          { code: 'docs-failed', errors: docs.errors.length },
        );
      } else {
        addCheck('docs.gate', 'pass', `documentation gate passed (${docs.pageCount} pages, ${docs.linkCount} local links)`);
      }
    } catch (error) {
      docsStatus = 'error';
      addCheck('docs.gate', 'error', `unable to run documentation gate: ${error?.message ?? String(error)}`, { code: 'docs-unavailable' });
    }
    if (docsStatus !== 'pass') {
      skipMissing('not run because the documentation gate did not pass');
      return finalize(docsStatus === 'error' ? 2 : 1);
    }

    let testsResult = null;
    try {
      const runTests = options.runTests ?? ((rootPath) => defaultRunTests(rootPath));
      const result = await runTests(root);
      if (result === null || typeof result !== 'object' || typeof result.ok !== 'boolean') {
        throw new Error('test runner returned an unexpected result');
      }
      testsResult = result;
    } catch (error) {
      addCheck('tests.unit', 'error', `unable to run test suite: ${error?.message ?? String(error)}`, { code: 'tests-unavailable' });
    }
    if (testsResult === null) {
      skipMissing('not run because the test suite could not run');
      return finalize(2);
    }
    if (!testsResult.ok) {
      const environment = testsResult.status === 'error';
      addCheck('tests.unit', environment ? 'error' : 'fail', testsResult.message ?? 'test suite did not pass', {
        code: environment ? 'tests-unavailable' : 'tests-failed',
      });
      skipMissing(environment ? 'not run because the test suite could not run' : 'not run because the test suite failed');
      return finalize(environment ? 2 : 1);
    }
    addCheck('tests.unit', 'pass', testsResult.message ?? 'test suite passed');
  }

  let localPack;
  try {
    const pack = options.pack ?? ((packOptions) => packFresh(packOptions));
    localPack = await pack({ root });
  } catch (error) {
    const environment = isPackEnvironmentFailure(error);
    addCheck('pack.fresh', environment ? 'error' : 'fail', `fresh pack failed: ${error?.message ?? String(error)}`, {
      code: error?.code ?? 'pack-failed',
    });
    addCheck('pack.verify', 'skip', 'not run because fresh packing failed');
    return finalize(environment ? 2 : 1);
  }
  if (localPack === null || typeof localPack !== 'object' || typeof localPack.tarball !== 'string') {
    addCheck('pack.fresh', 'error', 'fresh pack returned no tarball path', { code: 'unexpected-pack-output' });
    addCheck('pack.verify', 'skip', 'not run because fresh packing failed');
    return finalize(2);
  }
  packEvidence = localPack;
  try {
    tarballSha256 = sha256Hex(readFileSync(localPack.tarball));
  } catch {
    tarballSha256 = null;
  }
  addCheck('pack.fresh', 'pass', `fresh tarball created: ${localPack.tarball}`, { tarball: localPack.tarball });

  try {
    const verify = options.verifyTarball ?? ((tarball, verifyOptions) => verifyTarball(tarball, verifyOptions));
    verifiedTarball = await verify(localPack.tarball, { root });
  } catch (error) {
    addCheck('pack.verify', 'error', `unable to verify fresh tarball: ${error?.message ?? String(error)}`, { code: 'verify-unavailable' });
    return finalize(2);
  }
  if (verifiedTarball === null || typeof verifiedTarball !== 'object' || typeof verifiedTarball.ok !== 'boolean' || !Array.isArray(verifiedTarball.files)) {
    addCheck('pack.verify', 'error', 'tarball verifier returned an unexpected result', { code: 'verify-invalid-result' });
    return finalize(2);
  }
  if (!verifiedTarball.ok) {
    addCheck('pack.verify', 'fail', `fresh tarball violates package rules: ${summarizeViolations(verifiedTarball.violations)}`, {
      code: 'pack-verify-failed',
      violations: Array.isArray(verifiedTarball.violations) ? verifiedTarball.violations.length : null,
    });
    return finalize(1);
  }
  addCheck(
    'pack.verify',
    'pass',
    `fresh tarball verified: ${verifiedTarball.files.length} files, ${verifiedTarball.totalBytes} bytes, ${Array.isArray(verifiedTarball.declarations) ? verifiedTarball.declarations.length : 0} declarations`,
  );
  return finalize(0);
}

export function formatResult(result) {
  const lines = result.checks.map((check) => `[${check.status.toUpperCase()}] ${check.label}: ${check.message}`);
  const failed = result.checks.filter((check) => check.status === 'fail').length;
  const errored = result.checks.filter((check) => check.status === 'error').length;
  const skipped = result.checks.filter((check) => check.status === 'skip').length;
  lines.push(
    `preflight: ${result.ok ? 'pass' : 'fail'} (${result.package ?? '(unknown package)'}@${result.release?.version ?? '(unknown version)'}, dist-tag ${result.release?.distTag ?? '(none)'}; ${failed} failed, ${errored} environment, ${skipped} skipped; exit ${result.exitCode})`,
  );
  return `${lines.join('\n')}\n`;
}

/**
 * Run the CLI. dependencies is injected by tests (git/docs/tests/pack/verify).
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
    io.stderr.write(`preflight: ${error.message}\n${USAGE}\n`);
    return 2;
  }
  if (options.help) {
    io.stdout.write(`${USAGE}\n`);
    return 0;
  }
  try {
    const root = options.root === undefined ? repoRoot : resolve(options.root);
    const request = { ...dependencies, root };
    if (options.version !== undefined) request.version = options.version;
    if (options.tag !== undefined) request.tag = options.tag;
    if (options.distTag !== undefined) request.distTag = options.distTag;
    if (options.skipTests) request.skipTests = true;
    const result = await runPreflight(request);
    if (options.json) {
      io.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      io.stdout.write(formatResult(result));
    }
    return result.exitCode;
  } catch (error) {
    io.stderr.write(`preflight: ${redactSecrets(error?.message ?? String(error))}\n`);
    return 2;
  }
}

if (isMain(import.meta.url)) {
  process.exitCode = await main();
}
