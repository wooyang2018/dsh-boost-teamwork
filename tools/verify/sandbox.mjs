#!/usr/bin/env node
// Isolated real DSH Web sandbox for verification layers.
// Creates a disposable DSH_HOME under <repo>/.tmp/verify-sandbox, installs a caller-supplied
// plugin tarball through the public DSH CLI, starts `dsh web` on loopback/ephemeral port 0,
// and composes seed-run.mjs and fault-proxy.mjs when requested.
// Security: the live token URL is returned only on the in-memory `url` getter. Descriptor, logs,
// and CLI summaries use the redacted `safeUrl` and never contain the token, env values, or headers.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import net from 'node:net';
import { parseArgs, stringArg } from '../lib/args.mjs';
import { isMain } from '../lib/entry.mjs';
import { repoRoot, tmpRoot } from '../lib/paths.mjs';
import { buildDshInvocation, resolveDshCli } from '../lib/dsh-resolve.mjs';
import { assertIsolatedHome, assertRootUnderTmp, canonicalPath } from '../lib/dsh-home-guard.mjs';

const DEFAULT_PROFILE = 'verify';
const DEFAULT_ROOT = path.join(tmpRoot, 'verify-sandbox');
const PROFILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
// Shipped profiles that do not serve the Web app. `web` is supported; custom names are
// initialized from the shipped web template before the plugin is installed.
const SHIPPED_NON_WEB_PROFILES = new Set(['tui', 'rescue', 'headless']);
const SEED_KINDS = new Set(['boost-human-gate']);
const FAULT_MODES = Object.freeze(['pass', 'cut-sse', 'down']);
const SEED_SCRIPT = path.join(repoRoot, 'tools', 'verify', 'seed-run.mjs');
const PROXY_SCRIPT = path.join(repoRoot, 'tools', 'verify', 'fault-proxy.mjs');
const DEFAULT_START_TIMEOUT_MS = 60_000;
const DEFAULT_INSTALL_TIMEOUT_MS = 180_000;
const DEFAULT_SEED_TIMEOUT_MS = 30_000;
const DEFAULT_PROXY_TIMEOUT_MS = 15_000;
const OUTPUT_CAP = 1024 * 1024;

function positiveInt(value, fallback, label) {
  if (value === undefined || value === null) return fallback;
  if (!Number.isInteger(value) || value <= 0) throw new TypeError(`${label} must be a positive integer (milliseconds).`);
  return value;
}

function appendCapped(current, chunk, max = OUTPUT_CAP) {
  if (current.length >= max) return current;
  const next = current + String(chunk);
  return next.length > max ? `${next.slice(0, max)}\n[output truncated by verify sandbox]\n` : next;
}

function truncate(text, max) {
  const value = String(text ?? '');
  return value.length > max ? `${value.slice(0, max)}… [truncated]` : value;
}

function isLoopbackHostname(hostname) {
  const host = String(hostname || '').toLowerCase();
  return host === 'localhost' || host === '::1' || host === '[::1]' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

/** Remove the DSH token (and any other token-like query parameter), credentials, and fragment. */
export function stripToken(urlString) {
  const parsed = new URL(urlString);
  for (const key of [...parsed.searchParams.keys()]) {
    if (key.toLowerCase().includes('token')) parsed.searchParams.delete(key);
  }
  parsed.username = '';
  parsed.password = '';
  parsed.hash = '';
  return parsed.href;
}

/** Find the first loopback URL carrying a token in captured DSH output. */
export function parseStartupUrl(output) {
  const text = String(output ?? '').replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '');
  const pattern = /https?:\/\/[^\s"'<>]+/gi;
  let match;
  while ((match = pattern.exec(text)) !== null) {
    const raw = match[0].replace(/[),.;\]]+$/, '');
    let parsed;
    try {
      parsed = new URL(raw);
    } catch {
      continue;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;
    if (!isLoopbackHostname(parsed.hostname)) continue;
    const token = parsed.searchParams.get('token');
    if (token === null || token === '') continue;
    return { url: parsed.href, token, safeUrl: stripToken(parsed.href) };
  }
  return null;
}

/** Redact known secrets plus generic token, authorization, cookie, and bearer patterns. */
export function sanitizeText(text, secrets = []) {
  let out = String(text ?? '');
  const values = [...new Set((Array.isArray(secrets) ? secrets : [secrets])
    .filter((value) => typeof value === 'string' && value.length >= 3))]
    .sort((a, b) => b.length - a.length);
  for (const value of values) out = out.split(value).join('REDACTED');
  out = out.replace(/([?&](?:token|access_token|api_key|key)=)[^&\s"'<>]+/gi, '$1REDACTED');
  out = out.replace(/\b(authorization|proxy-authorization)\s*:\s*[^\r\n]+/gi, '$1: REDACTED');
  out = out.replace(/\b(set-cookie|cookie)\s*:\s*[^\r\n]+/gi, '$1: REDACTED');
  out = out.replace(/\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/g, '$1 REDACTED');
  return out;
}

function waitForExit(child, timeoutMs) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    let settled = false;
    let timer;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.off('exit', done);
      child.off('close', done);
      child.off('error', done);
      resolve(true);
    };
    child.once('exit', done);
    child.once('close', done);
    child.once('error', done);
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.off('exit', done);
      child.off('close', done);
      child.off('error', done);
      resolve(false);
    }, timeoutMs);
  });
}

function runKillCommand(command, args) {
  return new Promise((resolve) => {
    let child;
    let timer;
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    try {
      child = spawn(command, args, { stdio: 'ignore', windowsHide: true, shell: false });
    } catch (error) {
      resolve({ error });
      return;
    }
    timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      done({ timedOut: true });
    }, 5000);
    child.once('exit', (code) => done({ code }));
    child.once('error', (error) => done({ error }));
  });
}

