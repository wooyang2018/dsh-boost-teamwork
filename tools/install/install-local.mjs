// Install the locally packed dsh-boost-teamwork build into a DSH profile through
// DSH's own native plugin manager, without quitting or restarting DSH.
//
// Usage:
//   node tools/install/install-local.mjs [--profile <name>] [--tarball <path>]
//     [--repair] [--dsh-home <dir>] [--app <exe>] [--cli-entry <path>] [--json] [--help]
//
// The native manager owns the profile lock, pnpm add, and bundle reconciliation.
// This installer packs/verifies, stages the verified bytes under the DSH home,
// lets DSH do the install, and then verifies the result from disk. See
// dsh-install-bridge.mjs for runtime discovery and the desktop re-exec contract.
import { existsSync, lstatSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseVersion } from '../compat/semver.mjs';
import { isMain } from '../lib/entry.mjs';
import { isSameOrInside } from '../lib/dsh-home-guard.mjs';
import { packFresh } from '../lib/pack.mjs';
import { repoRoot } from '../lib/paths.mjs';
import { verifyTarball } from '../pack/verify-pack.mjs';
import { readPackageJsonFromTarball } from '../release/tarball.mjs';
import {
  DESKTOP_PROFILE,
  EnvironmentError,
  HANDOVER_ENV,
  HANDOVER_REUSED_ENV,
  HANDOVER_SOURCE_ENV,
  IncompatibleDshError,
  InstallError,
  USAGE,
  UsageError,
  VerificationError,
  assertDesktopManageSupport,
  assertDurableStagingDirectory,
  assertProfileName,
  buildCliInvocation,
  captureProcessOutput,
  cliModuleUrl,
  danglingSpec,
  defaultSpawnCli,
  defaultSpawnReexec,
  discoverRuntime,
  errorMessage,
  isEpermBusy,
  mentionsRestart,
  nonEmpty,
  normalizeProfileName,
  parseInstallArgs,
  profileDirectory,
  resolveDshHome,
  resolveRecordedFileSpec,
  samePath,
  sha256Hex,
  stageVerifiedTarball,
  stagingDirectory,
} from './dsh-install-bridge.mjs';

/** Merge caller-supplied test seams over the real implementations. */
function createDeps(deps = {}) {
  const io = deps.io ?? {};
  return {
    env: deps.env ?? process.env,
    platform: deps.platform ?? process.platform,
    cwd: deps.cwd ?? process.cwd(),
    root: deps.root ?? repoRoot,
    homeDir: deps.homeDir ?? homedir(),
    io: {
      stdout: io.stdout ?? process.stdout,
      stderr: io.stderr ?? process.stderr,
    },
    // `process.versions.electron` is the runtime test, not ELECTRON_RUN_AS_NODE:
    // the variable can be inherited by a plain Node process and would skip the
    // re-exec while leaving an interpreter that cannot read app.asar.
    isElectron: deps.isElectron ?? (process.versions.electron !== undefined),
    packFresh: deps.packFresh ?? packFresh,
    verifyTarball: deps.verifyTarball ?? verifyTarball,
    readPackageJsonFromTarball: deps.readPackageJsonFromTarball ?? readPackageJsonFromTarball,
    discoverRuntime: deps.discoverRuntime ?? discoverRuntime,
    spawnCli: deps.spawnCli ?? defaultSpawnCli,
    spawnReexec: deps.spawnReexec ?? defaultSpawnReexec,
    importCli: deps.importCli ?? ((url) => import(url)),
    readTextFile: deps.readTextFile ?? ((file) => readFileSync(file, 'utf8')),
    exists: deps.exists ?? existsSync,
  };
}

function progress(d, message) {
  d.io.stderr.write(`install-local: ${message}\n`);
}

function readWorkspaceManifest(root) {
  const file = join(root, 'package.json');
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    throw new EnvironmentError(`cannot read the workspace package.json at ${file}: ${errorMessage(error)}`);
  }
  let manifest;
  try {
    manifest = JSON.parse(text);
  } catch (error) {
    throw new EnvironmentError(`the workspace package.json at ${file} is not valid JSON: ${errorMessage(error)}`);
  }
  if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new EnvironmentError(`the workspace package.json at ${file} must be a JSON object`);
  }
  if (typeof manifest.name !== 'string' || manifest.name.trim() === '') {
    throw new EnvironmentError(`the workspace package.json at ${file} has no package name`);
  }
  if (typeof manifest.version !== 'string' || manifest.version.trim() === '') {
    throw new EnvironmentError(`the workspace package.json at ${file} has no version`);
  }
  try {
    parseVersion(manifest.version);
  } catch (error) {
    throw new EnvironmentError(`the workspace package version ${JSON.stringify(manifest.version)} is not valid SemVer: ${errorMessage(error)}`);
  }
  return manifest;
}

