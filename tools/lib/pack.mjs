// Create a fresh release tarball with pnpm without lifecycle scripts, network
// access, or shell interpolation of user-controlled strings (dev-only).
import { spawnSync } from 'node:child_process';
import {
  accessSync,
  constants,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  statSync,
} from 'node:fs';
import { delimiter, join, resolve } from 'node:path';
import { repoRoot } from './paths.mjs';

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_BUFFER = 16 * 1024 * 1024;

export class PackError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'PackError';
    this.code = details.code ?? 'pack-failed';
    this.stdout = details.stdout ?? '';
    this.stderr = details.stderr ?? '';
    this.exitCode = details.exitCode ?? null;
  }
}

function isRegularFile(filePath) {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isExecutableFile(filePath) {
  try {
    if (!statSync(filePath).isFile()) return false;
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function pathDirectories(env) {
  const pathValue = env.PATH ?? env.Path ?? env.path ?? '';
  return pathValue
    .split(delimiter)
    .map((directory) => directory.trim().replace(/^"(.*)"$/, '$1'))
    .filter((directory) => directory !== '');
}

function resolvePnpmCommand(pnpmOption, env) {
  const command = pnpmOption ?? 'pnpm';
  const explicitPath = command.includes('/') || command.includes('\\') || /^[A-Za-z]:/.test(command);
  if (explicitPath) {
    const candidate = resolve(command);
    const usable = process.platform === 'win32' ? isRegularFile(candidate) : isExecutableFile(candidate);
    if (!usable) {
      throw new PackError(`pnpm executable is missing or not executable: ${command}`, { code: 'pnpm-not-found' });
    }
    return {
      path: candidate,
      viaCmd: process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(candidate),
    };
  }

  const directories = pathDirectories(env);
  if (process.platform === 'win32') {
    const hasExtension = /\.(?:exe|cmd|bat|com)$/i.test(command);
    const candidateNames = hasExtension ? [command] : ['.exe', '.cmd', '.bat', '.com'].map((extension) => `${command}${extension}`);
    for (const directory of directories) {
      for (const candidateName of candidateNames) {
        const candidate = join(directory, candidateName);
        if (isRegularFile(candidate)) {
          return { path: candidate, viaCmd: /\.(?:cmd|bat)$/i.test(candidate) };
        }
      }
    }
  } else {
    for (const directory of directories) {
      const candidate = join(directory, command);
      if (isExecutableFile(candidate)) return { path: candidate, viaCmd: false };
    }
  }
  throw new PackError('pnpm was not found on PATH; install pnpm or pass --tarball <path>', { code: 'pnpm-not-found' });
}

function quoteCmdArgument(value) {
  const text = String(value);
  // The pnpm shim is a .cmd batch file, so cmd.exe must parse the command
  // line. Every argument here is internally generated or a resolved path; the
  // whitelist below guarantees it is a single quoted token with no expansion.
  if (/[\u0000\r\n"]/.test(text)) {
    throw new PackError('cannot safely pass an argument containing a quote or control character to cmd.exe');
  }
  if (text.includes('%')) {
    throw new PackError('cannot safely pass an argument containing "%" through the pnpm cmd.exe shim');
  }
  return `"${text}"`;
}

function describeProcessFailure(run, stdout, stderr) {
  if (run.error) return `failed to run pnpm pack: ${run.error.message}`;
  if (run.status !== 0) {
    const status = run.status === null ? `signal ${run.signal ?? 'unknown'}` : `status ${run.status}`;
    const chatter = `${stderr}\n${stdout}`.trim();
    const tail = chatter === '' ? '' : `: ${chatter.slice(-800)}`;
    return `pnpm pack exited with ${status}${tail}`;
  }
  return null;
}

/**
 * Pack the repository into a fresh unique directory under
 * `<root>/.tmp/pack-verify/`. Returns the single produced `.tgz` and captured
 * command output; throws PackError on any failure.
 */
export function packFresh(options = {}) {
  const root = resolve(options.root ?? repoRoot);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBuffer = options.maxBuffer ?? DEFAULT_MAX_BUFFER;
  const packParent = join(root, '.tmp', 'pack-verify');
  mkdirSync(packParent, { recursive: true });
  const directory = mkdtempSync(join(packParent, 'run-'));

  const env = {
    ...process.env,
    CI: 'true',
    // pnpm 12 reads pnpm_config_*; older versions and npm-compatible tooling
    // read npm_config_*. Set both so lifecycle scripts stay disabled.
    pnpm_config_ignore_scripts: 'true',
    npm_config_ignore_scripts: 'true',
    pnpm_config_offline: 'true',
    npm_config_offline: 'true',
    pnpm_config_update_notifier: 'false',
    npm_config_update_notifier: 'false',
    COREPACK_ENABLE_DOWNLOAD_PROMPT: '0',
    COREPACK_ENABLE_NETWORK: '0',
    NO_COLOR: '1',
    ...(options.env ?? {}),
  };
  const command = resolvePnpmCommand(options.pnpm, env);
  const args = ['pack', '--pack-destination', directory, '--ignore-scripts'];
  let run;
  if (command.viaCmd) {
    const comspec = env.ComSpec ?? env.COMSPEC ?? 'cmd.exe';
    const line = [command.path, ...args].map(quoteCmdArgument).join(' ');
    run = spawnSync(comspec, ['/d', '/v:off', '/s', '/c', `"${line}"`], {
      cwd: root,
      env,
      encoding: 'utf8',
      windowsVerbatimArguments: true,
      timeout: timeoutMs,
      maxBuffer,
    });
  } else {
    run = spawnSync(command.path, args, {
      cwd: root,
      env,
      encoding: 'utf8',
      shell: false,
      timeout: timeoutMs,
      maxBuffer,
    });
  }
  const stdout = typeof run.stdout === 'string' ? run.stdout : '';
  const stderr = typeof run.stderr === 'string' ? run.stderr : '';
  const failure = describeProcessFailure(run, stdout, stderr);
  if (failure !== null) {
    throw new PackError(failure, {
      code: run.error ? 'pnpm-spawn-failed' : 'pnpm-exited-nonzero',
      stdout,
      stderr,
      exitCode: run.status,
    });
  }

  const tarballs = [];
  for (const name of readdirSync(directory)) {
    if (!name.toLowerCase().endsWith('.tgz')) continue;
    const candidate = join(directory, name);
    let stats;
    try {
      stats = lstatSync(candidate);
    } catch {
      continue;
    }
    if (stats.isFile()) tarballs.push(candidate);
  }
  if (tarballs.length !== 1) {
    throw new PackError(
      `pnpm pack must produce exactly one fresh .tgz file in ${directory}, found ${tarballs.length}`,
      { code: 'unexpected-pack-output', stdout, stderr },
    );
  }
  return { tarball: tarballs[0], directory, stdout, stderr };
}