/**
 * Terminate only the spawned owned process tree. On Windows use taskkill /T /F against the exact
 * owned PID; on POSIX signal the detached child's own process group, then escalate to SIGKILL.
 */
async function terminateOwnedTree(child, options = {}) {
  const platform = options.platform ?? process.platform;
  const graceMs = options.graceMs ?? 3000;
  const forceMs = options.forceMs ?? 3000;
  if (!child || child.pid === undefined) return { terminated: true, escalated: false };
  if (child.exitCode !== null || child.signalCode !== null) return { terminated: true, escalated: false };
  const pid = child.pid;
  if (platform === 'win32') {
    const systemRoot = process.env.SystemRoot || process.env.SYSTEMROOT || 'C:\\Windows';
    const taskkill = path.win32.join(systemRoot, 'System32', 'taskkill.exe');
    await runKillCommand(taskkill, ['/PID', String(pid), '/T', '/F']);
    let exited = await waitForExit(child, forceMs);
    if (!exited) {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      exited = await waitForExit(child, 1500);
    }
    return { terminated: exited, escalated: true };
  }
  const signal = (name) => {
    try {
      process.kill(-pid, name);
    } catch (error) {
      if (error.code === 'ESRCH') return;
      try { child.kill(name); } catch { /* ignore */ }
    }
  };
  let escalated = false;
  signal('SIGTERM');
  let exited = await waitForExit(child, graceMs);
  if (!exited) {
    escalated = true;
    signal('SIGKILL');
    exited = await waitForExit(child, forceMs);
  }
  return { terminated: exited, escalated };
}