function describeViolations(verification) {
  const violations = Array.isArray(verification?.violations) ? verification.violations : [];
  if (violations.length === 0) return 'the archive was not accepted';
  const shown = violations.slice(0, 3).map((violation) => {
    const code = typeof violation?.code === 'string' ? violation.code : 'violation';
    const where = typeof violation?.path === 'string' ? ` ${violation.path.slice(0, 160)}` : '';
    const message = typeof violation?.message === 'string' ? violation.message.slice(0, 200) : 'invalid archive';
    return `${code}${where}: ${message}`;
  });
  const extra = violations.length > shown.length ? `; and ${violations.length - shown.length} more` : '';
  return `${violations.length} violation(s): ${shown.join('; ')}${extra}`;
}

function packFailure(error) {
  if (error instanceof EnvironmentError || error instanceof InstallError) return error;
  if (error !== null && typeof error === 'object' && error.code === 'pnpm-not-found') {
    return new EnvironmentError(errorMessage(error));
  }
  return new InstallError(`packing the current checkout failed: ${errorMessage(error)}`);
}

function cleanupPackedDirectory(directory, root) {
  if (typeof directory !== 'string' || directory === '') return;
  const packRoot = join(root, '.tmp', 'pack-verify');
  const resolved = resolve(directory);
  if (!isSameOrInside(resolved, packRoot) || !basename(resolved).startsWith('run-')) return;
  try {
    rmSync(resolved, { recursive: true, force: true });
  } catch {
    // Scratch cleanup is best effort; the staged copy is already durable.
  }
}

function nativeFailure(action, code, output, { preRemoved }) {
  const status = typeof code === 'number' ? `exit code ${code}` : 'no exit code';
  const held = isEpermBusy(output);
  if (action === 'remove') {
    let message = `DSH native plugin remove failed (${status}).`;
    if (held) {
      message += " A running DSH process may hold files open (EPERM/EBUSY). Retry, or use DSH's own plugin controls; this installer did not kill or restart DSH.";
    } else {
      message += ' Check the native output above and retry.';
    }
    return new InstallError(message);
  }
  let message = `DSH native plugin add failed (${status}).`;
  if (held) {
    message += ' A running DSH process holds files open while the native plugin manager replaces them (EPERM/EBUSY).';
    if (preRemoved) {
      message += ' The dangling record was removed first, but the running process still holds plugin files open.';
    } else {
      message += ' The previous installation was not removed first by this installer.';
    }
    message += " Retry, or use DSH's own plugin reload/retry; this installer did not kill or restart DSH.";
  } else {
    message += ' The previous installation was not removed first by this installer; the native plugin manager owns the upgrade. Check the native output above and retry.';
  }
  return new InstallError(message);
}

