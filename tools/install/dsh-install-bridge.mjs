// Native DeepSeek Harness (DSH) plugin-manager installation helpers for the local
// boost-teamwork build. Everything here is dev-only and never shipped with the plugin.
//
// Two installation routes exist, and neither one edits a profile by hand:
//
// - The reserved `desktop` profile is managed by importing the application's own
//   `runCli` from inside `app.asar` and calling it with `manageDesktopProfile: true`.
//   Plain Node cannot read inside the archive, so the caller re-executes the
//   installer under the Electron binary with `ELECTRON_RUN_AS_NODE=1`.
// - An ordinary profile is installed by starting DSH's official CLI entry without
//   a shell (the application binary plus the asar CLI entry, or a real launcher).
//
// DSH's native plugin manager owns the profile lock, pnpm add, and bundle
// reconciliation. This module never removes a plugin first, never deletes
// `node_modules/<package>`, and never rewrites profile dependencies or bundles.
import { spawn as spawnChild, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { compareParsed, parseVersion } from '../compat/semver.mjs';
import { canonicalPath, isSameOrInside } from '../lib/dsh-home-guard.mjs';

export const DESKTOP_PROFILE = 'desktop';

/** Minimum packaged DSH whose `runCli` is known to accept `manageDesktopProfile`. */
export const MIN_DESKTOP_MANAGE_VERSION = '0.4.0-rc.2';

/** Environment variable carrying the already-verified staged tarball into the Electron re-exec. */
export const HANDOVER_ENV = 'DSH_BOOST_TEAMWORK_INSTALL_STAGED';
/** Environment variable carrying the original tarball source ('packed' | 'provided'). */
export const HANDOVER_SOURCE_ENV = 'DSH_BOOST_TEAMWORK_INSTALL_SOURCE';
/** Environment variable carrying whether the parent reused an existing staged file. */
export const HANDOVER_REUSED_ENV = 'DSH_BOOST_TEAMWORK_INSTALL_REUSED';

const MAX_NATIVE_OUTPUT = 64 * 1024;

export class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UsageError';
    this.exitCode = 2;
  }
}

export class EnvironmentError extends Error {
  constructor(message) {
    super(message);
    this.name = 'EnvironmentError';
    this.exitCode = 2;
  }
}

export class IncompatibleDshError extends EnvironmentError {
  constructor(message) {
    super(message);
    this.name = 'IncompatibleDshError';
    this.exitCode = 2;
  }
}

export class InstallError extends Error {
  constructor(message) {
    super(message);
    this.name = 'InstallError';
    this.exitCode = 1;
  }
}

export class VerificationError extends InstallError {
  constructor(message) {
    super(message);
    this.name = 'VerificationError';
    this.exitCode = 1;
  }
}