function createUniqueRunDir(root) {
  const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '');
  for (let attempt = 0; attempt < 30; attempt += 1) {
    const candidate = path.join(root, `${stamp}-${crypto.randomBytes(4).toString('hex')}`);
    try {
      fs.mkdirSync(candidate);
      return canonicalPath(candidate);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
  throw new Error(`Could not create a unique sandbox run directory under ${root}`);
}

function selectSafeLoopbackPort() {
  return new Promise((resolve, reject) => {
    let attempts = 0;
    const probe = () => {
      const server = net.createServer();
      server.unref();
      server.once('error', () => {
        if (attempts < 20) {
          attempts += 1;
          probe();
          return;
        }
        reject(new Error('Could not find a free browser-safe loopback port for DSH.'));
      });
      server.listen(30000 + crypto.randomInt(0, 15000), '127.0.0.1', () => {
        const address = server.address();
        if (address === null || typeof address === 'string') {
          server.close(() => reject(new Error('Could not resolve the DSH loopback port.')));
          return;
        }
        const { port } = address;
        server.close(() => resolve(port));
      });
    };
    probe();
  });
}

function normalizeExtraEnv(env) {
  const normalized = {};
  if (env === undefined) return normalized;
  if (!env || typeof env !== 'object' || Array.isArray(env)) throw new TypeError('env must be an object of string values.');
  for (const [key, value] of Object.entries(env)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error(`Invalid environment variable name: ${JSON.stringify(key)}`);
    if (key.toLowerCase() === 'dsh_home') throw new Error('env must not override DSH_HOME; the sandbox owns the isolated home.');
    if (typeof value !== 'string') throw new TypeError(`Environment variable ${key} must be a string.`);
    if (value.includes('\0')) throw new Error(`Environment variable ${key} must not contain NUL.`);
    normalized[key] = value;
  }
  return normalized;
}

function normalizePatches(patches, cwd) {
  if (patches === undefined) return [];
  if (!Array.isArray(patches)) throw new TypeError('extraPatches must be an array of patch file paths.');
  return patches.map((file) => {
    if (typeof file !== 'string' || file.trim() === '') throw new Error('Each extra patch must be a non-empty file path.');
    const absolute = path.resolve(cwd, file);
    let stat;
    try {
      stat = fs.statSync(absolute);
    } catch {
      throw new Error(`Extra patch file not found: ${absolute}`);
    }
    if (!stat.isFile()) throw new Error(`Extra patch is not a file: ${absolute}`);
    return absolute;
  });
}

function normalizeHostArgs(hostArgs) {
  if (hostArgs === undefined) return [];
  if (!Array.isArray(hostArgs) || hostArgs.some((item) => typeof item !== 'string')) {
    throw new TypeError('hostArgs must be an array of strings.');
  }
  return [...hostArgs];
}

export class DshSandbox {
  #liveUrl = null;

  /** The live tokenized URL. In-memory only; never serialized into the descriptor or logs. */
  get url() {
    return this.#liveUrl;
  }

  get state() {
    return this._state;
  }

  constructor(options = {}) {
    if (!options || typeof options !== 'object') throw new TypeError('createSandbox(options) requires an options object.');
    const cwd = options.cwd ?? process.cwd();
    const profile = options.profile ?? DEFAULT_PROFILE;
    const homeBase = options.homeDir ?? os.homedir();

    // 1. Validate caller inputs before writing anything to disk.
    if (typeof options.tarball !== 'string' || options.tarball.trim() === '') {
      throw new Error('A packed plugin tarball is required. Pass --tarball <file> or set options.tarball.');
    }
    const tarball = path.resolve(cwd, options.tarball);
    let tarballStat;
    try {
      tarballStat = fs.statSync(tarball);
    } catch {
      throw new Error(`Plugin tarball not found: ${tarball}. Pack the plugin first (for example: pnpm pack --pack-destination <dir>) and pass the tarball.`);
    }
    if (!tarballStat.isFile()) throw new Error(`Plugin tarball is not a file: ${tarball}`);

    if (typeof profile !== 'string' || !PROFILE_NAME.test(profile)) {
      throw new Error(`Invalid profile name: ${JSON.stringify(profile)}. Use letters, digits, dot, dash, or underscore.`);
    }
    if (SHIPPED_NON_WEB_PROFILES.has(profile)) {
      throw new Error(`Profile "${profile}" is a shipped profile without the Web app. Use "web" or a custom profile name such as "verify".`);
    }
    if (typeof homeBase !== 'string' || homeBase.trim() === '') throw new Error('Cannot determine the primary home directory for isolation checks.');

    let seed = null;
    if (options.seed !== undefined && options.seed !== null && options.seed !== false) {
      if (typeof options.seed !== 'object' || typeof options.seed.sessionId !== 'string' || options.seed.sessionId.trim() === '') {
        throw new Error('options.seed requires a non-empty sessionId.');
      }
      const kind = options.seed.kind === undefined ? 'boost-human-gate' : options.seed.kind;
      if (typeof kind !== 'string' || !SEED_KINDS.has(kind)) {
        throw new Error(`Unsupported seed kind: ${JSON.stringify(kind)}. Valid kinds: ${[...SEED_KINDS].join(', ')}.`);
      }
      seed = { sessionId: options.seed.sessionId, kind };
    }

    let fault = null;
    if (options.faultProxy === true) {
      fault = { port: 0 };
    } else if (options.faultProxy !== undefined && options.faultProxy !== null && options.faultProxy !== false) {
      if (typeof options.faultProxy !== 'object') throw new TypeError('options.faultProxy must be true, false, or an object such as { port: 0 }.');
      const port = options.faultProxy.port === undefined ? 0 : Number(options.faultProxy.port);
      if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`Invalid fault proxy port: ${JSON.stringify(options.faultProxy.port)}`);
      fault = { port };
    }

    const extraEnv = normalizeExtraEnv(options.env);
    const hostArgs = normalizeHostArgs(options.hostArgs);
    const patches = normalizePatches(options.extraPatches, cwd);

    const timeouts = {
      startMs: positiveInt(options.startTimeoutMs, DEFAULT_START_TIMEOUT_MS, 'startTimeoutMs'),
      installMs: positiveInt(options.installTimeoutMs, DEFAULT_INSTALL_TIMEOUT_MS, 'installTimeoutMs'),
      seedMs: positiveInt(options.seedTimeoutMs, DEFAULT_SEED_TIMEOUT_MS, 'seedTimeoutMs'),
      proxyMs: positiveInt(options.proxyTimeoutMs, DEFAULT_PROXY_TIMEOUT_MS, 'proxyTimeoutMs'),
    };

    // 2. Resolve the CLI and guard paths before creating anything.
    const cliPath = resolveDshCli({ cli: options.cli, env: process.env, cwd });
    const requestedRoot = options.root === undefined || options.root === null ? DEFAULT_ROOT : path.resolve(cwd, options.root);
    assertRootUnderTmp(requestedRoot, { repoRoot });
    assertIsolatedHome(requestedRoot, { homeDir: homeBase });
    fs.mkdirSync(requestedRoot, { recursive: true });
    const root = assertRootUnderTmp(requestedRoot, { repoRoot });
    assertIsolatedHome(root, { homeDir: homeBase });
    const runDir = createUniqueRunDir(root);
    assertIsolatedHome(runDir, { homeDir: homeBase });
    const home = path.join(runDir, 'dsh-home');
    const workspace = path.join(runDir, 'workspace');
    assertIsolatedHome(home, { homeDir: homeBase });
    fs.mkdirSync(workspace, { recursive: true });
    fs.mkdirSync(home, { recursive: true });
    const canonicalHome = assertIsolatedHome(home, { homeDir: homeBase });
    const canonicalWorkspace = canonicalPath(workspace);

    // 3. Public state.
    this.createdAt = new Date().toISOString();
    this.tarball = tarball;
    this.repoRoot = repoRoot;
    this.root = root;
    this.runDir = runDir;
    this.home = canonicalHome;
    this.workspace = canonicalWorkspace;
    this.profile = profile;
    this.profilePath = path.join(canonicalHome, 'profiles', profile);
    this.cliPath = cliPath;
    this.safeUrl = null;
    this.pid = null;
    this.logPath = path.join(runDir, 'dsh.log');
    this.stdoutLogPath = path.join(runDir, 'dsh.stdout.log');
    this.stderrLogPath = path.join(runDir, 'dsh.stderr.log');
    this.installLogPath = path.join(runDir, 'install.log');
    this.seedLogPath = path.join(runDir, 'seed.log');
    this.descriptorPath = path.join(runDir, 'sandbox.json');
    this.proxyModePath = path.join(runDir, 'proxy.mode');
    this.proxyLogPath = path.join(runDir, 'proxy.jsonl');
    this.proxyUrl = null;
    this.proxyPid = null;
    this.fault = {
      enabled: false,
      running: false,
      proxyUrl: null,
      modePath: null,
      logPath: null,
      mode: null,
      modes: [...FAULT_MODES],
    };
    this.exited = null;

    this._faultOption = fault;
    this._seed = seed;
    this._env = extraEnv;
    this._patches = patches;
    this._hostArgs = hostArgs;
    this._timeouts = timeouts;
    this._state = 'created';
    this._error = null;
    this._hostChild = null;
    this._proxyChild = null;
    this._proxyExited = false;
    this._proxyExitPromise = null;
    this._startPromise = null;
    this._stopPromise = null;
    this._stopping = false;
    this._stdoutRaw = '';
    this._stderrRaw = '';
    this._urlFound = false;
    this._urlDeferred = null;
    this._hostExit = null;
    this._resolveExited = null;
    // Extra env values live only in memory and are redacted if a child ever echoes them.
    this._secrets = Object.values(extraEnv).filter((value) => value.length >= 3);

    this._writeDescriptor();
  }

  _proxyRunning() {
    return Boolean(this._proxyChild) && !this._proxyExited;
  }

  _writeDescriptor() {
    const descriptor = {
      schema: 1,
      tool: 'tools/verify/sandbox.mjs',
      createdAt: this.createdAt,
      updatedAt: new Date().toISOString(),
      state: this._state,
      running: this._state === 'running',
      runDir: this.runDir,
      home: this.home,
      profile: this.profile,
      profilePath: this.profilePath,
      workspace: this.workspace,
      cli: this.cliPath,
      url: this.safeUrl,
      pid: this.pid,
      logPath: this.logPath,
      stdoutLogPath: this.stdoutLogPath,
      stderrLogPath: this.stderrLogPath,
      installLogPath: this.installLogPath,
      seedLogPath: this._seed ? this.seedLogPath : null,
      seed: this._seed ? { sessionId: this._seed.sessionId, kind: this._seed.kind } : null,
      fault: this._faultOption
        ? {
            enabled: true,
            running: this._proxyRunning(),
            proxyUrl: this.proxyUrl,
            modePath: this.proxyModePath,
            logPath: this.proxyLogPath,
            mode: this.fault.mode,
            modes: [...FAULT_MODES],
            pid: this.proxyPid,
          }
        : { enabled: false },
      exit: this._hostExit,
      error: this._error,
    };
    fs.writeFileSync(this.descriptorPath, `${JSON.stringify(descriptor, null, 2)}\n`, 'utf8');
  }

  _sanitize(text) {
    return sanitizeText(text, this._secrets);
  }

  _childEnv(extra = {}) {
    const env = { ...process.env, DSH_HOME: this.home, ...extra };
    // NODE_OPTIONS can break the DSH/Electron child or inject hooks; keep every other variable.
    for (const key of Object.keys(env)) {
      if (key.toLowerCase() === 'node_options') delete env[key];
    }
    return env;
  }

  _spawn(invocation, { cwd, env }) {
    return spawn(invocation.command, invocation.args, {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      ...invocation.options,
      detached: process.platform !== 'win32',
    });
  }

  _runInvocation(invocation, { cwd, env, timeoutMs }) {
    return new Promise((resolve) => {
      let child;
      try {
        child = this._spawn(invocation, { cwd, env });
      } catch (error) {
        resolve({ code: null, signal: null, stdout: '', stderr: error.message, timedOut: false, spawnError: error });
        return;
      }
      let stdout = '';
      let stderr = '';
      let settled = false;
      let timedOut = false;
      let timer = null;
      const finish = (result) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        resolve(result);
      };
      child.stdout.on('data', (chunk) => { stdout = appendCapped(stdout, chunk); });
      child.stderr.on('data', (chunk) => { stderr = appendCapped(stderr, chunk); });
      child.once('error', (error) => {
        finish({ code: null, signal: null, stdout, stderr: appendCapped(stderr, `\n${error.message}`), timedOut, spawnError: error });
      });
      child.once('exit', (code, signal) => {
        finish({ code, signal, stdout, stderr, timedOut });
      });
      timer = setTimeout(async () => {
        if (settled) return;
        timedOut = true;
        await terminateOwnedTree(child, { graceMs: 1500, forceMs: 1500 });
        finish({ code: child.exitCode, signal: child.signalCode, stdout, stderr, timedOut: true });
      }, timeoutMs);
    });
  }

  _runCli(args, { timeoutMs }) {
    const invocation = buildDshInvocation(this.cliPath, args, { platform: process.platform, env: process.env });
    return this._runInvocation(invocation, { cwd: this.workspace, env: this._childEnv(), timeoutMs });
  }

  _stepError(label, result, timeoutMs) {
    const status = result.timedOut
      ? `timed out after ${timeoutMs}ms`
      : result.spawnError
        ? `could not start: ${result.spawnError.message}`
        : `exited with code ${result.code}${result.signal ? ` (signal ${result.signal})` : ''}`;
    const combined = this._sanitize(`${result.stderr || ''}\n${result.stdout || ''}`).trim();
    const detail = combined ? ` Output: ${truncate(combined, 1500)}` : ' No output was captured.';
    return `${label} ${status}.${detail} Run directory: ${this.runDir}`;
  }

  _assertTarball() {
    let stat;
    try {
      stat = fs.statSync(this.tarball);
    } catch {
      throw new Error(`Plugin tarball not found before start: ${this.tarball}. Pack the plugin first and pass the tarball.`);
    }
    if (!stat.isFile()) throw new Error(`Plugin tarball is not a file: ${this.tarball}`);
  }

  _writeInstallLog(result) {
    const text = [
      '# DSH plugin install (sanitized)',
      `profile: ${this.profile}`,
      `tarball: ${this.tarball}`,
      `exit: code=${result.code} signal=${result.signal} timedOut=${result.timedOut}`,
      '[stdout]',
      this._sanitize(result.stdout),
      '[stderr]',
      this._sanitize(result.stderr),
      '',
    ].join('\n');
    fs.writeFileSync(this.installLogPath, text, 'utf8');
  }

  _checkInstalledProfile() {
    const manifestPath = path.join(this.profilePath, 'package.json');
    if (!fs.existsSync(manifestPath)) {
      throw new Error(`DSH plugin add reported success but the profile manifest is missing: ${manifestPath}. Run directory: ${this.runDir}`);
    }
    let manifest;
    try {
      manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    } catch (error) {
      throw new Error(`DSH profile manifest is not valid JSON: ${manifestPath} (${error.message}). Run directory: ${this.runDir}`);
    }
    const dependencies = manifest && typeof manifest.dependencies === 'object' && manifest.dependencies !== null ? manifest.dependencies : {};
    if (Object.keys(dependencies).length === 0) {
      throw new Error(`DSH plugin add reported success but no plugin dependency was recorded in ${manifestPath}. Run directory: ${this.runDir}`);
    }
  }

  _writeHostLogs() {
    const stdout = this._sanitize(this._stdoutRaw);
    const stderr = this._sanitize(this._stderrRaw);
    fs.writeFileSync(this.stdoutLogPath, stdout, 'utf8');
    fs.writeFileSync(this.stderrLogPath, stderr, 'utf8');
    const ensureNewline = (value) => (value === '' || value.endsWith('\n') ? value : `${value}\n`);
    const combined = `# DSH Web process log (credentials redacted)\n[stdout]\n${ensureNewline(stdout)}[stderr]\n${ensureNewline(stderr)}`;
    fs.writeFileSync(this.logPath, combined, 'utf8');
  }

  _diagnosticTail() {
    const detail = this._sanitize(`${this._stdoutRaw}\n${this._stderrRaw}`).trim();
    const snippet = detail ? `Output: ${truncate(detail, 1200)}` : 'No output was captured from DSH Web.';
    return `${snippet} Diagnostic log: ${this.logPath} Run directory: ${this.runDir}`;
  }

  _detectStartupUrl() {
    if (this._urlFound) return;
    const parsed = parseStartupUrl(this._stdoutRaw) || parseStartupUrl(this._stderrRaw);
    if (!parsed) return;
    this.#liveUrl = parsed.url;
    this.safeUrl = parsed.safeUrl;
    this._secrets.push(parsed.token);
    this._urlFound = true;
    this._writeHostLogs();
    const deferred = this._urlDeferred;
    this._urlDeferred = null;
    if (deferred) deferred.resolve(parsed.url);
  }

  _onHostOutput(stream, chunk) {
    const text = String(chunk);
    if (stream === 'stdout') this._stdoutRaw = appendCapped(this._stdoutRaw, text);
    else this._stderrRaw = appendCapped(this._stderrRaw, text);
    this._detectStartupUrl();
  }

  _settleExited(result) {
    if (this._resolveExited) {
      const resolve = this._resolveExited;
      this._resolveExited = null;
      resolve(result);
    }
  }

  _hostCommandArgs(port = '0') {
    const patchArgs = this._patches.flatMap((file) => ['--patch', file]);
    const common = [...patchArgs, '--host', '127.0.0.1', '--port', String(port), '--no-open', ...this._hostArgs];
    return this.profile === 'web' ? ['web', ...common] : ['--profile', this.profile, ...common];
  }

  async _startHost() {
    this._state = 'starting';
    this._writeDescriptor();
    this._stdoutRaw = '';
    this._stderrRaw = '';
    this._urlFound = false;
    this._urlDeferred = null;
    this.#liveUrl = null;
    this.safeUrl = null;
    this._hostExit = null;
    const hostPort = await selectSafeLoopbackPort();
    const invocation = buildDshInvocation(this.cliPath, this._hostCommandArgs(hostPort), { platform: process.platform, env: process.env });
    let child;
    try {
      child = this._spawn(invocation, { cwd: this.workspace, env: this._childEnv(this._env) });
    } catch (error) {
      throw new Error(`Could not spawn DSH CLI (${this.cliPath}): ${error.message}`);
    }
    this._hostChild = child;
    this.pid = child.pid ?? null;
    this.exited = new Promise((resolve) => { this._resolveExited = resolve; });

    child.on('error', (error) => {
      const message = `Failed to spawn or run DSH CLI (${this.cliPath}): ${error.message}`;
      this._stderrRaw = appendCapped(this._stderrRaw, `\n${message}\n`);
      if (this._urlDeferred) {
        const deferred = this._urlDeferred;
        this._urlDeferred = null;
        deferred.reject(new Error(message));
      }
      this._settleExited({ code: null, signal: null, error: error.message });
    });
    child.on('exit', (code, signal) => {
      this._hostExit = { code, signal };
      this._writeHostLogs();
      this._settleExited({ code, signal });
      if (this._state === 'running') {
        this._state = 'exited';
        this._writeDescriptor();
        // The host is already gone; do not leave the proxy running behind it.
        this._terminateProxyInBackground();
      } else {
        this._writeDescriptor();
      }
    });
    child.stdout.on('data', (chunk) => this._onHostOutput('stdout', chunk));
    child.stderr.on('data', (chunk) => this._onHostOutput('stderr', chunk));

    await new Promise((resolve, reject) => {
      let done = false;
      let timer;
      let deferred;
      const finish = (fn, value) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        child.off('exit', onExit);
        child.off('error', onError);
        if (this._urlDeferred === deferred) this._urlDeferred = null;
        fn(value);
      };
      const onError = (error) => finish(reject, new Error(`Failed to spawn or run DSH CLI (${this.cliPath}): ${error.message}`));
      const onExit = (code, signal) => finish(reject, new Error(`DSH Web exited before announcing its URL (exit code ${code}, signal ${signal}). ${this._diagnosticTail()}`));
      deferred = { resolve: (value) => finish(resolve, value), reject: (error) => finish(reject, error) };
      this._urlDeferred = deferred;
      child.once('exit', onExit);
      child.once('error', onError);
      timer = setTimeout(() => {
        this._writeHostLogs();
        finish(reject, new Error(`DSH Web did not announce a startup URL within ${this._timeouts.startMs}ms. ${this._diagnosticTail()}`));
      }, this._timeouts.startMs);
      if (this._urlFound) {
        this._urlDeferred = null;
        finish(resolve, this.#liveUrl);
      }
    });
    if (typeof this.#liveUrl !== 'string' || this.#liveUrl === '') {
      throw new Error(`DSH Web startup finished without a usable URL. ${this._diagnosticTail()}`);
    }
  }

  _proxyDiagnostic(stdout, stderr) {
    const detail = this._sanitize(`${stdout}\n${stderr}`).trim();
    return detail ? `Output: ${truncate(detail, 1000)}` : 'No output was captured from the fault proxy.';
  }

  async _startFaultProxy() {
    if (typeof this.#liveUrl !== 'string' || this.#liveUrl === '') {
      throw new Error('Cannot start the fault proxy before the live DSH URL is known.');
    }
    const target = stripToken(this.#liveUrl);
    fs.writeFileSync(this.proxyModePath, 'pass\n', 'utf8');
    const invocation = {
      command: process.execPath,
      args: [
        PROXY_SCRIPT,
        '--target', target,
        '--port', String(this._faultOption.port),
        '--mode-file', this.proxyModePath,
        '--log', this.proxyLogPath,
      ],
      options: { shell: false, windowsHide: true },
    };
    let child;
    try {
      child = this._spawn(invocation, { cwd: this.runDir, env: this._childEnv() });
    } catch (error) {
      throw new Error(`Could not spawn fault proxy: ${error.message}`);
    }
    this._proxyChild = child;
    this.proxyPid = child.pid ?? null;
    this._proxyExited = false;
    this.fault.proxyPid = this.proxyPid;
    let stdout = '';
    let stderr = '';
    let resolveProxyExit;
    this._proxyExitPromise = new Promise((resolve) => { resolveProxyExit = resolve; });

    child.on('error', (error) => {
      stderr = appendCapped(stderr, `\n${error.message}\n`);
      this._proxyExited = true;
      this.fault.running = false;
      resolveProxyExit({ code: null, signal: null, error: error.message });
    });
    child.on('exit', (code, signal) => {
      this._proxyExited = true;
      this.fault.running = false;
      resolveProxyExit({ code, signal });
      if (this._state === 'running') this._writeDescriptor();
    });
    child.stderr.on('data', (chunk) => { stderr = appendCapped(stderr, chunk); });

    const announced = await new Promise((resolve, reject) => {
      let done = false;
      let timer;
      const finish = (fn, value) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        child.stdout.off('data', onData);
        child.off('exit', onExit);
        child.off('error', onError);
        fn(value);
      };
      const onData = (chunk) => {
        stdout = appendCapped(stdout, chunk);
        const match = /fault proxy listening on (http:\/\/127\.0\.0\.1:(\d+))/.exec(stdout);
        if (!match) return;
        try {
          const parsed = new URL(match[1]);
          if (parsed.protocol !== 'http:' || !isLoopbackHostname(parsed.hostname)) throw new Error('announced a non-loopback URL');
          finish(resolve, parsed.href);
        } catch (error) {
          finish(reject, new Error(`Fault proxy announced an invalid URL: ${error.message}`));
        }
      };
      const onError = (error) => finish(reject, new Error(`Fault proxy failed to spawn: ${error.message}`));
      const onExit = (code, signal) => finish(reject, new Error(`Fault proxy exited before announcing its port (exit code ${code}, signal ${signal}). ${this._proxyDiagnostic(stdout, stderr)}`));
      child.once('error', onError);
      child.once('exit', onExit);
      child.stdout.on('data', onData);
      timer = setTimeout(() => finish(reject, new Error(`Fault proxy did not announce its port within ${this._timeouts.proxyMs}ms. ${this._proxyDiagnostic(stdout, stderr)}`)), this._timeouts.proxyMs);
    });
    if (/[?&][^=\s]*token=/i.test(announced)) {
      throw new Error('Fault proxy URL must not include the DSH token.');
    }
    this.proxyUrl = announced;
    this.fault = {
      enabled: true,
      running: true,
      proxyUrl: announced,
      modePath: this.proxyModePath,
      logPath: this.proxyLogPath,
      mode: 'pass',
      modes: [...FAULT_MODES],
      proxyPid: this.proxyPid,
    };
    this._writeDescriptor();
  }

  _applyStartOptions(options) {
    if (options === undefined || options === null) return;
    if (typeof options !== 'object' || Array.isArray(options)) throw new TypeError('start(options) must be an object when provided.');
    for (const key of Object.keys(options)) {
      if (!['extraPatches', 'hostArgs', 'env'].includes(key)) {
        throw new Error(`Unsupported start option: ${key}. Pass extraPatches, hostArgs, or env.`);
      }
    }
    if (options.extraPatches !== undefined) this._patches.push(...normalizePatches(options.extraPatches, process.cwd()));
    if (options.hostArgs !== undefined) this._hostArgs.push(...normalizeHostArgs(options.hostArgs));
    if (options.env !== undefined) {
      const extra = normalizeExtraEnv(options.env);
      Object.assign(this._env, extra);
      for (const value of Object.values(extra)) if (value.length >= 3) this._secrets.push(value);
    }
  }

  async start(options) {
    if (options !== undefined) {
      if (this._startPromise || this._state !== 'created') throw new Error('start(options) overrides can only be applied before the first start.');
      this._applyStartOptions(options);
    }
    if (this._state === 'running') return this;
    if (this._startPromise) {
      if (this._state === 'failed' || this._state === 'stopped' || this._state === 'exited') {
        throw new Error(`Sandbox cannot be started again from state "${this._state}". Create a new sandbox instead.`);
      }
      return this._startPromise;
    }
    if (this._state !== 'created') throw new Error(`Sandbox cannot be started from state "${this._state}".`);
    this._startPromise = this._startInternal();
    return this._startPromise;
  }

  async _startInternal() {
    try {
      this._assertTarball();
      const baseEnv = this._childEnv();
      if (this.profile !== 'web') {
        this._state = 'installing';
        this._writeDescriptor();
        const init = await this._runCli(['--profile', this.profile, '--from-default-profile', 'web', '--dump-config'], { timeoutMs: this._timeouts.installMs });
        if (init.timedOut || init.code !== 0) {
          throw new Error(this._stepError(`DSH profile initialization for "${this.profile}"`, init, this._timeouts.installMs));
        }
      }
      this._state = 'installing';
      this._writeDescriptor();
      const install = await this._runCli(['plugin', '--profile', this.profile, 'add', this.tarball], { timeoutMs: this._timeouts.installMs });
      this._writeInstallLog(install);
      if (install.timedOut || install.code !== 0) {
        throw new Error(this._stepError(`DSH plugin install (dsh plugin --profile ${this.profile} add <tarball>)`, install, this._timeouts.installMs));
      }
      this._checkInstalledProfile();

      if (this._seed) {
        this._state = 'seeding';
        this._writeDescriptor();
        const seedInvocation = {
          command: process.execPath,
          args: [SEED_SCRIPT, '--home', this.home, '--session', this._seed.sessionId, '--kind', this._seed.kind],
          options: { shell: false, windowsHide: true },
        };
        const seeded = await this._runInvocation(seedInvocation, { cwd: repoRoot, env: baseEnv, timeoutMs: this._timeouts.seedMs });
        fs.writeFileSync(this.seedLogPath, `${this._sanitize(seeded.stdout)}${this._sanitize(seeded.stderr)}`, 'utf8');
        if (seeded.timedOut || seeded.code !== 0) {
          throw new Error(this._stepError(`seed-run.mjs (--session ${this._seed.sessionId} --kind ${this._seed.kind})`, seeded, this._timeouts.seedMs));
        }
      }

      await this._startHost();
      if (this._faultOption) await this._startFaultProxy();
      this._state = 'running';
      this._writeDescriptor();
      return this;
    } catch (error) {
      const message = this._sanitize(error && error.message ? error.message : String(error));
      this._error = truncate(message, 2000);
      this._state = 'failed';
      try {
        await this._terminateOwnedChildren();
      } catch { /* keep the original failure */ }
      try {
        this._writeHostLogs();
      } catch { /* keep the original failure */ }
      try {
        this._writeDescriptor();
      } catch { /* keep the original failure */ }
      throw new Error(`${message}\nRun directory: ${this.runDir}\nDiagnostic log: ${this.logPath}`);
    }
  }

  async _terminateProxyOnly() {
    const proxy = this._proxyChild;
    if (proxy) {
      this._proxyChild = null;
      await terminateOwnedTree(proxy, { graceMs: 3000, forceMs: 2000 });
    }
    this.fault.running = false;
    this._proxyExited = true;
  }

  _terminateProxyInBackground() {
    this._terminateProxyOnly().catch(() => { /* best effort on unexpected host exit */ });
  }

  async _terminateOwnedChildren() {
    // Close the proxy first, then the host.
    await this._terminateProxyOnly();
    const host = this._hostChild;
    if (host) {
      this._hostChild = null;
      await terminateOwnedTree(host, { graceMs: 4000, forceMs: 3000 });
    }
  }

  /** Switch the fault proxy mode. Only valid while the proxy is running. */
  async setFaultMode(mode) {
    if (typeof mode !== 'string' || !FAULT_MODES.includes(mode)) {
      throw new Error(`Unsupported fault mode: ${JSON.stringify(mode)}. Valid modes: ${FAULT_MODES.join(', ')}.`);
    }
    if (!this._faultOption) {
      throw new Error('Fault proxy is not enabled for this sandbox. Pass faultProxy: true (or --fault-proxy) when creating it.');
    }
    if (!this._proxyChild || this._proxyExited) {
      throw new Error(`Fault proxy is not running (sandbox state: "${this._state}"). Start the sandbox with faultProxy enabled first.`);
    }
    fs.writeFileSync(this.proxyModePath, `${mode}\n`, 'utf8');
    this.fault.mode = mode;
    if (this._state === 'running') this._writeDescriptor();
    return mode;
  }

  async stop() {
    if (this._stopPromise) return this._stopPromise;
    this._stopPromise = this._stopInternal();
    return this._stopPromise;
  }

  async _stopInternal() {
    this._stopping = true;
    if (this._state !== 'failed' && this._state !== 'stopped') this._state = 'stopping';
    await this._terminateOwnedChildren();
    try {
      this._writeHostLogs();
    } catch { /* logs are diagnostic only */ }
    if (this._state !== 'failed') this._state = 'stopped';
    this._writeDescriptor();
    return this;
  }
}

