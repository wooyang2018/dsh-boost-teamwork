import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { createSandbox, parseStartupUrl, sanitizeText, stripToken } from '../tools/verify/sandbox.mjs';
import { buildDshInvocation, resolveDshCli } from '../tools/lib/dsh-resolve.mjs';
import {
  assertIsolatedHome,
  assertRootUnderTmp,
  canonicalPath,
  isSameOrInside,
  normalizeForCompare,
} from '../tools/lib/dsh-home-guard.mjs';
import { readManifest, repoRoot, tmpRoot } from '../tools/lib/paths.mjs';

const SANDBOX_SCRIPT = path.join(repoRoot, 'tools', 'verify', 'sandbox.mjs');
const FAKE_CLI_SOURCE = [
  "import fs from 'node:fs';",
  "import path from 'node:path';",
  "import http from 'node:http';",
  "import { randomInt } from 'node:crypto';",
  "import { spawn } from 'node:child_process';",
  '',
  'const argv = process.argv.slice(2);',
  'const valueAfter = (name, fallback) => {',
  '  const index = argv.indexOf(name);',
  '  return index >= 0 && argv[index + 1] !== undefined ? argv[index + 1] : fallback;',
  '};',
  "if (argv.includes('--dump-config')) {",
  "  process.stdout.write('# fake dump config\\n[]\\n');",
  '  process.exit(0);',
  '}',
  "if (argv[0] === 'plugin') {",
  '  if (!process.env.DSH_HOME) {',
  "    process.stderr.write('fake dsh: DSH_HOME is required\\n');",
  '    process.exit(4);',
  '  }',
  "  const profileIndex = argv.indexOf('--profile');",
  "  const profile = profileIndex >= 0 ? argv[profileIndex + 1] : 'web';",
  "  const addIndex = argv.indexOf('add');",
  "  const tarball = addIndex >= 0 ? argv[addIndex + 1] : '';",
  '  if (!tarball || !fs.existsSync(tarball)) {',
  "    process.stderr.write('fake dsh: tarball missing: ' + tarball + '\\n');",
  '    process.exit(5);',
  '  }',
  "  const profileDir = path.join(process.env.DSH_HOME, 'profiles', profile);",
  '  fs.mkdirSync(profileDir, { recursive: true });',
  "  fs.writeFileSync(path.join(profileDir, 'package.json'), JSON.stringify({",
  '    name: `dsh-profile-${profile}`,',
  '    private: true,',
  "    dependencies: { 'fake-plugin': `file:${tarball}` },",
  "    dsh: { profile: { bundles: ['@deepseek-ai/dsh-web-app', 'fake-plugin'] } },",
  '  }, null, 2));',
  "  process.stdout.write('fake dsh plugin add ok: ' + profile + '\\n');",
  '  process.exit(0);',
  '}',
  "const mode = valueAfter('--fake-mode', 'ok');",
  "const pidFile = valueAfter('--pid-file', '');",
  "if (process.env.SANDBOX_TEST_API_KEY) process.stderr.write('env echo: ' + process.env.SANDBOX_TEST_API_KEY + '\\n');",
  "if (process.env.NODE_OPTIONS) process.stderr.write('node options echo: ' + process.env.NODE_OPTIONS + '\\n');",
  "if (mode === 'exit-early') {",
  "  process.stderr.write('fake dsh web: simulated startup failure marker\\n');",
  '  process.exit(3);',
  '}',
  "const worker = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], { stdio: 'ignore', windowsHide: true });",
  'if (pidFile) {',
  "  fs.writeFileSync(pidFile, JSON.stringify({ cli: process.pid, worker: worker.pid, args: argv, dshHome: process.env.DSH_HOME || null }), 'utf8');",
  '}',
  "if (mode === 'timeout') {",
  '  setInterval(() => {}, 1000);',
  '} else {',
  "  process.stderr.write('fake stderr note: ?token=OTHER_FAKE_TOKEN_456 end\\n');",
  '  const server = http.createServer((req, res) => {',
  "    const pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;",
  "    if (pathname === '/') {",
  "      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });",
  "      res.end('<!doctype html><title>fake dsh</title><h1>fake dsh web</h1>');",
  '      return;',
  '    }',
  "    if (pathname === '/api/boost-teamwork/state') {",
  "      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });",
  "      res.end(JSON.stringify({ version: 'fake', generatedAt: Date.now(), runs: [] }));",
  '      return;',
  '    }',
  "    if (pathname === '/api/boost-teamwork/events') {",
  "      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', connection: 'keep-alive' });",
  "      res.write('event: snapshot\\ndata: {\"runs\":[]}\\n\\n');",
  '      const timer = setInterval(() => { try { res.write(\': ping\\n\\n\'); } catch { /* ignore */ } }, 200);',
  '      timer.unref();',
  "      res.on('close', () => clearInterval(timer));",
  '      return;',
  '    }',
  "    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });",
  "    res.end('not found');",
  '  });',
  '  const listen = (attempt) => {',
  "    const port = 30000 + randomInt(0, 15000);",
  '    const onError = (error) => {',
  "      if (error?.code === 'EADDRINUSE' && attempt < 20) {",
  "        server.off('listening', onListening);",
  '        listen(attempt + 1);',
  '        return;',
  '      }',
  '      throw error;',
  '    };',
  '    const onListening = () => {',
  "      server.off('error', onError);",
  '      process.stdout.write(`dsh web: http://127.0.0.1:${port}/?token=FAKE_SANDBOX_TOKEN_${process.pid}\\n`);',
  '    };',
  "    server.once('error', onError);",
  "    server.once('listening', onListening);",
  "    server.listen(port, '127.0.0.1');",
  '  };',
  '  listen(0);',
  '}',
  '',
].join('\n');

function mkTemp(prefix, base = os.tmpdir()) {
  fs.mkdirSync(base, { recursive: true });
  return fs.mkdtempSync(path.join(base, `${prefix}-`));
}

function removeDir(dir) {
  if (!dir) return;
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
}

function removeRunDir(sandbox) {
  if (!sandbox || typeof sandbox.runDir !== 'string') return;
  try {
    const runDir = canonicalPath(sandbox.runDir);
    if (isSameOrInside(runDir, canonicalPath(tmpRoot))) fs.rmSync(runDir, { recursive: true, force: true });
  } catch { /* best effort */ }
}

function createFakeCli(baseDir) {
  const dir = path.join(baseDir, 'fake-dsh-bin');
  fs.mkdirSync(dir, { recursive: true });
  const js = path.join(dir, 'fake-cli.mjs');
  fs.writeFileSync(js, FAKE_CLI_SOURCE, 'utf8');
  if (process.platform === 'win32') {
    const cmd = path.join(dir, 'dsh.cmd');
    fs.writeFileSync(cmd, `@echo off\r\nsetlocal DisableDelayedExpansion\r\n"${process.execPath}" "${js}" %*\r\nexit /b %errorlevel%\r\n`, 'utf8');
    return cmd;
  }
  const sh = path.join(dir, 'dsh');
  fs.writeFileSync(sh, `#!/bin/sh\nexec "${process.execPath}" "${js}" "$@"\n`, 'utf8');
  fs.chmodSync(sh, 0o755);
  return sh;
}