/** A non-empty, trimmed string, or undefined. */
export function nonEmpty(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

/** A short, single-line description of an error, without stack or captured output. */
export function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

export const USAGE = [
  'Usage: node tools/install/install-local.mjs [options]',
  '',
  'Pack and verify the current checkout (or validate --tarball), stage the verified',
  "tarball under DSH home, and install it through DSH's native plugin manager without",
  'quitting or restarting DSH.',
  '',
  'Options:',
  '  --profile <name>    DSH profile to install into (default: desktop)',
  '  --tarball <path>    Use and verify this tarball instead of packing the checkout',
  '  --repair            If the profile records a missing local tarball for this plugin,',
  "                      ask DSH's native plugin manager to remove that record first",
  '  --dsh-home <dir>    DSH home (default: $DSH_HOME or ~/.dsh)',
  '  --app <exe>         DeepSeek Harness executable (default: discovered)',
  '  --cli-entry <path>  DSH CLI entry JS (default: derived from the app layout)',
  '  --json              Print the structured summary as JSON on stdout',
  '  --help              Show this help',
  '',
  'Environment: DSH_HOME, DSH_APP_EXECUTABLE, DSH_NODE_EXECUTABLE, DSH_APP_ROOT,',
  'DSH_CLI (layout discovery), DSH_CLI_ENTRY.',
  '',
  'Exit codes:',
  '  0  installed and verified',
  '  1  install, product, verification, or EPERM/EBUSY failure',
  '  2  usage, environment, or incompatible DSH failure',
].join('\n');

/**
 * Parse the installer's argv. Supports `--name value`, `--name=value`, and the
 * bare `--repair`, `--json`, and `--help` switches.
 */
export function parseInstallArgs(argv = []) {
  const valueFlags = {
    '--profile': 'profile',
    '--tarball': 'tarball',
    '--dsh-home': 'dshHome',
    '--app': 'app',
    '--cli-entry': 'cliEntry',
  };
  const parsed = { profile: DESKTOP_PROFILE, repair: false, json: false, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (typeof token !== 'string') throw new UsageError('arguments must be strings');
    if (token === '--help' || token === '-h') {
      parsed.help = true;
      continue;
    }
    if (token === '--repair') {
      parsed.repair = true;
      continue;
    }
    if (token === '--json') {
      parsed.json = true;
      continue;
    }
    let name = token;
    let value;
    const equals = token.startsWith('--') ? token.indexOf('=') : -1;
    if (equals !== -1) {
      name = token.slice(0, equals);
      value = token.slice(equals + 1);
    }
    if (!Object.hasOwn(valueFlags, name)) {
      throw new UsageError(`unknown argument ${JSON.stringify(token)}`);
    }
    if (value === undefined) {
      value = argv[index + 1];
      if (value === undefined || value === '' || value.startsWith('-')) {
        throw new UsageError(`${name} needs a value`);
      }
      index += 1;
    }
    if (value === '') throw new UsageError(`${name} needs a value`);
    parsed[valueFlags[name]] = value;
  }
  return parsed;
}

/** Resolve the DSH home: explicit option, then DSH_HOME, then ~/.dsh. */
export function resolveDshHome({ env = process.env, homeDir = homedir(), optionHome } = {}) {
  const chosen = nonEmpty(optionHome) ?? nonEmpty(env.DSH_HOME);
  return chosen !== undefined ? resolve(chosen) : join(homeDir, '.dsh');
}

/** Reject a profile name that cannot be one path segment. */
export function assertProfileName(profile) {
  if (typeof profile !== 'string' || profile === '' || profile === '.' || profile === '..' || /[\\/\0]/u.test(profile)) {
    throw new UsageError(`invalid profile name ${JSON.stringify(profile)}`);
  }
  return profile;
}

/** DSH maps a case-insensitive `desktop` to the reserved profile name. */
export function normalizeProfileName(profile) {
  return profile.toLowerCase() === DESKTOP_PROFILE ? DESKTOP_PROFILE : profile;
}

/** `<dshHome>/profiles/<profile>` */
export function profileDirectory(dshHome, profile) {
  return join(resolve(dshHome), 'profiles', assertProfileName(profile));
}

/** Parse a profile manifest; undefined when the profile has no package.json. */
export function readProfileManifest(directory) {
  const file = join(directory, 'package.json');
  if (!existsSync(file)) return undefined;
  let raw;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (error) {
    throw new InstallError(`could not read ${file}: ${errorMessage(error)}`);
  }
  try {
    return JSON.parse(raw);
  } catch (error) {
    throw new InstallError(`${file} is not valid JSON: ${errorMessage(error)}`);
  }
}

/** Resolve a `~`-anchored or relative local path. */
function resolveLocalPath(raw, baseDirectory, homeDir) {
  const expanded = raw.replace(/^~(?=$|[\\/])/u, () => homeDir);
  return isAbsolute(expanded) ? resolve(expanded) : resolve(baseDirectory, expanded);
}

/**
 * The dependency record for one package in a profile.
 * Returns undefined when absent; `resolved` is set for file:/link: specs only.
 */
export function recordedDependency({ dshHome, profile, packageName, homeDir = homedir() }) {
  const directory = profileDirectory(dshHome, profile);
  const manifest = readProfileManifest(directory);
  const dependencies = manifest?.dependencies;
  if (dependencies === null || typeof dependencies !== 'object') return undefined;
  const spec = dependencies[packageName];
  if (typeof spec !== 'string' || spec === '') return undefined;
  const match = /^(file|link):(.*)$/su.exec(spec);
  if (match === null) return { name: packageName, spec, protocol: undefined, resolved: undefined };
  let raw = match[2];
  if (raw === '') return { name: packageName, spec, protocol: match[1], resolved: undefined };
  raw = raw.replace(/^~(?=$|[\\/])/u, () => homeDir);
  const resolved = isAbsolute(raw) ? resolve(raw) : resolve(directory, raw);
  return { name: packageName, spec, protocol: match[1], resolved };
}

/** The recorded local spec whose target is missing, if any. */
export function danglingSpec({ dshHome, profile, packageName, homeDir = homedir(), exists = existsSync }) {
  const recorded = recordedDependency({ dshHome, profile, packageName, homeDir });
  if (recorded === undefined || recorded.resolved === undefined) return undefined;
  if (exists(recorded.resolved)) return undefined;
  return { spec: recorded.spec, resolved: recorded.resolved, protocol: recorded.protocol };
}

/** Resolve a recorded `file:` spec against a profile directory and home. */
export function resolveRecordedFileSpec(spec, profileDir, homeDir = homedir()) {
  if (typeof spec !== 'string' || !spec.startsWith('file:')) return undefined;
  const raw = spec.slice('file:'.length);
  if (raw === '') return undefined;
  return resolveLocalPath(raw, profileDir, homeDir);
}

/** Compare two paths; Windows compares case-insensitively. */
export function samePath(left, right, platform = process.platform) {
  const a = resolve(left);
  const b = resolve(right);
  return platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

// ---------------------------------------------------------------------------
// Runtime discovery
// ---------------------------------------------------------------------------

export function defaultAppRoot(platform = process.platform) {
  if (platform === 'win32') return 'D:\\deepseek-harness';
  if (platform === 'darwin') return '/Applications/DeepSeek Harness.app';
  return '';
}

export function appExecutableCandidates(root, platform = process.platform) {
  if (root === '') return [];
  if (platform === 'win32') return [join(root, 'DeepSeek Harness.exe')];
  if (platform === 'darwin') return [join(root, 'Contents', 'MacOS', 'DeepSeek Harness')];
  return [join(root, 'deepseek-harness'), join(root, 'DeepSeek Harness')];
}

export function launcherCandidates(root, platform = process.platform) {
  if (root === '' || platform === 'win32') return [];
  if (platform === 'darwin') return [join(root, 'Contents', 'Resources', 'runtime', 'cli', 'bin', 'dsh')];
  return [join(root, 'resources', 'runtime', 'cli', 'bin', 'dsh')];
}

/** The packaged CLI entry inside the application archive. */
export function asarCliEntry(appExecutable) {
  return join(dirname(appExecutable), 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js');
}

/** The application root implied by a path under its `resources` directory. */
export function appRootFromLayoutPath(candidate) {
  let current = resolve(candidate);
  for (let depth = 0; depth < 12; depth += 1) {
    if (basename(current).toLowerCase() === 'resources') return dirname(current);
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return undefined;
}

/**
 * Locate the DeepSeek Harness runtime using explicit options/environment first
 * and platform locations last. Configured roots are authoritative: when a root
 * is supplied, platform defaults are not silently tried afterwards.
 */
export function discoverRuntime({ env = process.env, platform = process.platform, exists = existsSync, app, cliEntry, appRoot } = {}) {
  const existsAt = (candidate) => {
    try {
      return exists(candidate);
    } catch {
      return false;
    }
  };
  const explicitApp = nonEmpty(app);
  let resolvedApp;
  if (explicitApp !== undefined) {
    const candidate = resolve(explicitApp);
    if (!existsAt(candidate)) {
      throw new EnvironmentError(`DeepSeek Harness executable not found: ${candidate} (from --app)`);
    }
    resolvedApp = candidate;
  }
  if (resolvedApp === undefined) {
    for (const value of [env.DSH_APP_EXECUTABLE, env.DSH_NODE_EXECUTABLE]) {
      const configured = nonEmpty(value);
      if (configured === undefined) continue;
      const candidate = resolve(configured);
      if (existsAt(candidate)) {
        resolvedApp = candidate;
        break;
      }
    }
  }
  const explicitCli = nonEmpty(cliEntry) ?? nonEmpty(env.DSH_CLI_ENTRY);
  const resolvedCli = explicitCli === undefined ? undefined : resolve(explicitCli);
  const explicitRoot = nonEmpty(appRoot) ?? nonEmpty(env.DSH_APP_ROOT);
  const roots = [];
  if (explicitRoot !== undefined) roots.push(resolve(explicitRoot));
  const dshCli = nonEmpty(env.DSH_CLI);
  let dshCliLauncher;
  if (dshCli !== undefined) {
    const derived = appRootFromLayoutPath(dshCli);
    if (derived !== undefined && !roots.includes(derived)) roots.push(derived);
    const cliPath = resolve(dshCli);
    const shim = platform === 'win32' && /\.(?:cmd|bat)$/iu.test(cliPath);
    if (existsAt(cliPath) && !shim) dshCliLauncher = cliPath;
  }
  if (roots.length === 0) {
    const fallback = defaultAppRoot(platform);
    if (fallback !== '') roots.push(resolve(fallback));
  }
  if (resolvedApp === undefined) {
    for (const root of roots) {
      for (const candidate of appExecutableCandidates(root, platform)) {
        if (existsAt(candidate)) {
          resolvedApp = candidate;
          break;
        }
      }
      if (resolvedApp !== undefined) break;
    }
  }
  if (resolvedApp === undefined && resolvedCli !== undefined) {
    const derived = appRootFromLayoutPath(resolvedCli);
    if (derived !== undefined) {
      for (const candidate of appExecutableCandidates(derived, platform)) {
        if (existsAt(candidate)) {
          resolvedApp = candidate;
          break;
        }
      }
    }
  }
  let launcher;
  if (explicitCli === undefined && explicitApp === undefined) {
    if (dshCliLauncher !== undefined) {
      launcher = dshCliLauncher;
    } else {
      for (const root of roots) {
        for (const candidate of launcherCandidates(root, platform)) {
          if (existsAt(candidate)) {
            launcher = candidate;
            break;
          }
        }
        if (launcher !== undefined) break;
      }
    }
  }
  let cliEntryPath = resolvedCli;
  if (cliEntryPath === undefined && resolvedApp !== undefined) cliEntryPath = asarCliEntry(resolvedApp);
  if (resolvedApp === undefined && cliEntryPath === undefined && launcher === undefined) {
    throw new EnvironmentError(
      'could not locate DeepSeek Harness: no application executable or CLI entry was found. '
      + 'Pass --app <exe> or --cli-entry <path>, or set DSH_APP_EXECUTABLE, DSH_NODE_EXECUTABLE, DSH_APP_ROOT, DSH_CLI, or DSH_CLI_ENTRY.',
    );
  }
  return {
    appExecutable: resolvedApp,
    cliEntry: cliEntryPath,
    launcher,
    appRoot: explicitRoot !== undefined ? resolve(explicitRoot) : (resolvedApp === undefined ? undefined : appRootFromLayoutPath(resolvedApp)),
  };
}

/**
 * Build a shell-free invocation of the official DSH CLI for an ordinary profile.
 * A real launcher is used when one was discovered; otherwise the Electron binary
 * runs the asar CLI entry with ELECTRON_RUN_AS_NODE=1.
 */
export function buildCliInvocation(runtime, args) {
  if (runtime.launcher !== undefined) {
    return { command: runtime.launcher, args: [...args], env: {} };
  }
  if (runtime.appExecutable !== undefined && runtime.cliEntry !== undefined) {
    return {
      command: runtime.appExecutable,
      args: ['--expose-internals', runtime.cliEntry, ...args],
      env: { ELECTRON_RUN_AS_NODE: '1' },
    };
  }
  throw new EnvironmentError(
    'could not determine how to run the DSH CLI: pass --app <exe> or --cli-entry <path>, or set DSH_APP_EXECUTABLE, DSH_APP_ROOT, or DSH_CLI_ENTRY.',
  );
}

/** Convert a CLI entry path, possibly inside `app.asar`, to an importable file URL. */
export function cliModuleUrl(modulePath) {
  const normalized = modulePath.replace(/\\/gu, '/');
  if (/^[A-Za-z]:\//u.test(normalized)) return `file:///${normalized}`;
  if (normalized.startsWith('//')) return `file:${normalized}`;
  if (normalized.startsWith('/')) return `file://${normalized}`;
  return pathToFileURL(resolve(modulePath)).href;
}

function fileProvesManageSupport(file, readTextFile) {
  try {
    return readTextFile(file).includes('manageDesktopProfile');
  } catch {
    return false;
  }
}

/**
 * Fail closed unless the imported `runCli` really is a DSH CLI that accepts the
 * `manageDesktopProfile` option. The check looks at the function source, the
 * entry and its bin/plugin chunks, and finally the owning DSH package version.
 */
export function assertDesktopManageSupport({
  runCli,
  cliEntry,
  readTextFile = (file) => readFileSync(file, 'utf8'),
  readDirectory = (directory) => readdirSync(directory),
} = {}) {
  if (typeof runCli !== 'function') {
    throw new IncompatibleDshError(`${cliEntry ?? 'the DSH CLI entry'} does not export runCli; this DeepSeek Harness build cannot manage profiles in-process`);
  }
  try {
    if (Function.prototype.toString.call(runCli).includes('manageDesktopProfile')) return;
  } catch {
    // fall through to source/manifest probes
  }
  if (typeof cliEntry === 'string' && cliEntry !== '') {
    if (fileProvesManageSupport(cliEntry, readTextFile)) return;
    try {
      const directory = dirname(cliEntry);
      for (const name of readDirectory(directory)) {
        if (!/\.js$/iu.test(name) || !/^(?:bin|plugin)/iu.test(name)) continue;
        if (fileProvesManageSupport(join(directory, name), readTextFile)) return;
      }
    } catch {
      // fall through to the manifest probe
    }
    try {
      const manifest = JSON.parse(readTextFile(join(dirname(cliEntry), '..', 'package.json')));
      if (manifest?.name === '@deepseek-ai/dsh' && typeof manifest.version === 'string') {
        if (compareParsed(parseVersion(manifest.version), parseVersion(MIN_DESKTOP_MANAGE_VERSION)) >= 0) return;
      }
    } catch {
      // fall through to the failure below
    }
  }
  throw new IncompatibleDshError(
    `${cliEntry ?? 'the DSH CLI entry'} exports runCli but does not prove manageDesktopProfile support `
    + `(requires @deepseek-ai/dsh >= ${MIN_DESKTOP_MANAGE_VERSION} or a CLI whose source accepts the option); `
    + 'refusing to bypass the desktop profile guard',
  );
}

// ---------------------------------------------------------------------------
// Durable staging
// ---------------------------------------------------------------------------

export function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

export function sha256File(file) {
  return sha256Hex(readFileSync(file));
}

/** `<dshHome>/boost-teamwork-install/<profile>` — durable, per profile, outside any checkout. */
export function stagingDirectory(dshHome, profile) {
  return join(resolve(dshHome), 'boost-teamwork-install', assertProfileName(profile));
}

/** A stable filename qualified by the tarball's content hash. */
export function stagedFileName({ packageName, version, sha256 }) {
  const safeName = packageName.replace(/^@/u, '').replace(/[\\/:*?"<>|]/gu, '-');
  const safeVersion = version.replace(/[\\/:*?"<>|]/gu, '-');
  return `${safeName}-${safeVersion}-${sha256.slice(0, 16)}.tgz`;
}

/**
 * Refuse a staging directory inside the checkout, inside any git worktree, or
 * under a `.tmp` path: a profile that records such a path breaks when the
 * checkout or scratch directory is removed.
 */
export function assertDurableStagingDirectory({ dshHome, profile, repoRoot, exists = existsSync }) {
  const directory = stagingDirectory(dshHome, profile);
  let canonicalDirectory;
  let canonicalRepo;
  try {
    canonicalDirectory = canonicalPath(directory);
    canonicalRepo = canonicalPath(repoRoot);
  } catch (error) {
    throw new EnvironmentError(`cannot resolve the staging directory ${directory}: ${errorMessage(error)}`);
  }
  if (isSameOrInside(canonicalDirectory, canonicalRepo)) {
    throw new EnvironmentError(`refusing to stage the tarball inside the working checkout (${canonicalDirectory}); pass --dsh-home pointing outside the repository`);
  }
  if (canonicalDirectory.split(/[\\/]+/u).some((part) => part.toLowerCase() === '.tmp')) {
    throw new EnvironmentError(`refusing to stage the tarball under a .tmp directory (${canonicalDirectory}); the profile would record a disposable path`);
  }
  let current = canonicalDirectory;
  for (;;) {
    if (exists(join(current, '.git'))) {
      throw new EnvironmentError(`refusing to stage the tarball inside a git checkout (${current}); pass a DSH home outside any repository`);
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return directory;
}

/**
 * Copy verified bytes to their durable per-profile location.
 *
 * Identical bytes at the target are reused. A different file at the same
 * content-hash-qualified name is refused rather than overwritten, because a
 * profile may still reference it.
 */
export function stageVerifiedTarball({ bytes, sha256, dshHome, profile, packageName, version, repoRoot, exists = existsSync, stagingDir }) {
  if (!Buffer.isBuffer(bytes)) throw new TypeError('stageVerifiedTarball requires the verified tarball bytes');
  const directory = assertDurableStagingDirectory({ dshHome, profile, repoRoot, exists });
  if (stagingDir !== undefined && resolve(stagingDir) !== resolve(directory)) {
    throw new EnvironmentError(`staging directory mismatch: ${stagingDir} (expected ${directory})`);
  }
  const target = join(directory, stagedFileName({ packageName, version, sha256 }));
  if (exists(target)) {
    let existingHash;
    try {
      existingHash = sha256File(target);
    } catch (error) {
      throw new EnvironmentError(`could not read the existing staged tarball at ${target}: ${errorMessage(error)}`);
    }
    if (existingHash !== sha256) {
      throw new InstallError(`staged tarball ${target} already exists with different bytes (sha256 ${existingHash.slice(0, 16)}… vs ${sha256.slice(0, 16)}…); refusing to overwrite a file that a profile may reference`);
    }
    return { stagedPath: target, reused: true };
  }
  let partial;
  try {
    mkdirSync(directory, { recursive: true });
    partial = `${target}.partial-${process.pid}-${randomBytes(6).toString('hex')}`;
    writeFileSync(partial, bytes, { flag: 'wx' });
    if (sha256File(partial) !== sha256) {
      throw new InstallError(`staged copy ${partial} does not match the verified tarball (sha256 mismatch)`);
    }
    try {
      renameSync(partial, target);
    } catch (error) {
      if (exists(target) && sha256File(target) === sha256) {
        try { unlinkSync(partial); } catch { /* another run already installed the identical file */ }
        return { stagedPath: target, reused: true };
      }
      throw error;
    }
  } catch (error) {
    if (partial !== undefined) {
      try { unlinkSync(partial); } catch { /* the original error matters more */ }
    }
    if (error instanceof InstallError) throw error;
    throw new EnvironmentError(`could not stage the verified tarball at ${target}: ${errorMessage(error)}`);
  }
  return { stagedPath: target, reused: false };
}

// ---------------------------------------------------------------------------
// Native execution support
// ---------------------------------------------------------------------------

export function isEpermBusy(text) {
  return typeof text === 'string' && /EPERM|EBUSY/u.test(text);
}

export function mentionsRestart(text) {
  if (typeof text !== 'string' || text === '') return false;
  return /\b(?:need(?:s|ed)?|require(?:s|d)?|must|please)\b[^\n]{0,60}\b(?:restart|reload)\b|\b(?:restart|reload)\b[^\n]{0,40}\b(?:required|needed|to (?:apply|load|activate))\b/iu.test(text);
}

/** Capture and tee writes to process.stdout/stderr during an in-process native call. */
export function captureProcessOutput(limit = MAX_NATIVE_OUTPUT) {
  let text = '';
  const streams = [process.stdout, process.stderr];
  const originals = streams.map((stream) => stream.write);
  streams.forEach((stream, index) => {
    stream.write = function write(chunk, encoding, callback) {
      try {
        const piece = typeof chunk === 'string' ? chunk : Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
        text = `${text}${piece}`.slice(-limit);
      } catch {
        // capture must never break the native output
      }
      return originals[index].call(stream, chunk, encoding, callback);
    };
  });
  return {
    get output() { return text; },
    restore() {
      streams.forEach((stream, index) => { stream.write = originals[index]; });
    },
  };
}

/** Default re-exec implementation: spawn the Electron binary as Node, inheriting stdio. */
export function defaultSpawnReexec(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    env: options.env,
    shell: false,
    stdio: 'inherit',
    windowsHide: true,
  });
  return { status: result.status, signal: result.signal, error: result.error };
}

/** Default CLI implementation: spawn without a shell, tee stdout/stderr, capture a bounded tail. */
export function defaultSpawnCli(command, args, options = {}) {
  const io = options.io ?? { stdout: process.stdout, stderr: process.stderr };
  return new Promise((resolvePromise) => {
    let child;
    try {
      child = spawnChild(command, args, {
        cwd: options.cwd,
        env: options.env,
        shell: false,
        windowsHide: true,
        stdio: ['inherit', 'pipe', 'pipe'],
      });
    } catch (error) {
      resolvePromise({ code: null, signal: null, error, output: '' });
      return;
    }
    let output = '';
    const relay = (streamName) => (chunk) => {
      const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
      output = `${output}${text}`.slice(-MAX_NATIVE_OUTPUT);
      const target = streamName === 'stdout' ? io.stdout : io.stderr;
      try { target.write(chunk); } catch { /* output relay is best effort */ }
    };
    child.stdout?.on('data', relay('stdout'));
    child.stderr?.on('data', relay('stderr'));
    child.on('error', (error) => resolvePromise({ code: null, signal: null, error, output }));
    child.on('close', (code, signal) => resolvePromise({ code, signal, output }));
  });
}
