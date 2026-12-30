// Resolve a DSH CLI and build a shell-free invocation that is safe on Windows .cmd shims.
// Dev-only helper; it never hardcodes an installation path.
import fs from 'node:fs';
import path from 'node:path';

const WINDOWS_SHIM = /\.(?:cmd|bat)$/i;
const WINDOWS_EXECUTABLE = /\.(?:exe|com)$/i;
// Outside quotes cmd.exe expands %VAR% and (with delayed expansion) !VAR!, and quotes delimit
// arguments. Quoting protects spaces and &|<>() but not these characters, so reject them.
const UNSAFE_CMD_CHARS = /["%!\r\n\0]/;

function isFile(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function envValue(env, name) {
  if (env[name] !== undefined) return env[name];
  const key = Object.keys(env).find((item) => item.toLowerCase() === name.toLowerCase());
  return key === undefined ? undefined : env[key];
}

/**
 * Resolve the DSH CLI from an explicit option, DSH_CLI, or PATH.
 * @param {{ cli?: string, env?: Record<string, string | undefined>, platform?: NodeJS.Platform, cwd?: string }} [options]
 * @returns {string} absolute path to the CLI file
 */
export function resolveDshCli(options = {}) {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const cwd = options.cwd ?? process.cwd();
  const fromEnv = envValue(env, 'DSH_CLI');
  const explicit = options.cli !== undefined && options.cli !== null && options.cli !== '' ? options.cli : fromEnv;
  if (explicit !== undefined && explicit !== null && explicit !== '') {
    if (typeof explicit !== 'string') throw new TypeError('DSH CLI option must be a string path.');
    const candidate = path.resolve(cwd, explicit);
    if (!isFile(candidate)) {
      throw new Error(`DSH CLI not found or not a file: ${candidate}. Pass --cli <path>, set DSH_CLI, or add dsh to PATH.`);
    }
    return candidate;
  }
  const pathVar = envValue(env, 'PATH') ?? '';
  const directories = pathVar.split(platform === 'win32' ? ';' : ':').filter(Boolean);
  const extensions = platform === 'win32'
    ? ['', ...(envValue(env, 'PATHEXT') || '.COM;.EXE;.BAT;.CMD').split(';').map((item) => item.trim()).filter(Boolean)]
    : [''];
  for (const directory of directories) {
    const trimmed = directory.trim().replace(/^"(.*)"$/, '$1');
    if (!trimmed) continue;
    for (const extension of extensions) {
      const candidate = path.resolve(trimmed, `dsh${extension}`);
      if (isFile(candidate)) return candidate;
    }
  }
  throw new Error('DSH CLI not found. Pass --cli <path> or set DSH_CLI, or add the dsh executable to PATH.');
}

function quoteWindowsCommandArgument(value, label) {
  if (typeof value !== 'string') throw new TypeError(`${label} must be a string.`);
  if (UNSAFE_CMD_CHARS.test(value)) {
    throw new Error(`Refusing ${label} for Windows cmd.exe because it contains a quote, percent sign, exclamation mark, newline, or NUL: ${JSON.stringify(value)}`);
  }
  return `"${value}"`;
}

/**
 * Build the child_process.spawn command/args for the DSH CLI.
 * POSIX executables and Windows .exe files are spawned directly. Windows .cmd/.bat shims are
 * invoked through cmd.exe /d /s /c with every token double-quoted and unsafe metacharacters rejected.
 * @param {string} cliPath
 * @param {readonly string[]} args
 * @param {{ platform?: NodeJS.Platform, env?: Record<string, string | undefined> }} [options]
 */
export function buildDshInvocation(cliPath, args = [], options = {}) {
  if (typeof cliPath !== 'string' || cliPath === '') throw new TypeError('DSH CLI path must be a non-empty string.');
  if (!Array.isArray(args)) throw new TypeError('DSH CLI arguments must be an array.');
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const commandArgs = args.map((arg, index) => {
    if (typeof arg !== 'string') throw new TypeError(`DSH CLI argument ${index} must be a string.`);
    return arg;
  });
  if (platform !== 'win32') {
    return { command: cliPath, args: commandArgs, options: { shell: false, windowsHide: true } };
  }
  const extension = path.win32.extname(cliPath).toLowerCase();
  if (WINDOWS_EXECUTABLE.test(extension)) {
    return { command: cliPath, args: commandArgs, options: { shell: false, windowsHide: true } };
  }
  if (!WINDOWS_SHIM.test(extension)) {
    throw new Error(`Unsupported DSH CLI on Windows: ${cliPath}. Expected dsh.cmd, dsh.bat, or dsh.exe.`);
  }
  const comspec = envValue(env, 'ComSpec') || 'cmd.exe';
  const parts = [
    quoteWindowsCommandArgument(cliPath, 'DSH CLI path'),
    ...commandArgs.map((arg, index) => quoteWindowsCommandArgument(arg, `DSH CLI argument ${index}`)),
  ];
  // cmd.exe /s strips the first and last quote, leaving the inner quoted command and arguments.
  const commandLine = `"${parts.join(' ')}"`;
  return {
    command: comspec,
    args: ['/d', '/s', '/c', commandLine],
    options: { shell: false, windowsVerbatimArguments: true, windowsHide: true },
  };
}