/**
 * Create an isolated DSH Web sandbox.
 * @param {object} options
 * @param {string} options.tarball packed plugin tarball (required)
 * @param {string} [options.profile='verify'] profile under the isolated DSH_HOME
 * @param {string} [options.root] explicit root strictly under <repo>/.tmp
 * @param {string} [options.cli] DSH CLI path (otherwise DSH_CLI or PATH)
 * @param {string} [options.homeDir] override the primary home used by the isolation guard (tests)
 * @param {{ sessionId: string, kind?: string }} [options.seed] preseed before host start
 * @param {true | false | { port?: number }} [options.faultProxy] start fault-proxy.mjs after host start
 * @param {string[]} [options.extraPatches] extra --patch files for the host launcher
 * @param {string[]} [options.hostArgs] extra host args appended after --no-open
 * @param {Record<string, string>} [options.env] extra host-only env (memory only; never logged)
 */
export function createSandbox(options) {
  return new DshSandbox(options);
}

function collectRepeated(argv, name) {
  const flag = `--${name}`;
  const prefix = `${flag}=`;
  const values = [];
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === flag) {
      const next = argv[index + 1];
      if (next === undefined) throw new Error(`Missing value for ${flag}.`);
      values.push(next);
      index += 1;
    } else if (token.startsWith(prefix)) {
      values.push(token.slice(prefix.length));
    }
  }
  return values;
}

