// Resolve and run npm without shell interpolation. On Windows npm is a .cmd
// shim, so cmd.exe must parse the line; every argument is validated and quoted
// by this module instead of passing user input through a shell.
import { spawnSync } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { delimiter, join, resolve } from 'node:path';

const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_BUFFER = 8 * 1024 * 1024;

export class NpmCommandError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'NpmCommandError';
    this.code = code;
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

/**
 * Locate npm. Returns { path, viaCmd }. A missing executable throws
 * NpmCommandError with code "npm-not-found"; callers report that as unknown,
 * never as a pass or as registry absence.
 */
export function resolveNpmCommand(npmOption, env = process.env) {
  const command = npmOption ?? 'npm';
  if (typeof command !== 'string' || command === '') {
    throw new NpmCommandError('npm executable must be a non-empty string', 'npm-not-found');
  }
  const explicitPath = command.includes('/') || command.includes('\\') || /^[A-Za-z]:/.test(command);
  if (explicitPath) {
    const candidate = resolve(command);
    const usable = process.platform === 'win32' ? isRegularFile(candidate) : isExecutableFile(candidate);
    if (!usable) {
      throw new NpmCommandError(`npm executable is missing or not executable: ${command}`, 'npm-not-found');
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
  throw new NpmCommandError('npm was not found on PATH; pass --npm <path> or install npm', 'npm-not-found');
}

function quoteCmdArgument(value) {
  const text = String(value);
  // cmd.exe expands %VAR% even inside quotes, and a double quote would end the
  // quoted token. Reject both rather than interpolating user input.
  if (/[\u0000\r\n"]/.test(text)) {
    throw new NpmCommandError('cannot safely pass an argument containing a quote or control character to cmd.exe', 'unsafe-argument');
  }
  if (text.includes('%')) {
    throw new NpmCommandError('cannot safely pass an argument containing "%" through the npm cmd.exe shim', 'unsafe-argument');
  }
  return `"${text}"`;
}

function normalizeRun(run) {
  const stdout = typeof run.stdout === 'string' ? run.stdout : '';
  const stderr = typeof run.stderr === 'string' ? run.stderr : '';
  if (run.error) {
    return {
      status: run.status ?? null,
      signal: run.signal ?? null,
      stdout,
      stderr,
      error: {
        code: run.error.code ?? 'spawn-failed',
        message: run.error.message ?? String(run.error),
      },
      timedOut: run.error.code === 'ETIMEDOUT',
    };
  }
  return {
    status: run.status ?? null,
    signal: run.signal ?? null,
    stdout,
    stderr,
    error: null,
    timedOut: false,
  };
}

/**
 * Run npm with an argument array and no shell. Returns a normalized result
 * instead of throwing on spawn errors so callers can classify them as
 * "unknown". options: { executable, cwd, env, timeoutMs, maxBuffer }.
 */
export function runNpm(args, options = {}) {
  if (!Array.isArray(args) || args.some((arg) => typeof arg !== 'string')) {
    return {
      status: null,
      signal: null,
      stdout: '',
      stderr: '',
      error: { code: 'invalid-arguments', message: 'npm arguments must be an array of strings' },
      timedOut: false,
    };
  }
  const env = {
    ...process.env,
    NO_COLOR: '1',
    npm_config_update_notifier: 'false',
    ...(options.env ?? {}),
  };
  const cwd = options.cwd ?? process.cwd();
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBuffer = options.maxBuffer ?? DEFAULT_MAX_BUFFER;
  let command;
  try {
    command = resolveNpmCommand(options.executable, env);
  } catch (error) {
    return {
      status: null,
      signal: null,
      stdout: '',
      stderr: '',
      error: {
        code: error instanceof NpmCommandError ? error.code : 'npm-not-found',
        message: error instanceof Error ? error.message : String(error),
      },
      timedOut: false,
    };
  }

  if (command.viaCmd) {
    try {
      const comspec = env.ComSpec ?? env.COMSPEC ?? 'cmd.exe';
      const line = [command.path, ...args].map(quoteCmdArgument).join(' ');
      const run = spawnSync(comspec, ['/d', '/v:off', '/s', '/c', `"${line}"`], {
        cwd,
        env,
        encoding: 'utf8',
        windowsVerbatimArguments: true,
        windowsHide: true,
        timeout: timeoutMs,
        maxBuffer,
      });
      return normalizeRun(run);
    } catch (error) {
      return {
        status: null,
        signal: null,
        stdout: '',
        stderr: '',
        error: {
          code: error instanceof NpmCommandError ? error.code : 'npm-spawn-failed',
          message: error instanceof Error ? error.message : String(error),
        },
        timedOut: false,
      };
    }
  }

  try {
    const run = spawnSync(command.path, args, {
      cwd,
      env,
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
      timeout: timeoutMs,
      maxBuffer,
    });
    return normalizeRun(run);
  } catch (error) {
    return {
      status: null,
      signal: null,
      stdout: '',
      stderr: '',
      error: {
        code: error?.code === 'ETIMEDOUT' ? 'ETIMEDOUT' : 'npm-spawn-failed',
        message: error instanceof Error ? error.message : String(error),
      },
      timedOut: error?.code === 'ETIMEDOUT',
    };
  }
}