function setupFakeEnvironment() {
  const base = mkTemp('dsh-sandbox-test');
  const fakeCli = createFakeCli(base);
  const tarball = path.join(base, 'fake-plugin.tgz');
  fs.writeFileSync(tarball, 'fake tarball bytes\n', 'utf8');
  const fakeHome = path.join(base, 'primary-home');
  const primary = path.join(fakeHome, '.dsh');
  fs.mkdirSync(primary, { recursive: true });
  fs.writeFileSync(path.join(primary, 'sentinel.txt'), 'primary-home-sentinel\n', 'utf8');
  return { base, fakeCli, tarball, fakeHome, primary };
}

function readTree(dir) {
  const files = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...readTree(full));
    else if (entry.isFile()) files.push({ file: full, text: fs.readFileSync(full, 'utf8') });
  }
  return files;
}

function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

async function waitDead(pid, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return !isAlive(pid);
}

async function waitForFile(filePath, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return fs.existsSync(filePath);
}

function killTreeForCleanup(pid) {
  if (!Number.isInteger(pid)) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    return;
  }
  try { process.kill(-pid, 'SIGKILL'); } catch {
    try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ }
  }
}

function processTreePids(rootPid) {
  if (!Number.isInteger(rootPid) || rootPid <= 0) return [];
  let rows = [];
  if (process.platform === 'win32') {
    const result = spawnSync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-Command',
      'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId | ConvertTo-Json -Compress',
    ], { encoding: 'utf8', timeout: 15000, windowsHide: true });
    if (result.status !== 0) return [];
    const parsed = JSON.parse(result.stdout || '[]');
    rows = (Array.isArray(parsed) ? parsed : [parsed])
      .map((row) => ({ pid: Number(row.ProcessId), ppid: Number(row.ParentProcessId) }))
      .filter((row) => Number.isInteger(row.pid) && Number.isInteger(row.ppid));
  } else {
    const result = spawnSync('ps', ['-eo', 'pid=,ppid='], { encoding: 'utf8', timeout: 10000 });
    if (result.status !== 0) return [];
    rows = result.stdout.trim().split('\n')
      .map((line) => line.trim().split(/\s+/).map(Number))
      .filter(([pid, ppid]) => Number.isInteger(pid) && Number.isInteger(ppid))
      .map(([pid, ppid]) => ({ pid, ppid }));
  }
  const children = new Map();
  for (const row of rows) {
    if (!children.has(row.ppid)) children.set(row.ppid, []);
    children.get(row.ppid).push(row.pid);
  }
  const found = [];
  const seen = new Set();
  const queue = [...(children.get(rootPid) || [])];
  while (queue.length > 0) {
    const pid = queue.shift();
    if (seen.has(pid)) continue;
    seen.add(pid);
    found.push(pid);
    queue.push(...(children.get(pid) || []));
  }
  return found;
}

function lineReader(stream) {
  const lines = [];
  const waiters = [];
  let buffer = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, index).replace(/\r$/, '');
      buffer = buffer.slice(index + 1);
      lines.push(line);
      for (const waiter of [...waiters]) {
        if (waiter.predicate(line)) {
          waiters.splice(waiters.indexOf(waiter), 1);
          waiter.resolve(line);
        }
      }
    }
  });
  return {
    lines,
    waitFor(predicate, timeoutMs, label) {
      const existing = lines.find(predicate);
      if (existing !== undefined) return Promise.resolve(existing);
      return new Promise((resolve, reject) => {
        let timer;
        const waiter = {
          predicate,
          resolve: (line) => { clearTimeout(timer); resolve(line); },
        };
        timer = setTimeout(() => {
          const index = waiters.indexOf(waiter);
          if (index >= 0) waiters.splice(index, 1);
          reject(new Error(`timed out waiting for ${label}`));
        }, timeoutMs);
        waiters.push(waiter);
      });
    },
  };
}