function parseTimeout(value) {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) throw new Error('--timeout must be a positive integer in milliseconds.');
  return parsed;
}

function usage() {
  return [
    'Usage: node tools/verify/sandbox.mjs --tarball <plugin.tgz> [options]',
    '',
    'Creates an isolated DSH_HOME under .tmp/verify-sandbox/, installs the tarball into a profile',
    'through the public DSH CLI, starts DSH Web on 127.0.0.1 with port 0 and --no-open, prints a',
    'redacted summary, and waits for "stop" on stdin or SIGINT/SIGTERM before cleaning up.',
    '',
    'Options:',
    '  --tarball <file>        Packed plugin tarball (required; existing file)',
    '  --profile <name>        Profile name under the isolated home (default: verify)',
    '  --root <dir>            Explicit root strictly under <repo>/.tmp',
    '  --cli <path>            DSH CLI path (default: DSH_CLI env or PATH discovery)',
    '  --patch <file>          Extra launcher --patch file (repeatable)',
    '  --host-arg <value>      Extra host argument appended after --no-open (repeatable)',
    '  --session <id>          Seed a run before host start (requires --session)',
    '  --seed-kind <kind>      Seed kind (valid: boost-human-gate)',
    '  --fault-proxy           Start fault-proxy.mjs on an ephemeral loopback port',
    '  --fault-port <port>     Fault proxy port (default: 0 = ephemeral)',
    '  --timeout <ms>          Startup URL timeout (default: 60000)',
    '  --help                  Show this help',
    '',
    'The live token URL is never printed; use the sandbox API for the authenticated URL.',
  ].join('\n');
}