/** Verify the installed state from disk, never from the native command's claim. */
function verifyInstalledProfile({ dshHome, profile, packageName, expectedVersion, staged, homeDir }) {
  const directory = profileDirectory(dshHome, profile);
  const manifestPath = join(directory, 'package.json');
  let text;
  try {
    text = readFileSync(manifestPath, 'utf8');
  } catch (error) {
    throw new VerificationError(`installed profile manifest is missing at ${manifestPath}: ${errorMessage(error)}`);
  }
  let manifest;
  try {
    manifest = JSON.parse(text);
  } catch (error) {
    throw new VerificationError(`installed profile manifest at ${manifestPath} is not valid JSON: ${errorMessage(error)}`);
  }
  const dependencies = manifest?.dependencies;
  const spec = dependencies !== null && typeof dependencies === 'object' ? dependencies[packageName] : undefined;
  if (typeof spec !== 'string' || !spec.startsWith('file:')) {
    throw new VerificationError(`profile ${profile} does not record ${packageName} as a file: dependency (found ${JSON.stringify(spec)})`);
  }
  const resolved = resolveRecordedFileSpec(spec, directory, homeDir);
  if (resolved === undefined || !samePath(resolved, staged)) {
    throw new VerificationError(`profile ${profile} records ${spec}, which does not resolve to the staged tarball ${staged}`);
  }
  const bundles = manifest?.dsh?.profile?.bundles;
  if (!Array.isArray(bundles) || !bundles.includes(packageName)) {
    throw new VerificationError(`profile ${profile} dsh.profile.bundles does not include ${packageName}`);
  }
  const entry = join(directory, 'node_modules', packageName);
  let stats;
  try {
    stats = lstatSync(entry);
  } catch (error) {
    throw new VerificationError(`installed package directory is missing at ${entry}: ${errorMessage(error)}`);
  }
  if (stats.isSymbolicLink()) {
    throw new VerificationError(`installed entry ${entry} is a symbolic link or junction, expected a real directory`);
  }
  if (!stats.isDirectory()) {
    throw new VerificationError(`installed entry ${entry} is not a directory`);
  }
  const installedManifestPath = join(entry, 'package.json');
  let installed;
  try {
    installed = JSON.parse(readFileSync(installedManifestPath, 'utf8'));
  } catch (error) {
    throw new VerificationError(`installed package manifest is unreadable at ${installedManifestPath}: ${errorMessage(error)}`);
  }
  if (installed?.name !== packageName) {
    throw new VerificationError(`installed package name ${JSON.stringify(installed?.name)} does not match ${JSON.stringify(packageName)}`);
  }
  if (installed?.version !== expectedVersion) {
    throw new VerificationError(`installed ${packageName} version ${JSON.stringify(installed?.version)} does not match expected ${JSON.stringify(expectedVersion)}`);
  }
  return { spec, resolved, directory: entry, version: installed.version };
}

function writeSummary(d, options, summary) {
  if (options.json) {
    d.io.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    return;
  }
  const lines = [
    `install-local: installed ${summary.package.name} ${summary.package.version} into profile ${JSON.stringify(summary.profile)}.`,
    `install-local: profile dependency: ${summary.profileDependency}`,
    `install-local: staged tarball: ${summary.tarball.stagedPath}${summary.tarball.reused ? ' (reused)' : ''}`,
  ];
  if (summary.repaired) {
    lines.push('install-local: repaired a dangling local tarball record through DSH\'s native plugin manager before installing.');
  }
  lines.push('install-local: verified from disk: profile dependency, bundle registration, installed version, and a real node_modules directory.');
  if (summary.native.restartMentioned) {
    lines.push('install-local: DSH\'s native output mentioned that a restart may be needed; follow DSH\'s own prompt/reload controls.');
  } else {
    lines.push('install-local: activation is left to DSH; use DSH\'s own prompt/reload controls. This installer did not restart DSH.');
  }
  d.io.stdout.write(`${lines.join('\n')}\n`);
}