function withTimeout(promise, timeoutMs, label) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out waiting for ${label}`)), timeoutMs);
    promise.then((value) => { clearTimeout(timer); resolve(value); }, (error) => { clearTimeout(timer); reject(error); });
  });
}

function parseJsonLine(line) {
  try { return JSON.parse(line); } catch { return null; }
}

test('sandbox: canonical home guard refuses primary, ancestors, links, and case variants', (t) => {
  const base = mkTemp('dsh-guard');
  t.after(() => removeDir(base));
  const fakeHome = path.join(base, 'FakeHome');
  const primary = path.join(fakeHome, '.dsh');
  fs.mkdirSync(primary, { recursive: true });
  fs.writeFileSync(path.join(primary, 'sentinel.txt'), 'sentinel', 'utf8');

  assert.throws(() => assertIsolatedHome(primary, { homeDir: fakeHome }), /primary DSH home/i);
  assert.throws(() => assertIsolatedHome(path.join(primary, 'nested', 'deeper'), { homeDir: fakeHome }), /primary DSH home/i);
  assert.throws(() => assertIsolatedHome(fakeHome, { homeDir: fakeHome }), /contains the primary DSH home/i);
  assert.throws(() => assertIsolatedHome(path.dirname(fakeHome), { homeDir: fakeHome }), /contains the primary DSH home/i);
  assert.equal(assertIsolatedHome(path.join(fakeHome, 'work', 'home'), { homeDir: fakeHome }), canonicalPath(path.join(fakeHome, 'work', 'home')));

  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  const linkToPrimary = path.join(base, 'link-primary');
  const linkToHome = path.join(base, 'link-home');
  fs.symlinkSync(primary, linkToPrimary, linkType);
  fs.symlinkSync(fakeHome, linkToHome, linkType);

  assert.throws(() => assertIsolatedHome(linkToPrimary, { homeDir: fakeHome }), /primary DSH home/i);
  assert.throws(() => assertIsolatedHome(path.join(linkToPrimary, 'nested'), { homeDir: fakeHome }), /primary DSH home/i);
  assert.throws(() => assertIsolatedHome(linkToHome, { homeDir: fakeHome }), /contains the primary DSH home/i);
  assert.throws(() => assertIsolatedHome(path.join(linkToHome, '.dsh', 'child'), { homeDir: fakeHome }), /primary DSH home/i);
  // Traversal that lands back in the primary home through a linked ancestor is refused too.
  assert.throws(() => assertIsolatedHome(path.join(linkToHome, '.dsh', '..', '.dsh'), { homeDir: fakeHome }), /primary DSH home/i);
  assert.equal(assertIsolatedHome(path.join(linkToHome, 'work'), { homeDir: fakeHome }), canonicalPath(path.join(fakeHome, 'work')));

  if (process.platform === 'win32') {
    assert.throws(() => assertIsolatedHome(path.join(fakeHome, '.DSH', 'Nested'), { homeDir: fakeHome }), /primary DSH home/i);
    assert.throws(() => assertIsolatedHome(path.join(fakeHome.toUpperCase(), '.dsh'), { homeDir: fakeHome }), /primary DSH home/i);
    assert.throws(() => assertIsolatedHome(primary, { homeDir: fakeHome.toUpperCase() }), /primary DSH home/i);
    assert.equal(normalizeForCompare('C:\\Users\\Name\\.DSH', 'win32'), normalizeForCompare('c:\\users\\name\\.dsh', 'win32'));
  }
});

test('sandbox: run root must stay strictly inside canonical .tmp', (t) => {
  const base = mkTemp('dsh-root-guard');
  t.after(() => removeDir(base));
  const fakeRepo = path.join(base, 'repo');
  const fakeTmp = path.join(fakeRepo, '.tmp');
  fs.mkdirSync(fakeTmp, { recursive: true });
  const outside = path.join(base, 'outside');
  fs.mkdirSync(outside, { recursive: true });

  assert.equal(assertRootUnderTmp(path.join(fakeTmp, 'verify-sandbox'), { repoRoot: fakeRepo }), canonicalPath(path.join(fakeTmp, 'verify-sandbox')));
  assert.throws(() => assertRootUnderTmp(fakeTmp, { repoRoot: fakeRepo }), /strictly under/);
  assert.throws(() => assertRootUnderTmp(path.join(fakeRepo, 'src'), { repoRoot: fakeRepo }), /strictly under/);
  assert.throws(() => assertRootUnderTmp(path.join(fakeRepo, '.tmp2', 'run'), { repoRoot: fakeRepo }), /strictly under/);
  assert.throws(() => assertRootUnderTmp(path.join(fakeTmp, '..', '..', 'escape'), { repoRoot: fakeRepo }), /strictly under/);

  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  const escape = path.join(fakeTmp, 'escape');
  fs.symlinkSync(outside, escape, linkType);
  assert.throws(() => assertRootUnderTmp(path.join(escape, 'run'), { repoRoot: fakeRepo }), /strictly under/);

  // A run root reached through a link into a fake primary home is refused by the home guard too.
  const fakeHome = path.join(base, 'home');
  const primary = path.join(fakeHome, '.dsh');
  fs.mkdirSync(primary, { recursive: true });
  const intoPrimary = path.join(fakeTmp, 'into-primary');
  fs.symlinkSync(primary, intoPrimary, linkType);
  assert.throws(() => assertIsolatedHome(path.join(intoPrimary, 'run'), { homeDir: fakeHome }), /primary DSH home/i);

  if (process.platform === 'win32') {
    assert.equal(assertRootUnderTmp(path.join(fakeRepo, '.TMP', 'Run'), { repoRoot: fakeRepo.toUpperCase() }), canonicalPath(path.join(fakeTmp, 'Run')));
  }
});

test('sandbox: URL parsing, token stripping, and log sanitization are pure and fail closed', () => {
  const live = 'http://127.0.0.1:52500/?token=abc_DEF-123&view=1';
  const parsed = parseStartupUrl(`\u001b[32mdsh web:\u001b[0m ${live}\n`);
  assert.ok(parsed);
  assert.equal(parsed.token, 'abc_DEF-123');
  assert.equal(parsed.safeUrl, 'http://127.0.0.1:52500/?view=1');
  assert.equal(parsed.safeUrl.includes('abc_DEF-123'), false);
  assert.equal(parseStartupUrl('listening on http://192.168.1.5:1234/?token=secret\n'), null);
  assert.equal(parseStartupUrl('http://127.0.0.1:1234/ no token here\n'), null);
  assert.equal(parseStartupUrl('http://localhost:4321/?token=local\n').token, 'local');
  assert.equal(stripToken('http://user:pass@127.0.0.1:1/?x=1&token=abc&access_token=def#frag'), 'http://127.0.0.1:1/?x=1');

  const sanitized = sanitizeText(
    'url=http://127.0.0.1:1/?token=URLSECRET&x=1\nknown=KNOWN_SECRET_999\nAuthorization: Bearer HEADERSECRET\nCookie: sid=COOKIESECRET\nplain text stays\n',
    ['KNOWN_SECRET_999'],
  );
  assert.equal(sanitized.includes('URLSECRET'), false);
  assert.equal(sanitized.includes('KNOWN_SECRET_999'), false);
  assert.equal(sanitized.includes('HEADERSECRET'), false);
  assert.equal(sanitized.includes('COOKIESECRET'), false);
  assert.match(sanitized, /token=REDACTED&x=1/);
  assert.match(sanitized, /known=REDACTED/);
  assert.match(sanitized, /plain text stays/);
});

test('sandbox: CLI resolution and Windows shim invocation are pure and safe', (t) => {
  const base = mkTemp('dsh-resolve');
  t.after(() => removeDir(base));
  const fakeExePath = path.join(base, 'bin', 'dsh');
  fs.mkdirSync(path.dirname(fakeExePath), { recursive: true });
  fs.writeFileSync(fakeExePath, '#!/bin/sh\nexit 0\n', 'utf8');
  fs.chmodSync(fakeExePath, 0o755);
  const cliFromExplicit = resolveDshCli({ cli: fakeExePath, env: { PATH: '' } });
  assert.equal(cliFromExplicit, fakeExePath);
  const cliFromEnv = resolveDshCli({ env: { DSH_CLI: fakeExePath, PATH: '' } });
  assert.equal(cliFromEnv, fakeExePath);
  assert.throws(() => resolveDshCli({ env: { PATH: '' } }), /DSH CLI not found/);
  assert.throws(() => resolveDshCli({ cli: path.join(base, 'missing'), env: { PATH: '' } }), /not found or not a file/);

  const pathDir = path.join(base, 'path-bin');
  fs.mkdirSync(pathDir, { recursive: true });
  const pathName = process.platform === 'win32' ? 'dsh.cmd' : 'dsh';
  const pathCli = path.join(pathDir, pathName);
  fs.writeFileSync(pathCli, '@echo off\r\n', 'utf8');
  fs.chmodSync(pathCli, 0o755);
  const discovered = resolveDshCli({
    env: { PATH: [path.dirname(base), pathDir].join(path.delimiter), PATHEXT: '.CMD;.EXE' },
    platform: process.platform,
  });
  assert.equal(normalizeForCompare(discovered), normalizeForCompare(pathCli));

  const winInvocation = buildDshInvocation(
    'C:\\Tools\\dsh\\dsh.cmd',
    ['plugin', '--profile', 'verify', 'add', 'C:\\Temp\\a & b.tgz'],
    { platform: 'win32', env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe' } },
  );
  assert.equal(winInvocation.command, 'C:\\Windows\\System32\\cmd.exe');
  assert.deepEqual(winInvocation.args, [
    '/d', '/s', '/c',
    '""C:\\Tools\\dsh\\dsh.cmd" "plugin" "--profile" "verify" "add" "C:\\Temp\\a & b.tgz""',
  ]);
  assert.deepEqual(winInvocation.options, { shell: false, windowsVerbatimArguments: true, windowsHide: true });

  const winExe = buildDshInvocation('C:\\Tools\\dsh\\dsh.exe', ['web', '--port', '0'], { platform: 'win32' });
  assert.equal(winExe.command, 'C:\\Tools\\dsh\\dsh.exe');
  assert.deepEqual(winExe.args, ['web', '--port', '0']);
  assert.equal(winExe.options.shell, false);
  assert.equal(winExe.options.windowsVerbatimArguments, undefined);

  const posix = buildDshInvocation('/opt/dsh/bin/dsh', ['web', '--host', '127.0.0.1'], { platform: 'linux' });
  assert.equal(posix.command, '/opt/dsh/bin/dsh');
  assert.deepEqual(posix.args, ['web', '--host', '127.0.0.1']);
  assert.equal(posix.options.shell, false);

  for (const unsafe of ['100%PATH%', 'a"b', 'line\nbreak', 'bang!', 'nul\0byte']) {
    assert.throws(
      () => buildDshInvocation('C:\\Tools\\dsh\\dsh.cmd', ['add', unsafe], { platform: 'win32' }),
      /Refusing DSH CLI argument/,
      `expected Windows cmd metacharacter to be rejected: ${JSON.stringify(unsafe)}`,
    );
  }
  assert.throws(() => buildDshInvocation('C:\\Tools\\dsh\\dsh.ps1', ['web'], { platform: 'win32' }), /Unsupported DSH CLI on Windows/);
  assert.throws(() => buildDshInvocation('C:\\Tools\\dsh\\dsh', ['web'], { platform: 'win32' }), /Unsupported DSH CLI on Windows/);
});

test('sandbox: invalid inputs fail before creating a run directory', (t) => {
  const env = setupFakeEnvironment();
  t.after(() => removeDir(env.base));
  const missingRoot = path.join(env.base, 'never-created');

  assert.throws(
    () => createSandbox({ tarball: path.join(env.base, 'missing.tgz'), cli: env.fakeCli, root: missingRoot, homeDir: env.fakeHome }),
    /tarball not found/i,
  );
  assert.equal(fs.existsSync(missingRoot), false);

  const cases = [
    [{ seed: { sessionId: 's1', kind: 'not-a-kind' } }, /Unsupported seed kind/],
    [{ seed: { sessionId: '' } }, /non-empty sessionId/],
    [{ profile: 'tui' }, /without the Web app/],
    [{ profile: '../escape' }, /Invalid profile name/],
    [{ env: { DSH_HOME: path.join(env.fakeHome, '.dsh') } }, /must not override DSH_HOME/],
    [{ env: { DSH_HOME_LOWER: 'x', dsh_home: 'y' } }, /must not override DSH_HOME/],
    [{ env: { SANDBOX_TEST_API_KEY: 123 } }, /must be a string/],
    [{ extraPatches: [path.join(env.base, 'missing.patch.yml')] }, /Extra patch file not found/],
    [{ faultProxy: { port: 70000 } }, /Invalid fault proxy port/],
    [{ root: tmpRoot }, /strictly under/],
    [{ root: repoRoot }, /strictly under/],
    [{ root: path.join(repoRoot, 'src') }, /strictly under/],
  ];
  for (const [overrides, pattern] of cases) {
    assert.throws(
      () => createSandbox({
        tarball: env.tarball,
        cli: env.fakeCli,
        root: path.join(env.base, 'unused-root'),
        homeDir: env.fakeHome,
        ...overrides,
      }),
      pattern,
    );
  }
  assert.equal(fs.existsSync(path.join(env.base, 'unused-root')), false);
});

test('sandbox: fake host lifecycle redacts secrets, composes proxy/seed, and cleans up owned processes', { timeout: 60000 }, async (t) => {
  const env = setupFakeEnvironment();
  const savedNodeOptions = process.env.NODE_OPTIONS;
  let sandbox;
  t.after(async () => {
    if (sandbox) {
      try { await sandbox.stop(); } catch { /* best effort */ }
      removeRunDir(sandbox);
    }
    if (savedNodeOptions === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = savedNodeOptions;
    removeDir(env.base);
  });

  process.env.NODE_OPTIONS = '--require=./sandbox-must-strip-node-options.cjs';
  const pidFile = path.join(env.base, 'fake-host-pids.json');
  const patchFile = path.join(env.base, 'noop.patch.yml');
  fs.writeFileSync(patchFile, '[]\n', 'utf8');
  const envSecret = 'sk-fake-secret-value-918273';
  const sessionId = 'fake-seed-session-1';
  sandbox = createSandbox({
    tarball: env.tarball,
    cli: env.fakeCli,
    profile: 'verify',
    homeDir: env.fakeHome,
    env: { SANDBOX_TEST_API_KEY: envSecret },
    seed: { sessionId, kind: 'boost-human-gate' },
    faultProxy: true,
    extraPatches: [patchFile],
    hostArgs: ['--fake-mode', 'ok', '--pid-file', pidFile],
    startTimeoutMs: 20000,
  });
  assert.equal(sandbox.root, canonicalPath(path.join(tmpRoot, 'verify-sandbox')));
  assert.ok(isSameOrInside(sandbox.runDir, sandbox.root));
  assert.ok(isSameOrInside(sandbox.home, sandbox.runDir));
  assert.equal(sandbox.profilePath, path.join(sandbox.home, 'profiles', 'verify'));

  await sandbox.start();
  try {
    assert.equal(sandbox.state, 'running');
    assert.ok(fs.existsSync(sandbox.descriptorPath));
    const live = new URL(sandbox.url);
    assert.equal(live.protocol, 'http:');
    assert.equal(live.hostname, '127.0.0.1');
    assert.ok(Number(live.port) > 0);
    const token = live.searchParams.get('token');
    assert.match(token, /^FAKE_SANDBOX_TOKEN_\d+$/);
    assert.equal(sandbox.safeUrl, stripToken(sandbox.url));
    assert.equal(sandbox.safeUrl.includes(token), false);
    assert.equal(sandbox.safeUrl.includes('token='), false);
    assert.equal(Object.keys(sandbox).includes('url'), false, 'live URL must stay behind a non-enumerable getter');
    assert.ok(sandbox.url.includes(token));

    const hostResponse = await fetch(sandbox.url, { signal: AbortSignal.timeout(5000) });
    assert.equal(hostResponse.status, 200);
    assert.match(await hostResponse.text(), /fake dsh web/);

    assert.ok(sandbox.proxyUrl);
    const proxy = new URL(sandbox.proxyUrl);
    assert.equal(proxy.protocol, 'http:');
    assert.equal(proxy.hostname, '127.0.0.1');
    assert.ok(Number(proxy.port) > 0);
    assert.equal(sandbox.proxyUrl.includes('token'), false);
    assert.equal(sandbox.fault.enabled, true);
    assert.equal(sandbox.fault.running, true);
    assert.equal(sandbox.fault.proxyUrl, sandbox.proxyUrl);
    assert.equal(sandbox.fault.logPath, sandbox.proxyLogPath);

    const throughProxy = await fetch(sandbox.proxyUrl, { signal: AbortSignal.timeout(5000) });
    assert.equal(throughProxy.status, 200);
    const proxyHeaders = {
      authorization: 'Bearer PROXY_HEADER_SECRET_123',
      cookie: 'session=PROXY_COOKIE_SECRET_456',
    };
    const pluginViaProxy = await fetch(`${sandbox.proxyUrl}api/boost-teamwork/state`, { headers: proxyHeaders, signal: AbortSignal.timeout(5000) });
    assert.equal(pluginViaProxy.status, 200);
    assert.equal((await pluginViaProxy.json()).version, 'fake');
    await sandbox.setFaultMode('down');
    assert.equal(fs.readFileSync(sandbox.proxyModePath, 'utf8').trim(), 'down');
    const downResponse = await fetch(`${sandbox.proxyUrl}api/boost-teamwork/state`, { headers: proxyHeaders, signal: AbortSignal.timeout(5000) });
    assert.equal(downResponse.status, 503);
    assert.equal((await downResponse.json()).code, 'verification-fault-injected');
    await sandbox.setFaultMode('cut-sse');
    assert.equal(fs.readFileSync(sandbox.proxyModePath, 'utf8').trim(), 'cut-sse');
    await sandbox.setFaultMode('pass');
    const passAgain = await fetch(`${sandbox.proxyUrl}api/boost-teamwork/state`, { headers: proxyHeaders, signal: AbortSignal.timeout(5000) });
    assert.equal(passAgain.status, 200);
    await assert.rejects(() => sandbox.setFaultMode('bogus'), /Unsupported fault mode/);

    // DSH public CLI install wrote the profile under the isolated DSH_HOME.
    const manifest = JSON.parse(fs.readFileSync(path.join(sandbox.profilePath, 'package.json'), 'utf8'));
    assert.deepEqual(Object.keys(manifest.dependencies), ['fake-plugin']);
    assert.ok(manifest.dsh.profile.bundles.includes('fake-plugin'));
    // Preseed composed seed-run.mjs against the isolated home.
    const seededRuns = path.join(sandbox.home, 'boost-teamwork', 'runs');
    assert.ok(fs.existsSync(seededRuns));
    assert.ok(fs.readdirSync(seededRuns).length >= 1);

    assert.ok(await waitForFile(pidFile));
    const pids = JSON.parse(fs.readFileSync(pidFile, 'utf8'));
    assert.equal(pids.dshHome, sandbox.home);
    for (const expected of ['--profile', 'verify', '--host', '127.0.0.1', '--no-open']) {
      assert.ok(pids.args.includes(expected), `fake host args should include ${expected}`);
    }
    const portIndex = pids.args.indexOf('--port');
    assert.ok(portIndex >= 0, 'fake host args should include a selected loopback port');
    const selectedPort = Number(pids.args[portIndex + 1]);
    assert.ok(selectedPort >= 30000 && selectedPort < 45000, 'fake host should receive a browser-safe port');
    const patchIndex = pids.args.indexOf('--patch');
    assert.ok(patchIndex >= 0 && pids.args[patchIndex + 1] === patchFile, 'extra --patch file should reach the host launcher');
    assert.ok(isAlive(pids.cli), 'fake host CLI process should be alive before stop');
    assert.ok(isAlive(pids.worker), 'fake host worker should be alive before stop');
    assert.ok(isAlive(sandbox.pid), 'spawned host process should be alive before stop');
    assert.ok(isAlive(sandbox.fault.proxyPid), 'fault proxy should be alive before stop');

    const descriptor = JSON.parse(fs.readFileSync(sandbox.descriptorPath, 'utf8'));
    assert.equal(descriptor.state, 'running');
    assert.equal(descriptor.running, true);
    assert.equal(descriptor.url, sandbox.safeUrl);
    assert.equal(descriptor.pid, sandbox.pid);
    assert.equal(descriptor.home, sandbox.home);
    assert.equal(descriptor.profile, 'verify');
    assert.equal(descriptor.seed.sessionId, sessionId);
    assert.equal(descriptor.fault.running, true);
    assert.equal(JSON.stringify(descriptor).includes(token), false);
    assert.equal(JSON.stringify(descriptor).includes(envSecret), false);
    for (const forbiddenKey of ['headers', 'cookies', 'prompt', 'prompts', 'env', 'DSH_HOME']) {
      assert.equal(JSON.stringify(descriptor).includes(`"${forbiddenKey}"`), false);
    }

    // Every persisted file, including logs and proxy logs, is credential-free.
    const files = readTree(sandbox.runDir);
    const allText = files.map((entry) => entry.text).join('\n');
    for (const secret of [token, 'OTHER_FAKE_TOKEN_456', envSecret, 'PROXY_HEADER_SECRET_123', 'PROXY_COOKIE_SECRET_456', 'sandbox-must-strip-node-options.cjs']) {
      assert.equal(allText.includes(secret), false, `run directory must not contain secret ${secret}`);
    }
    assert.equal(allText.includes('node options echo'), false, 'NODE_OPTIONS must not reach DSH children');
    assert.match(fs.readFileSync(sandbox.stdoutLogPath, 'utf8'), /token=REDACTED/);
    assert.match(fs.readFileSync(sandbox.stderrLogPath, 'utf8'), /env echo: REDACTED/);
    assert.match(fs.readFileSync(sandbox.stderrLogPath, 'utf8'), /token=REDACTED/);
    const proxyLog = fs.readFileSync(sandbox.proxyLogPath, 'utf8');
    assert.match(proxyLog, /"path":"\/api\/boost-teamwork\/state"/);
    assert.equal(proxyLog.includes('PROXY_HEADER_SECRET_123'), false);
    assert.equal(proxyLog.includes('PROXY_COOKIE_SECRET_456'), false);

    const proxyPid = sandbox.fault.proxyPid;
    await sandbox.stop();
    await sandbox.stop();
    assert.equal(sandbox.state, 'stopped');
    assert.ok(await waitDead(sandbox.pid), 'host process should be gone after stop');
    assert.ok(await waitDead(proxyPid), 'proxy process should be gone after stop');
    assert.ok(await waitDead(pids.cli), 'fake CLI process should be gone after stop');
    assert.ok(await waitDead(pids.worker), 'fake CLI worker should be gone after stop');
    assert.equal(sandbox.fault.running, false);
    const stoppedDescriptor = JSON.parse(fs.readFileSync(sandbox.descriptorPath, 'utf8'));
    assert.equal(stoppedDescriptor.state, 'stopped');
    assert.equal(stoppedDescriptor.running, false);
    assert.equal(stoppedDescriptor.url, sandbox.safeUrl);
    assert.equal(JSON.stringify(stoppedDescriptor).includes(token), false);
    assert.ok(fs.existsSync(sandbox.logPath));
    assert.equal(JSON.stringify(readTree(sandbox.runDir)).includes(token), false);
    await assert.rejects(() => sandbox.setFaultMode('pass'), /not running/i);
    await assert.rejects(fetch(sandbox.proxyUrl, { signal: AbortSignal.timeout(1500) }));
    assert.equal(fs.readFileSync(path.join(env.primary, 'sentinel.txt'), 'utf8'), 'primary-home-sentinel\n');
    assert.deepEqual(fs.readdirSync(env.primary), ['sentinel.txt']);
  } finally {
    await sandbox.stop().catch(() => {});
  }
});

test('sandbox: startup timeout and early exit clean up owned trees and keep sanitized logs', { timeout: 60000 }, async (t) => {
  const env = setupFakeEnvironment();
  const root = mkTemp('dsh-timeout-root', tmpRoot);
  const sandboxes = [];
  t.after(async () => {
    for (const sandbox of sandboxes) {
      try { await sandbox.stop(); } catch { /* best effort */ }
      removeRunDir(sandbox);
    }
    removeDir(env.base);
    removeDir(root);
  });

  // Timeout: fake host stays alive with a worker child and never announces a URL.
  const timeoutPidFile = path.join(env.base, 'timeout-pids.json');
  const timeoutSandbox = createSandbox({
    tarball: env.tarball,
    cli: env.fakeCli,
    root,
    profile: 'verify',
    homeDir: env.fakeHome,
    hostArgs: ['--fake-mode', 'timeout', '--pid-file', timeoutPidFile],
    startTimeoutMs: 1200,
  });
  sandboxes.push(timeoutSandbox);
  await assert.rejects(
    () => timeoutSandbox.start(),
    (error) => {
      assert.match(error.message, /did not announce a startup URL within 1200ms/);
      assert.match(error.message, /Diagnostic log:/);
      return true;
    },
  );
  assert.equal(timeoutSandbox.state, 'failed');
  assert.ok(await waitForFile(timeoutPidFile));
  const timeoutPids = JSON.parse(fs.readFileSync(timeoutPidFile, 'utf8'));
  assert.ok(await waitDead(timeoutSandbox.pid), 'timed-out host should be cleaned up');
  assert.ok(await waitDead(timeoutPids.cli), 'timed-out fake CLI should be cleaned up');
  assert.ok(await waitDead(timeoutPids.worker), 'timed-out worker should be cleaned up');
  assert.ok(fs.existsSync(timeoutSandbox.logPath));
  assert.equal(JSON.parse(fs.readFileSync(timeoutSandbox.descriptorPath, 'utf8')).state, 'failed');
  assert.equal(timeoutSandbox.url, null);
  assert.equal(timeoutSandbox.safeUrl, null);
  await timeoutSandbox.stop();

  // Early exit: fake host reports a startup failure and exits with code 3.
  const earlySandbox = createSandbox({
    tarball: env.tarball,
    cli: env.fakeCli,
    root,
    profile: 'verify',
    homeDir: env.fakeHome,
    hostArgs: ['--fake-mode', 'exit-early'],
    startTimeoutMs: 10000,
  });
  sandboxes.push(earlySandbox);
  await assert.rejects(
    () => earlySandbox.start(),
    (error) => {
      assert.match(error.message, /exited before announcing its URL/);
      assert.match(error.message, /simulated startup failure marker/);
      return true;
    },
  );
  assert.equal(earlySandbox.state, 'failed');
  assert.ok(await waitDead(earlySandbox.pid), 'early-exited host should be gone');
  const earlyLog = fs.readFileSync(earlySandbox.logPath, 'utf8');
  assert.match(earlyLog, /simulated startup failure marker/);
  assert.equal(JSON.parse(fs.readFileSync(earlySandbox.descriptorPath, 'utf8')).state, 'failed');
  await earlySandbox.stop();

  // A tarball deleted after createSandbox still fails before host start.
  const vanishing = path.join(env.base, 'vanishing.tgz');
  fs.writeFileSync(vanishing, 'vanishing tarball\n', 'utf8');
  const missingSandbox = createSandbox({
    tarball: vanishing,
    cli: env.fakeCli,
    root,
    profile: 'verify',
    homeDir: env.fakeHome,
  });
  sandboxes.push(missingSandbox);
  fs.unlinkSync(vanishing);
  await assert.rejects(() => missingSandbox.start(), /not found before start/i);
  assert.equal(missingSandbox.state, 'failed');
  assert.equal(missingSandbox.pid, null);
  await missingSandbox.stop();
});

test('sandbox: CLI prints only redacted details, stops on stdin, and cleans up', { timeout: 60000 }, async (t) => {
  const env = setupFakeEnvironment();
  const root = mkTemp('dsh-cli-root', tmpRoot);
  let cli = null;
  let runDir = null;
  let started = null;
  t.after(async () => {
    if (cli && cli.exitCode === null) killTreeForCleanup(cli.pid);
    if (runDir && isSameOrInside(canonicalPath(runDir), canonicalPath(tmpRoot))) removeDir(runDir);
    removeDir(root);
    removeDir(env.base);
  });

  cli = spawn(process.execPath, [
    SANDBOX_SCRIPT,
    '--tarball', env.tarball,
    '--cli', env.fakeCli,
    '--profile', 'verify',
    '--root', root,
    '--fault-proxy',
    '--host-arg=--fake-mode',
    '--host-arg=ok',
  ], {
    cwd: repoRoot,
    env: { ...process.env },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    detached: process.platform !== 'win32',
  });
  let stderrText = '';
  cli.stderr.setEncoding('utf8');
  cli.stderr.on('data', (chunk) => { stderrText += chunk; });
  const stdoutReader = lineReader(cli.stdout);
  const exitPromise = new Promise((resolve) => cli.on('exit', (code, signal) => resolve({ code, signal })));

  const startedLine = await stdoutReader.waitFor((line) => parseJsonLine(line)?.event === 'started', 20000, 'CLI started summary');
  started = parseJsonLine(startedLine);
  assert.ok(started);
  assert.equal(typeof started.pid, 'number');
  assert.equal(started.url, started.safeUrl);
  assert.equal(started.url.includes('token'), false);
  assert.equal(started.home.startsWith(root), true);
  assert.equal(started.log, path.join(path.dirname(started.descriptor), 'dsh.log'));
  assert.ok(fs.existsSync(started.log));
  assert.ok(started.proxyUrl && started.proxyUrl.includes('token') === false);
  runDir = path.dirname(started.descriptor);
  assert.ok(fs.existsSync(started.descriptor));
  const descriptor = JSON.parse(fs.readFileSync(started.descriptor, 'utf8'));
  assert.equal(descriptor.state, 'running');
  assert.equal(descriptor.url, started.safeUrl);

  const outputBeforeStop = `${stdoutReader.lines.join('\n')}\n${stderrText}`;
  assert.equal(outputBeforeStop.includes('FAKE_SANDBOX_TOKEN_'), false);
  assert.equal(outputBeforeStop.includes('OTHER_FAKE_TOKEN_456'), false);

  cli.stdin.write('stop\n');
  const exit = await withTimeout(exitPromise, 20000, 'CLI exit after stop');
  assert.equal(exit.code, 0, `CLI should exit 0 after stop; stderr: ${stderrText}`);
  const stoppedLine = await stdoutReader.waitFor((line) => parseJsonLine(line)?.event === 'stopped', 5000, 'CLI stopped summary');
  const stopped = parseJsonLine(stoppedLine);
  assert.equal(stopped.url, started.url);
  assert.equal(stopped.reason, 'stdin');
  assert.ok(await waitDead(started.pid), 'CLI-owned host process should be gone after exit');
  const proxyPid = descriptor.fault.pid;
  assert.ok(await waitDead(proxyPid), 'CLI-owned proxy process should be gone after exit');
  const allOutput = `${stdoutReader.lines.join('\n')}\n${stderrText}`;
  assert.equal(allOutput.includes('FAKE_SANDBOX_TOKEN_'), false);
  assert.equal(allOutput.includes('OTHER_FAKE_TOKEN_456'), false);
  assert.equal(JSON.stringify(readTree(runDir)).includes('FAKE_SANDBOX_TOKEN_'), false);
  const stoppedDescriptor = JSON.parse(fs.readFileSync(started.descriptor, 'utf8'));
  assert.equal(stoppedDescriptor.state, 'stopped');
  assert.equal(stoppedDescriptor.running, false);
});

test('sandbox: CLI stops gracefully on SIGTERM (POSIX)', { timeout: 60000 }, async (t) => {
  if (process.platform === 'win32') {
    t.skip('Windows does not deliver SIGTERM handlers to spawned Node processes.');
    return;
  }
  const env = setupFakeEnvironment();
  const root = mkTemp('dsh-cli-signal-root', tmpRoot);
  let cli = null;
  let runDir = null;
  t.after(async () => {
    if (cli && cli.exitCode === null) killTreeForCleanup(cli.pid);
    if (runDir && isSameOrInside(canonicalPath(runDir), canonicalPath(tmpRoot))) removeDir(runDir);
    removeDir(root);
    removeDir(env.base);
  });
  cli = spawn(process.execPath, [
    SANDBOX_SCRIPT,
    '--tarball', env.tarball,
    '--cli', env.fakeCli,
    '--profile', 'verify',
    '--root', root,
    '--fault-proxy',
    '--host-arg=--fake-mode',
    '--host-arg=ok',
  ], {
    cwd: repoRoot,
    env: { ...process.env },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    detached: true,
  });
  let stderrText = '';
  cli.stderr.setEncoding('utf8');
  cli.stderr.on('data', (chunk) => { stderrText += chunk; });
  const stdoutReader = lineReader(cli.stdout);
  const exitPromise = new Promise((resolve) => cli.on('exit', (code, signal) => resolve({ code, signal })));
  const startedLine = await stdoutReader.waitFor((line) => parseJsonLine(line)?.event === 'started', 20000, 'CLI started summary');
  const started = parseJsonLine(startedLine);
  runDir = path.dirname(started.descriptor);
  const descriptor = JSON.parse(fs.readFileSync(started.descriptor, 'utf8'));
  cli.kill('SIGTERM');
  const exit = await withTimeout(exitPromise, 20000, 'CLI exit after SIGTERM');
  assert.equal(exit.code, 0, `CLI should exit 0 after SIGTERM; stderr: ${stderrText}`);
  const stoppedLine = await stdoutReader.waitFor((line) => parseJsonLine(line)?.event === 'stopped', 5000, 'CLI stopped summary');
  assert.equal(parseJsonLine(stoppedLine).reason, 'SIGTERM');
  assert.ok(await waitDead(started.pid), 'CLI-owned host process should be gone after SIGTERM');
  assert.ok(await waitDead(descriptor.fault.pid), 'CLI-owned proxy process should be gone after SIGTERM');
  assert.equal(JSON.parse(fs.readFileSync(started.descriptor, 'utf8')).state, 'stopped');
  assert.equal(`${stdoutReader.lines.join('\n')}\n${stderrText}`.includes('FAKE_SANDBOX_TOKEN_'), false);
});

test('sandbox: real DSH integration installs the packed plugin, serves Web, and leaves no real-home state', { timeout: 240000 }, async (t) => {
  let dshCli;
  try {
    dshCli = resolveDshCli({ env: process.env });
  } catch {
    t.skip('DSH CLI not found. Set DSH_CLI or add dsh to PATH to run the real DSH integration test.');
    return;
  }
  const base = mkTemp('dsh-sandbox-it', tmpRoot);
  const packDir = path.join(base, 'pack');
  fs.mkdirSync(packDir, { recursive: true });
  const fakeHome = path.join(base, 'primary-home');
  const fakePrimary = path.join(fakeHome, '.dsh');
  fs.mkdirSync(fakePrimary, { recursive: true });
  const sentinelPath = path.join(fakePrimary, 'sentinel.txt');
  fs.writeFileSync(sentinelPath, 'real-home-sentinel\n', 'utf8');
  const runRoot = path.join(base, 'runs');
  const patchFile = path.join(base, 'noop.patch.yml');
  fs.writeFileSync(patchFile, '[]\n', 'utf8');
  const saved = {
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    DSH_HOME: process.env.DSH_HOME,
    NODE_OPTIONS: process.env.NODE_OPTIONS,
  };
  let sandbox = null;
  let tarball = null;
  t.after(async () => {
    if (sandbox) {
      try { await sandbox.stop(); } catch { /* best effort */ }
    }
    if (sandbox) removeRunDir(sandbox);
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    removeDir(base);
  });

  // Pack this repository into a temp directory with pnpm (fallback: npm).
  {
    const manifest = readManifest();
    const expected = `${manifest.name.replace(/^@[^/]+\//, '')}-${manifest.version}.tgz`;
    const candidates = process.platform === 'win32' ? ['pnpm.cmd', 'npm.cmd'] : ['pnpm', 'npm'];
    let packError = '';
    for (const command of candidates) {
      const result = process.platform === 'win32'
        ? spawnSync(`${command} pack --pack-destination "${packDir}"`, {
            cwd: repoRoot,
            encoding: 'utf8',
            timeout: 120000,
            windowsHide: true,
            shell: true,
          })
        : spawnSync(command, ['pack', '--pack-destination', packDir], {
            cwd: repoRoot,
            encoding: 'utf8',
            timeout: 120000,
            windowsHide: true,
          });
      if (result.status === 0) {
        const found = path.join(packDir, expected);
        if (fs.existsSync(found) || fs.readdirSync(packDir).some((name) => name.endsWith('.tgz'))) {
          tarball = fs.existsSync(found) ? found : path.join(packDir, fs.readdirSync(packDir).find((name) => name.endsWith('.tgz')));
          break;
        }
      }
      packError = `${command}: status=${result.status} ${String(result.stderr || result.error || '').slice(0, 300)}`;
    }
    if (!tarball) throw new Error(`Could not pack repository with pnpm or npm (${packError})`);
  }

  // Redirect HOME/USERPROFILE to a fake home and poison ambient DSH_HOME/NODE_OPTIONS.
  process.env.HOME = fakeHome;
  process.env.USERPROFILE = fakeHome;
  process.env.DSH_HOME = fakePrimary;
  process.env.NODE_OPTIONS = '--require=./sandbox-must-strip-node-options.cjs';
  const sessionId = `it-${crypto.randomBytes(4).toString('hex')}`;
  const envSecret = 'sk-integration-secret-value-xyz789';

  sandbox = createSandbox({
    tarball,
    cli: dshCli,
    profile: 'verify',
    root: runRoot,
    seed: { sessionId, kind: 'boost-human-gate' },
    faultProxy: true,
    startTimeoutMs: 90000,
    installTimeoutMs: 180000,
  });
  assert.equal(sandbox.url, null);
  assert.equal(sandbox.profilePath, path.join(sandbox.home, 'profiles', 'verify'));
  assert.ok(isSameOrInside(sandbox.runDir, canonicalPath(runRoot)));

  // Extra launcher patches and env may be supplied at start, after inspecting profilePath.
  await sandbox.start({ extraPatches: [patchFile], env: { SANDBOX_INTEGRATION_KEY: envSecret } });
  try {
    assert.equal(sandbox.state, 'running');
    const live = new URL(sandbox.url);
    assert.equal(live.protocol, 'http:');
    assert.equal(live.hostname, '127.0.0.1');
    assert.ok(Number(live.port) > 0);
    const token = live.searchParams.get('token');
    assert.ok(token && token.length >= 16);
    assert.equal(sandbox.safeUrl, stripToken(sandbox.url));
    assert.equal(sandbox.safeUrl.includes(token), false);
    assert.equal(new URL(sandbox.safeUrl).searchParams.has('token'), false);
    assert.match(sandbox.safeUrl, /^http:\/\/127\.0\.0\.1:\d+\/$/);

    // The token URL sets an auth cookie (303); the cookie-authenticated root and plugin route prove serving.
    const tokenResponse = await fetch(sandbox.url, { redirect: 'manual', signal: AbortSignal.timeout(10000) });
    assert.ok([200, 302, 303, 307, 308].includes(tokenResponse.status), `unexpected token URL status ${tokenResponse.status}`);
    let cookieHeader = null;
    if (tokenResponse.status >= 300 && tokenResponse.status < 400) {
      const rawCookies = typeof tokenResponse.headers.getSetCookie === 'function'
        ? tokenResponse.headers.getSetCookie()
        : [tokenResponse.headers.get('set-cookie')].filter(Boolean);
      assert.ok(rawCookies.length > 0, 'token URL should set an auth cookie');
      cookieHeader = rawCookies.map((value) => value.split(';')[0]).join('; ');
      const rootResponse = await fetch(sandbox.safeUrl, { headers: { cookie: cookieHeader }, redirect: 'manual', signal: AbortSignal.timeout(10000) });
      assert.equal(rootResponse.status, 200);
      assert.match(await rootResponse.text(), /<!doctype html|<html/i);
    } else {
      assert.match(await tokenResponse.text(), /<!doctype html|<html/i);
    }
    const authHeaders = cookieHeader ? { cookie: cookieHeader } : {};

    const stateResponse = await fetch(new URL('api/boost-teamwork/state', sandbox.safeUrl), { headers: authHeaders, signal: AbortSignal.timeout(10000) });
    assert.equal(stateResponse.status, 200);
    const pluginState = await stateResponse.json();
    assert.equal(typeof pluginState.version, 'string');
    assert.ok(Array.isArray(pluginState.runs));
    const seededRun = pluginState.runs.find((run) => run.sessionId === sessionId);
    assert.ok(seededRun, 'plugin route should list the preseeded run, proving the plugin and seed are live');

    // Profile files prove the public CLI installed the packed plugin into the isolated profile.
    const profileManifest = JSON.parse(fs.readFileSync(path.join(sandbox.profilePath, 'package.json'), 'utf8'));
    assert.ok(profileManifest.dependencies['dsh-boost-teamwork'], 'profile dependency should include the packed plugin');
    assert.ok(profileManifest.dsh.profile.bundles.includes('dsh-boost-teamwork'));
    assert.ok(profileManifest.dsh.profile.bundles.includes('@deepseek-ai/dsh-web-app'));
    const installedPackage = JSON.parse(fs.readFileSync(path.join(sandbox.profilePath, 'node_modules', 'dsh-boost-teamwork', 'package.json'), 'utf8'));
    assert.equal(installedPackage.name, 'dsh-boost-teamwork');
    const seededRuns = path.join(sandbox.home, 'boost-teamwork', 'runs');
    assert.ok(fs.existsSync(seededRuns) && fs.readdirSync(seededRuns).length >= 1);

    // Fault proxy on an ephemeral port forwards to the real host and injects faults on demand.
    assert.ok(sandbox.proxyUrl);
    assert.match(sandbox.proxyUrl, /^http:\/\/127\.0\.0\.1:\d+\/$/);
    assert.equal(sandbox.proxyUrl.includes(token), false);
    assert.equal(sandbox.fault.running, true);
    const proxiedRoot = await fetch(sandbox.proxyUrl, { headers: authHeaders, signal: AbortSignal.timeout(10000) });
    assert.equal(proxiedRoot.status, 200);
    await sandbox.setFaultMode('down');
    const proxiedDown = await fetch(new URL('api/boost-teamwork/state', sandbox.proxyUrl), { headers: authHeaders, signal: AbortSignal.timeout(10000) });
    assert.equal(proxiedDown.status, 503);
    assert.equal((await proxiedDown.json()).code, 'verification-fault-injected');
    await sandbox.setFaultMode('pass');
    const proxiedPass = await fetch(new URL('api/boost-teamwork/state', sandbox.proxyUrl), { headers: authHeaders, signal: AbortSignal.timeout(10000) });
    assert.equal(proxiedPass.status, 200);
    await assert.rejects(() => sandbox.setFaultMode('invalid-mode'), /Unsupported fault mode/);

    // Snapshot the real host process tree while it is running, then stop and prove every owned process is gone.
    const hostPid = sandbox.pid;
    const proxyPid = sandbox.fault.proxyPid;
    assert.ok(Number.isInteger(hostPid) && hostPid > 0);
    assert.ok(Number.isInteger(proxyPid) && proxyPid > 0);
    const descendants = processTreePids(hostPid);
    if (process.platform === 'win32') assert.ok(descendants.length >= 1, 'real DSH host should have child processes to clean up');

    // Nothing persisted in the run directory may contain the live token, env secret, or headers.
    const files = readTree(sandbox.runDir);
    const persistedText = files.map((entry) => entry.text).join('\n');
    assert.equal(persistedText.includes(token), false, 'token must not appear in any persisted run file');
    assert.equal(persistedText.includes(envSecret), false, 'extra env values must not be persisted');
    for (const forbidden of ['authorization:', 'set-cookie:', cookieHeader && cookieHeader.split('=')[1]]) {
      if (!forbidden) continue;
      assert.equal(persistedText.toLowerCase().includes(forbidden.toLowerCase()), false);
    }
    const descriptor = JSON.parse(fs.readFileSync(sandbox.descriptorPath, 'utf8'));
    assert.equal(descriptor.state, 'running');
    assert.equal(descriptor.url, sandbox.safeUrl);
    assert.equal(descriptor.profile, 'verify');
    assert.equal(JSON.stringify(descriptor).includes(token), false);
    assert.equal(JSON.stringify(descriptor).includes(envSecret), false);
    assert.ok(fs.existsSync(sandbox.logPath));
    assert.match(fs.readFileSync(sandbox.stdoutLogPath, 'utf8'), /dsh web:|token=REDACTED/i);
    assert.equal(fs.readFileSync(sandbox.stdoutLogPath, 'utf8').includes(token), false);

    await sandbox.stop();
    await sandbox.stop();
    assert.equal(sandbox.state, 'stopped');
    assert.ok(await waitDead(hostPid), 'real DSH host process should be gone after stop');
    assert.ok(await waitDead(proxyPid), 'real fault proxy process should be gone after stop');
    for (const pid of descendants) assert.ok(await waitDead(pid), `owned descendant process ${pid} should be gone after stop`);
    await assert.rejects(fetch(sandbox.proxyUrl, { signal: AbortSignal.timeout(1500) }));
    const stoppedDescriptor = JSON.parse(fs.readFileSync(sandbox.descriptorPath, 'utf8'));
    assert.equal(stoppedDescriptor.state, 'stopped');
    assert.equal(stoppedDescriptor.running, false);
    assert.equal(stoppedDescriptor.url, sandbox.safeUrl);
    assert.equal(JSON.stringify(stoppedDescriptor).includes(token), false);
    assert.ok(fs.existsSync(sandbox.logPath));

    // The fake primary home (and therefore the real primary home, which was never addressed) is untouched.
    assert.equal(fs.readFileSync(sentinelPath, 'utf8'), 'real-home-sentinel\n');
    assert.deepEqual(fs.readdirSync(fakePrimary), ['sentinel.txt']);
    assert.equal(fs.existsSync(path.join(fakeHome, 'profiles')), false);
    assert.equal(fs.existsSync(path.join(fakeHome, 'boost-teamwork')), false);
  } finally {
    await sandbox.stop().catch(() => {});
  }
});