async function cliMain() {
  const argv = process.argv.slice(2);
  let args;
  try {
    args = parseArgs(argv);
  } catch (error) {
    process.stderr.write(`sandbox: ${error.message}\n`);
    return 2;
  }
  if (args.help) {
    process.stdout.write(`${usage()}\n`);
    return 0;
  }
  const tarball = stringArg(args, 'tarball');
  if (!tarball) {
    process.stderr.write(`sandbox: --tarball is required.\n\n${usage()}\n`);
    return 2;
  }
  let patches;
  let hostArgs;
  let timeout;
  try {
    patches = collectRepeated(argv, 'patch');
    hostArgs = collectRepeated(argv, 'host-arg');
    timeout = parseTimeout(stringArg(args, 'timeout'));
  } catch (error) {
    process.stderr.write(`sandbox: ${error.message}\n`);
    return 2;
  }
  const session = stringArg(args, 'session');
  const seedKind = stringArg(args, 'seed-kind');
  const seed = session !== undefined || seedKind !== undefined
    ? { sessionId: session ?? '', ...(seedKind !== undefined ? { kind: seedKind } : {}) }
    : undefined;
  let faultProxy = false;
  if (args['fault-proxy'] !== undefined) {
    const requestedPort = stringArg(args, 'fault-port');
    faultProxy = requestedPort !== undefined ? { port: Number(requestedPort) } : true;
  }
  let sandbox;
  try {
    sandbox = createSandbox({
      tarball,
      profile: stringArg(args, 'profile'),
      root: stringArg(args, 'root'),
      cli: stringArg(args, 'cli'),
      seed,
      faultProxy,
      startTimeoutMs: timeout,
      extraPatches: patches,
      hostArgs,
    });
  } catch (error) {
    process.stderr.write(`sandbox: ${error.message}\n`);
    return 2;
  }

  try {
    await sandbox.start();
  } catch (error) {
    process.stderr.write(`sandbox: ${error.message}\n`);
    try { await sandbox.stop(); } catch { /* best effort */ }
    return 1;
  }

  const summary = {
    event: 'started',
    pid: sandbox.pid,
    url: sandbox.safeUrl,
    safeUrl: sandbox.safeUrl,
    home: sandbox.home,
    profile: sandbox.profile,
    profilePath: sandbox.profilePath,
    workspace: sandbox.workspace,
    log: sandbox.logPath,
    descriptor: sandbox.descriptorPath,
    proxyUrl: sandbox.proxyUrl,
    fault: sandbox.fault,
  };
  process.stdout.write(`${JSON.stringify(summary)}\n`);

  let stopReason = null;
  let requestStop;
  const stopRequested = new Promise((resolve) => { requestStop = (reason) => { if (stopReason !== null) return; stopReason = reason; resolve(reason); }; });
  const onSignal = (signal) => requestStop(signal);
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  process.on('SIGHUP', onSignal);
  if (process.platform === 'win32') process.on('SIGBREAK', onSignal);
  const onStdin = (chunk) => {
    let text = String(chunk);
    let newline;
    while ((newline = text.indexOf('\n')) !== -1) {
      const line = text.slice(0, newline).trim().toLowerCase();
      text = text.slice(newline + 1);
      if (line === 'stop' || line === 'q' || line === 'quit' || line === 'exit') requestStop('stdin');
    }
  };
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', onStdin);
  process.stdin.resume();

  const outcome = await Promise.race([
    sandbox.exited.then((exit) => ({ type: 'exit', exit })),
    stopRequested.then((reason) => ({ type: 'stop', reason })),
  ]);
  await sandbox.stop();
  process.stdin.off('data', onStdin);
  process.stdin.pause();
  process.off('SIGINT', onSignal);
  process.off('SIGTERM', onSignal);
  process.off('SIGHUP', onSignal);
  if (process.platform === 'win32') process.off('SIGBREAK', onSignal);

  let exitCode = 0;
  let reason = 'stop';
  if (outcome.type === 'exit' && stopReason === null) {
    reason = 'host-exit';
    const exit = outcome.exit;
    exitCode = exit && exit.code === 0 ? 0 : 1;
  } else if (outcome.type === 'stop') {
    reason = outcome.reason;
  } else if (stopReason !== null) {
    reason = stopReason;
  }
  process.stdout.write(`${JSON.stringify({
    event: 'stopped',
    reason,
    exit: sandbox._hostExit,
    pid: sandbox.pid,
    url: sandbox.safeUrl,
    log: sandbox.logPath,
    descriptor: sandbox.descriptorPath,
  })}\n`);
  return exitCode;
}

if (isMain(import.meta.url)) {
  cliMain().then((code) => {
    process.exitCode = code;
    // The host and proxy are already stopped; release stdin so the process can exit after stdout flushes.
    if (typeof process.stdin.unref === 'function') process.stdin.unref();
  }, (error) => {
    const message = sanitizeText(error && error.message ? error.message : String(error), []);
    process.stderr.write(`sandbox: ${message}\n`);
    process.exit(1);
  });
}