async function runInstall(options, rawArgv, d) {
  const profile = normalizeProfileName(assertProfileName(options.profile));
  const dshHome = resolveDshHome({ env: d.env, homeDir: d.homeDir, optionHome: options.dshHome });
  const root = d.root;
  const manifest = readWorkspaceManifest(root);
  const packageName = manifest.name;
  const expectedVersion = manifest.version;
  assertDurableStagingDirectory({ dshHome, profile, repoRoot: root, exists: d.exists });

  const handover = nonEmpty(d.env[HANDOVER_ENV]);
  const handoverSource = handover === undefined ? undefined : (nonEmpty(d.env[HANDOVER_SOURCE_ENV]) ?? 'handover');
  const handoverReused = handover !== undefined && d.env[HANDOVER_REUSED_ENV] === '1';

  // A missing recorded tarball is a landmine, not something a normal install
  // may silently remove. Only an explicit --repair asks DSH's native manager to
  // drop it, and only after it is proven dangling.
  const dangling = danglingSpec({ dshHome, profile, packageName, homeDir: d.homeDir, exists: d.exists });
  if (dangling !== undefined && !options.repair) {
    throw new InstallError(
      `profile ${profile} records ${packageName} as ${dangling.spec}, but ${dangling.resolved} no longer exists. `
      + 'The previous installation was not removed; re-run with --repair to let DSH\'s native plugin manager remove the dangling record.',
    );
  }

  // Discover the runtime before spending time packing; a missing application
  // is an environment failure (exit 2), never a reason to write the profile by hand.
  const runtime = d.discoverRuntime({
    env: d.env,
    platform: d.platform,
    exists: d.exists,
    app: options.app,
    cliEntry: options.cliEntry,
  });

  let source;
  let sourceKind;
  let packedDirectory;
  if (handover !== undefined) {
    if (!d.exists(handover)) {
      throw new InstallError(`the handed-over staged tarball is gone: ${handover}. Re-run the installer instead of reusing the handover.`);
    }
    if (!isSameOrInside(resolve(handover), stagingDirectory(dshHome, profile))) {
      throw new EnvironmentError(`the handed-over tarball ${handover} is not under this profile's durable staging directory ${stagingDirectory(dshHome, profile)}`);
    }
    source = resolve(handover);
    sourceKind = 'handover';
  } else if (options.tarball !== undefined) {
    const candidate = isAbsolute(options.tarball) ? resolve(options.tarball) : resolve(d.cwd, options.tarball);
    if (!d.exists(candidate)) throw new EnvironmentError(`tarball not found: ${candidate}`);
    source = candidate;
    sourceKind = 'provided';
  } else {
    progress(d, 'packing the current checkout');
    let packed;
    try {
      packed = await d.packFresh({ root });
    } catch (error) {
      throw packFailure(error);
    }
    if (packed === null || typeof packed !== 'object' || typeof packed.tarball !== 'string' || packed.tarball === '') {
      throw new InstallError('packFresh did not return a tarball path');
    }
    source = resolve(packed.tarball);
    sourceKind = 'packed';
    packedDirectory = typeof packed.directory === 'string' ? packed.directory : undefined;
  }

  let stagedInfo;
  let sha256;
  try {
    let verification;
    try {
      verification = await d.verifyTarball(source, { root });
    } catch (error) {
      throw new EnvironmentError(`could not verify tarball ${source}: ${errorMessage(error)}`);
    }
    if (verification === null || typeof verification !== 'object' || verification.ok !== true) {
      throw new InstallError(`tarball verification failed for ${source}: ${describeViolations(verification)}`);
    }
    let bytes;
    try {
      bytes = readFileSync(source);
    } catch (error) {
      throw new EnvironmentError(`could not read tarball ${source}: ${errorMessage(error)}`);
    }
    sha256 = sha256Hex(bytes);
    let tarballManifest;
    try {
      tarballManifest = await d.readPackageJsonFromTarball(bytes, {});
    } catch {
      tarballManifest = null;
    }
    if (tarballManifest === null || typeof tarballManifest !== 'object' || Array.isArray(tarballManifest)) {
      throw new InstallError(`tarball ${source} does not contain a readable package.json`);
    }
    if (tarballManifest.name !== packageName) {
      throw new InstallError(`tarball package name ${JSON.stringify(tarballManifest.name)} does not match the workspace package ${JSON.stringify(packageName)}`);
    }
    if (tarballManifest.version !== expectedVersion) {
      throw new InstallError(`tarball version ${JSON.stringify(tarballManifest.version)} does not match the workspace version ${JSON.stringify(expectedVersion)}`);
    }
    if (sourceKind === 'handover') {
      stagedInfo = { stagedPath: source, reused: true };
    } else {
      stagedInfo = stageVerifiedTarball({
        bytes,
        sha256,
        dshHome,
        profile,
        packageName,
        version: expectedVersion,
        repoRoot: root,
        exists: d.exists,
      });
    }
  } finally {
    if (packedDirectory !== undefined) cleanupPackedDirectory(packedDirectory, root);
  }
  const staged = stagedInfo.stagedPath;

  // Recompute right before the native call: the repair may only remove a
  // record that is still dangling at that moment.
  const repairTarget = options.repair
    ? danglingSpec({ dshHome, profile, packageName, homeDir: d.homeDir, exists: d.exists })
    : undefined;

  let nativeCommands = [];
  let repaired = false;
  let nativeOutput = '';

  if (profile === DESKTOP_PROFILE) {
    if (!d.isElectron) {
      if (handover !== undefined) {
        throw new EnvironmentError('the installer re-exec did not switch to the DeepSeek Harness runtime (process.versions.electron is missing); refusing to recurse or to modify the profile manually');
      }
      if (runtime.appExecutable === undefined) {
        throw new EnvironmentError('could not locate the DeepSeek Harness application executable needed to manage the reserved desktop profile; pass --app <exe> or set DSH_APP_EXECUTABLE / DSH_APP_ROOT');
      }
      progress(d, `re-running under ${runtime.appExecutable} with ELECTRON_RUN_AS_NODE=1 for the reserved desktop profile`);
      const childEnv = {
        ...d.env,
        ELECTRON_RUN_AS_NODE: '1',
        DSH_HOME: dshHome,
        DSH_APP_EXECUTABLE: runtime.appExecutable,
        [HANDOVER_ENV]: staged,
        [HANDOVER_SOURCE_ENV]: sourceKind,
        [HANDOVER_REUSED_ENV]: stagedInfo.reused ? '1' : '0',
      };
      let result;
      try {
        result = await d.spawnReexec(runtime.appExecutable, [fileURLToPath(import.meta.url), ...rawArgv], {
          cwd: d.cwd,
          env: childEnv,
          shell: false,
        });
      } catch (error) {
        throw new EnvironmentError(`could not start ${runtime.appExecutable}: ${errorMessage(error)}`);
      }
      if (result === null || typeof result !== 'object') {
        throw new InstallError('the Electron re-exec child returned no result');
      }
      if (result.error !== undefined && result.error !== null) {
        throw new EnvironmentError(`could not start ${runtime.appExecutable}: ${errorMessage(result.error)}`);
      }
      if (result.status === 0) return { delegated: true, exitCode: 0 };
      if (result.status === null || result.status === undefined) {
        d.io.stderr.write(`install-local: the Electron child for ${runtime.appExecutable} was terminated by signal ${result.signal ?? 'unknown'}\n`);
        return { delegated: true, exitCode: 1 };
      }
      return { delegated: true, exitCode: result.status === 2 ? 2 : 1 };
    }

    if (runtime.cliEntry === undefined) {
      throw new EnvironmentError('could not determine the DSH CLI entry inside the application; pass --cli-entry <path> or set DSH_CLI_ENTRY');
    }
    const url = cliModuleUrl(runtime.cliEntry);
    let loaded;
    try {
      loaded = await d.importCli(url);
    } catch (error) {
      throw new EnvironmentError(`could not load the DSH CLI entry ${runtime.cliEntry}: ${errorMessage(error)}. Set --cli-entry or DSH_CLI_ENTRY to a supported DeepSeek Harness build.`);
    }
    const runCli = loaded?.runCli;
    if (typeof runCli !== 'function') {
      throw new IncompatibleDshError(`${runtime.cliEntry} does not export runCli; this DeepSeek Harness build cannot manage the desktop profile in-process`);
    }
    assertDesktopManageSupport({ runCli, cliEntry: runtime.cliEntry, readTextFile: d.readTextFile });

    const invokeNative = async (action, target, preRemoved) => {
      const originalArgv = process.argv;
      const nodePath = originalArgv[0] ?? process.execPath;
      process.argv = [nodePath, 'dsh', 'plugin', '--profile', profile, action, target];
      const capture = captureProcessOutput();
      const beforeExit = process.exitCode;
      let returned;
      try {
        returned = await runCli({ manageDesktopProfile: true });
      } catch (error) {
        throw nativeFailure(action, null, `${errorMessage(error)}\n${capture.output}`, { preRemoved });
      } finally {
        capture.restore();
        process.argv = originalArgv;
      }
      let code = 0;
      if (typeof returned === 'number') code = returned;
      else if (typeof process.exitCode === 'number' && process.exitCode !== beforeExit) code = process.exitCode;
      return { code, output: capture.output };
    };

    if (repairTarget !== undefined) {
      progress(d, `--repair: asking DSH's native plugin manager to remove the dangling ${packageName} record (${repairTarget.spec})`);
      const removal = await invokeNative('remove', packageName, false);
      nativeCommands.push('remove');
      nativeOutput += removal.output;
      if (removal.code !== 0) throw nativeFailure('remove', removal.code, removal.output, { preRemoved: false });
      repaired = true;
    }
    const added = await invokeNative('add', staged, repaired);
    nativeCommands.push('add');
    nativeOutput += added.output;
    if (added.code !== 0) throw nativeFailure('add', added.code, added.output, { preRemoved: repaired });
  } else {
    if (runtime.launcher === undefined && (runtime.appExecutable === undefined || runtime.cliEntry === undefined)) {
      throw new EnvironmentError('could not determine how to run the DSH CLI for a non-desktop profile; pass --app <exe> or --cli-entry <path>');
    }
    const runCommand = async (action, target) => {
      const invocation = buildCliInvocation(runtime, ['plugin', '--profile', profile, action, target]);
      const childEnv = { ...d.env, ...invocation.env, DSH_HOME: dshHome };
      progress(d, `running DSH's native plugin manager: ${action} ${action === 'add' ? 'staged tarball' : packageName}`);
      let result;
      try {
        result = await d.spawnCli(invocation.command, invocation.args, { cwd: d.cwd, env: childEnv, shell: false, io: d.io });
      } catch (error) {
        if (isEpermBusy(error?.code) || isEpermBusy(error?.message)) {
          throw nativeFailure(action, null, errorMessage(error), { preRemoved: action === 'add' ? repaired : false });
        }
        throw new EnvironmentError(`could not start the DeepSeek Harness CLI (${invocation.command}): ${errorMessage(error)}`);
      }
      if (result === null || typeof result !== 'object') {
        throw new InstallError(`DSH native plugin ${action} returned no result`);
      }
      if (result.error !== undefined && result.error !== null) {
        const output = typeof result.output === 'string' ? result.output : '';
        if (isEpermBusy(result.error.code) || isEpermBusy(result.error.message)) {
          throw nativeFailure(action, null, `${errorMessage(result.error)}\n${output}`, { preRemoved: action === 'add' ? repaired : false });
        }
        throw new EnvironmentError(`could not start the DeepSeek Harness CLI (${invocation.command}): ${errorMessage(result.error)}`);
      }
      if (result.code === null || result.code === undefined) {
        throw new InstallError(`DSH native plugin ${action} was terminated by signal ${result.signal ?? 'unknown'}`);
      }
      return { code: result.code, output: typeof result.output === 'string' ? result.output : '' };
    };
    if (repairTarget !== undefined) {
      progress(d, `--repair: asking DSH's native plugin manager to remove the dangling ${packageName} record (${repairTarget.spec})`);
      const removal = await runCommand('remove', packageName);
      nativeCommands.push('remove');
      nativeOutput += removal.output;
      if (removal.code !== 0) throw nativeFailure('remove', removal.code, removal.output, { preRemoved: false });
      repaired = true;
    }
    const added = await runCommand('add', staged);
    nativeCommands.push('add');
    nativeOutput += added.output;
    if (added.code !== 0) throw nativeFailure('add', added.code, added.output, { preRemoved: repaired });
  }

  const verified = verifyInstalledProfile({
    dshHome,
    profile,
    packageName,
    expectedVersion,
    staged,
    homeDir: d.homeDir,
  });
  const restartMentioned = mentionsRestart(nativeOutput);
  const summary = {
    ok: true,
    action: repaired ? 'repair-and-install' : 'install',
    package: { name: packageName, version: expectedVersion },
    profile,
    dshHome,
    tarball: {
      stagedPath: staged,
      sha256,
      source: sourceKind === 'handover' ? handoverSource : sourceKind,
      reused: sourceKind === 'handover' ? handoverReused : stagedInfo.reused,
    },
    profileDependency: verified.spec,
    installed: { directory: verified.directory, version: verified.version, realDirectory: true },
    repaired,
    native: {
      commands: nativeCommands,
      ...(restartMentioned ? { restartMentioned: true } : {}),
    },
  };
  return { summary };
}

/**
 * Run the installer CLI. Returns the process exit code and writes progress,
 * diagnostics, and the final summary to the supplied streams.
 */
export async function main(argv = process.argv.slice(2), deps = {}) {
  const d = createDeps(deps);
  let options;
  try {
    options = parseInstallArgs(argv);
  } catch (error) {
    if (error instanceof UsageError) {
      d.io.stderr.write(`install-local: ${error.message}\n\n${USAGE}\n`);
      return 2;
    }
    throw error;
  }
  if (options.help) {
    d.io.stdout.write(`${USAGE}\n`);
    return 0;
  }
  try {
    const result = await runInstall(options, argv, d);
    if (result.delegated) return result.exitCode;
    writeSummary(d, options, result.summary);
    return 0;
  } catch (error) {
    d.io.stderr.write(`install-local: ${errorMessage(error)}\n`);
    const code = error !== null && typeof error === 'object' && typeof error.exitCode === 'number' ? error.exitCode : 1;
    return code === 2 ? 2 : 1;
  }
}

if (isMain(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      process.stderr.write(`install-local: ${errorMessage(error)}\n`);
      process.exitCode = 1;
    },
  );
}
