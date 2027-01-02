import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { main } from '../tools/install/install-local.mjs';
import {
  HANDOVER_ENV,
  HANDOVER_REUSED_ENV,
  HANDOVER_SOURCE_ENV,
  IncompatibleDshError,
  assertDesktopManageSupport,
  buildCliInvocation,
  cliModuleUrl,
  discoverRuntime,
  parseInstallArgs,
  resolveDshHome,
} from '../tools/install/dsh-install-bridge.mjs';
import { verifyTarball } from '../tools/pack/verify-pack.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');

function tempDir(t, prefix = 'bt-install-') {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function collector() {
  let text = '';
  return {
    write(chunk) {
      text += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
      return true;
    },
    text() {
      return text;
    },
  };
}

function makeIo() {
  const stdout = collector();
  const stderr = collector();
  return { stdout, stderr, out: () => stdout.text(), err: () => stderr.text() };
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function writeText(buffer, offset, value) {
  const bytes = Buffer.from(value, 'utf8');
  bytes.copy(buffer, offset, 0, Math.min(bytes.length, value.length));
}

function writeOctal(buffer, offset, length, value) {
  const text = value.toString(8).padStart(length - 1, '0');
  writeText(buffer, offset, text);
  buffer[offset + length - 1] = 0;
}

function makeHeader({ name, size }) {
  const header = Buffer.alloc(512, 0);
  writeText(header, 0, name);
  writeOctal(header, 100, 8, 0o644);
  writeOctal(header, 108, 8, 0);
  writeOctal(header, 116, 8, 0);
  writeOctal(header, 124, 12, size);
  writeOctal(header, 136, 12, 0);
  header.fill(0x20, 148, 156);
  writeText(header, 156, '0');
  writeText(header, 257, 'ustar\0');
  writeText(header, 263, '00');
  let checksum = 0;
  for (const byte of header) checksum += byte;
  writeText(header, 148, `${checksum.toString(8).padStart(6, '0')}\0 `);
  return header;
}

function buildTar(entries) {
  const chunks = [];
  for (const entry of entries) {
    const content = Buffer.from(entry.content, 'utf8');
    chunks.push(makeHeader({ name: entry.name, size: content.length }));
    if (content.length > 0) {
      const padded = Buffer.alloc(Math.ceil(content.length / 512) * 512, 0);
      content.copy(padded);
      chunks.push(padded);
    }
  }
  chunks.push(Buffer.alloc(1024, 0));
  return Buffer.concat(chunks);
}

function writePackageTarball(directory, options = {}) {
  const name = options.packageName ?? 'dsh-boost-teamwork';
  const version = options.packageVersion ?? '9.9.9';
  const entries = [];
  if (!options.omitManifest) {
    entries.push({ name: 'package/package.json', content: JSON.stringify({ name, version }) });
  }
  entries.push({ name: 'package/index.js', content: 'export const ok = true;\n' });
  const file = path.join(directory, options.fileName ?? `${name}-${version}.tgz`);
  fs.writeFileSync(file, gzipSync(buildTar(entries)));
  return file;
}

function makeFixture(t, options = {}) {
  const root = tempDir(t, 'bt-install-root-');
  const home = tempDir(t, 'bt-install-home-');
  const scratch = tempDir(t, 'bt-install-scratch-');
  const emptyAppRoot = tempDir(t, 'bt-install-empty-app-');
  const name = options.name ?? 'dsh-boost-teamwork';
  const version = options.version ?? '9.9.9';
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({
    name,
    version,
    files: ['index.js'],
  }, null, 2));
  const tarball = writePackageTarball(scratch, {
    packageName: options.tarballName ?? name,
    packageVersion: options.tarballVersion ?? version,
    fileName: `${name}-${version}.tgz`,
    omitManifest: options.omitManifest,
  });
  const appDir = tempDir(t, 'bt-install-app-');
  const fakeApp = path.join(appDir, process.platform === 'win32' ? 'DeepSeek Harness.exe' : 'deepseek-harness');
  fs.writeFileSync(fakeApp, '');
  const fakeCli = path.join(appDir, 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js');
  return { root, home, scratch, emptyAppRoot, appDir, fakeApp, fakeCli, name, version, tarball };
}

function baseEnv(fixture) {
  return { DSH_APP_ROOT: fixture.emptyAppRoot };
}

function parseInvocation(args) {
  const index = args.indexOf('--profile');
  return {
    profile: index === -1 ? undefined : args[index + 1],
    action: args[args.length - 2],
    target: args[args.length - 1],
  };
}

function applyNativeAdd({ dshHome, profile, packageName, version, staged }) {
  const directory = path.join(dshHome, 'profiles', profile);
  const manifestPath = path.join(directory, 'package.json');
  const manifest = fs.existsSync(manifestPath)
    ? readJson(manifestPath)
    : { name: `dsh-profile-${profile}`, private: true, dependencies: {}, dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } } };
  manifest.dependencies = { ...(manifest.dependencies ?? {}) };
  manifest.dependencies[packageName] = `file:${staged.replace(/\\/g, '/')}`;
  manifest.dsh = manifest.dsh ?? {};
  manifest.dsh.profile = manifest.dsh.profile ?? {};
  manifest.dsh.profile.bundles = Array.isArray(manifest.dsh.profile.bundles) ? manifest.dsh.profile.bundles : [];
  if (!manifest.dsh.profile.bundles.includes(packageName)) manifest.dsh.profile.bundles.push(packageName);
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  const entry = path.join(directory, 'node_modules', packageName);
  fs.rmSync(entry, { recursive: true, force: true });
  fs.mkdirSync(entry, { recursive: true });
  fs.writeFileSync(path.join(entry, 'package.json'), JSON.stringify({ name: packageName, version }, null, 2));
  fs.writeFileSync(path.join(entry, 'index.js'), 'export const ok = true;\n');
}

function applyNativeRemove({ dshHome, profile, packageName }) {
  const directory = path.join(dshHome, 'profiles', profile);
  const manifestPath = path.join(directory, 'package.json');
  if (fs.existsSync(manifestPath)) {
    const manifest = readJson(manifestPath);
    if (manifest.dependencies !== null && typeof manifest.dependencies === 'object') delete manifest.dependencies[packageName];
    if (Array.isArray(manifest?.dsh?.profile?.bundles)) {
      manifest.dsh.profile.bundles = manifest.dsh.profile.bundles.filter((name) => name !== packageName);
    }
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  }
  fs.rmSync(path.join(directory, 'node_modules', packageName), { recursive: true, force: true });
}

function seedProfile(t, fixture, profile, options = {}) {
  const directory = path.join(fixture.home, 'profiles', profile);
  fs.mkdirSync(directory, { recursive: true });
  const manifest = {
    name: `dsh-profile-${profile}`,
    private: true,
    dependencies: { ...(options.dependencies ?? {}) },
    dsh: { profile: { bundles: options.bundles ?? ['@deepseek-ai/dsh-base'] } },
  };
  fs.writeFileSync(path.join(directory, 'package.json'), JSON.stringify(manifest, null, 2));
  return directory;
}

function seedInstalled(t, fixture, profile, options = {}) {
  const directory = path.join(fixture.home, 'profiles', profile);
  const entry = path.join(directory, 'node_modules', fixture.name);
  fs.mkdirSync(path.join(directory, 'node_modules'), { recursive: true });
  if (options.link === true) {
    const target = tempDir(t, 'bt-install-link-target-');
    fs.writeFileSync(path.join(target, 'package.json'), JSON.stringify({ name: fixture.name, version: options.version ?? '0.0.1' }, null, 2));
    fs.rmSync(entry, { recursive: true, force: true });
    fs.symlinkSync(target, entry, process.platform === 'win32' ? 'junction' : 'dir');
  } else if (options.missing !== true) {
    fs.rmSync(entry, { recursive: true, force: true });
    fs.mkdirSync(entry, { recursive: true });
    fs.writeFileSync(path.join(entry, 'package.json'), JSON.stringify({ name: fixture.name, version: options.version ?? '0.0.1' }, null, 2));
  }
  if (options.marker === true) fs.writeFileSync(path.join(directory, 'node_modules', '.upgrade-marker'), 'keep');
  return entry;
}

function makeSpawnCli(fixture, options = {}) {
  const calls = [];
  const spawnCli = async (command, args, spawnOptions) => {
    calls.push({ command, args: [...args], options: spawnOptions });
    const { profile, action, target } = parseInvocation(args);
    if (options.beforeCall !== undefined) options.beforeCall({ args, spawnOptions, profile, action, target });
    if (action === 'remove') {
      if (options.behavior === 'fail') return { code: 1, output: '' };
      if (options.behavior === 'eperm') return { code: 1, output: 'EPERM: operation not permitted' };
      if (options.behavior === 'busy') return { code: 1, output: 'EBUSY: resource busy or locked' };
      applyNativeRemove({ dshHome: fixture.home, profile, packageName: fixture.name });
      return { code: 0, output: '' };
    }
    if (options.behavior === 'fail') return { code: 1, output: '' };
    if (options.behavior === 'eperm') return { code: 1, output: 'ERR_PNPM ... EPERM: operation not permitted, rename node_modules' };
    if (options.behavior === 'busy') return { code: 1, output: 'EBUSY: resource busy or locked, rename node_modules' };
    if (options.behavior === 'noop') return { code: 0, output: '' };
    applyNativeAdd({
      dshHome: fixture.home,
      profile,
      packageName: fixture.name,
      version: options.installedVersion ?? fixture.version,
      staged: target,
    });
    if (options.mutate !== undefined) options.mutate({ fixture, profile, target });
    return { code: 0, output: options.output ?? '' };
  };
  return { spawnCli, calls };
}

function makeImportCli(fixture, options = {}) {
  const imports = [];
  const calls = [];
  const importCli = async (url) => {
    imports.push(url);
    return {
      async runCli(runOptions) {
        if (runOptions?.manageDesktopProfile !== true) throw new Error('manageDesktopProfile was not passed');
        const argv = [...process.argv];
        calls.push({ argv, options: runOptions });
        const { profile, action, target } = parseInvocation(argv.slice(2));
        if (options.beforeCall !== undefined) options.beforeCall({ argv, runOptions, profile, action, target });
        if (action === 'remove') {
          if (options.behavior === 'fail') return 1;
          if (options.behavior === 'eperm') {
            process.stderr.write('EPERM: operation not permitted, rename node_modules\n');
            return 1;
          }
          applyNativeRemove({ dshHome: fixture.home, profile, packageName: fixture.name });
          return 0;
        }
        if (options.behavior === 'fail') return 1;
        if (options.behavior === 'eperm') {
          process.stderr.write('EPERM: operation not permitted, rename node_modules\n');
          return 1;
        }
        if (options.behavior === 'busy') {
          process.stderr.write('EBUSY: resource busy or locked, rename node_modules\n');
          return 1;
        }
        if (options.behavior === 'noop') return 0;
        applyNativeAdd({
          dshHome: fixture.home,
          profile,
          packageName: fixture.name,
          version: options.installedVersion ?? fixture.version,
          staged: target,
        });
        if (options.mutate !== undefined) options.mutate({ fixture, profile, target });
        return 0;
      },
    };
  };
  return { importCli, imports, calls };
}

function askArgs(fixture, extra = []) {
  return ['--dsh-home', fixture.home, ...extra];
}

// ---------------------------------------------------------------------------
// Argument parsing, home resolution, and help
// ---------------------------------------------------------------------------

test('parseInstallArgs: defaults to the desktop profile and parses every flag', () => {
  assert.deepEqual(parseInstallArgs([]), {
    profile: 'desktop',
    repair: false,
    json: false,
    help: false,
  });
  assert.deepEqual(
    parseInstallArgs([
      '--profile', 'web',
      '--tarball', 'C:/build/plugin.tgz',
      '--repair',
      '--dsh-home', 'C:/home/.dsh',
      '--app', 'C:/app/DeepSeek Harness.exe',
      '--cli-entry', 'C:/app/resources/app.asar/.../bin.js',
      '--json',
    ]),
    {
      profile: 'web',
      tarball: 'C:/build/plugin.tgz',
      repair: true,
      dshHome: 'C:/home/.dsh',
      app: 'C:/app/DeepSeek Harness.exe',
      cliEntry: 'C:/app/resources/app.asar/.../bin.js',
      json: true,
      help: false,
    },
  );
  assert.equal(parseInstallArgs(['--profile=web', '--json']).profile, 'web');
  assert.equal(parseInstallArgs(['--tarball=a.tgz']).tarball, 'a.tgz');
});

test('main: --help prints every documented option and exits 0 without touching anything', async () => {
  const io = makeIo();
  const code = await main(['--help'], { io, env: {}, platform: 'linux' });
  assert.equal(code, 0);
  const out = io.out();
  for (const flag of ['--profile <name>', '--tarball <path>', '--repair', '--dsh-home <dir>', '--app <exe>', '--cli-entry <path>', '--json', '--help']) {
    assert.ok(out.includes(flag), `help must document ${flag}`);
  }
  assert.match(out, /Exit codes:/);
  assert.match(out, /0 {2}installed and verified/);
  assert.match(out, /1 {2}install, product, verification, or EPERM\/EBUSY failure/);
  assert.match(out, /2 {2}usage, environment, or incompatible DSH failure/);
  assert.equal(io.err(), '');
});

test('main: usage errors and invalid profile names exit 2', async () => {
  for (const argv of [['--bogus'], ['--profile'], ['--profile', '--repair'], ['--tarball'], ['--profile=']]) {
    const io = makeIo();
    const code = await main(argv, { io, env: {}, platform: 'linux' });
    assert.equal(code, 2, `expected usage exit for ${argv.join(' ')}`);
    assert.match(io.err(), /install-local:/);
    assert.match(io.err(), /Usage: node tools\/install\/install-local\.mjs/);
  }
  const io = makeIo();
  const code = await main(['--profile', '../desktop', '--help'], { io, env: {}, platform: 'linux' });
  assert.equal(code, 0, '--help wins for an otherwise valid command line');
  const bad = makeIo();
  const badCode = await main(['--profile', '../desktop', '--dsh-home', path.join(os.tmpdir(), 'bt-never-used')], { io: bad, env: {}, platform: 'linux' });
  assert.equal(badCode, 2);
  assert.match(bad.err(), /invalid profile name/);
});

test('resolveDshHome: --dsh-home wins over DSH_HOME, which wins over ~/.dsh', () => {
  const homeDir = path.join(os.tmpdir(), 'bt-home-dir');
  assert.equal(resolveDshHome({ env: { DSH_HOME: 'C:/env-home' }, homeDir, optionHome: 'C:/flag-home' }), path.resolve('C:/flag-home'));
  assert.equal(resolveDshHome({ env: { DSH_HOME: 'C:/env-home' }, homeDir }), path.resolve('C:/env-home'));
  assert.equal(resolveDshHome({ env: {}, homeDir }), path.join(homeDir, '.dsh'));
});

// ---------------------------------------------------------------------------
// Runtime discovery and invocation building
// ---------------------------------------------------------------------------

test('discoverRuntime: DSH_APP_EXECUTABLE and DSH_CLI layout resolve the app and asar entry', (t) => {
  const root = tempDir(t, 'bt-runtime-root-');
  const appName = process.platform === 'win32' ? 'DeepSeek Harness.exe' : process.platform === 'darwin' ? path.join('Contents', 'MacOS', 'DeepSeek Harness') : 'deepseek-harness';
  const appPath = path.join(root, appName);
  fs.mkdirSync(path.dirname(appPath), { recursive: true });
  fs.writeFileSync(appPath, '');
  const byEnv = discoverRuntime({ env: { DSH_APP_EXECUTABLE: appPath }, platform: process.platform });
  assert.equal(byEnv.appExecutable, path.resolve(appPath));
  assert.equal(byEnv.cliEntry, path.join(path.dirname(appPath), 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'));

  const layoutRoot = tempDir(t, 'bt-runtime-layout-');
  const launcher = path.join(layoutRoot, 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd');
  fs.mkdirSync(path.dirname(launcher), { recursive: true });
  fs.writeFileSync(launcher, '@echo off\n');
  const layoutApp = path.join(layoutRoot, 'DeepSeek Harness.exe');
  fs.writeFileSync(layoutApp, '');
  const byLayout = discoverRuntime({ env: { DSH_CLI: launcher }, platform: 'win32' });
  assert.equal(byLayout.appExecutable, path.resolve(layoutApp));
  assert.equal(byLayout.cliEntry, path.join(layoutRoot, 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'));
  assert.equal(byLayout.launcher, undefined, 'Windows .cmd shims are never used as a launcher');
});

test('discoverRuntime: explicit DSH_APP_ROOT uses the platform layout and never falls back', (t) => {
  const root = tempDir(t, 'bt-runtime-approot-');
  const relative = process.platform === 'win32'
    ? ['DeepSeek Harness.exe']
    : process.platform === 'darwin'
      ? ['Contents', 'MacOS', 'DeepSeek Harness']
      : ['deepseek-harness'];
  const expected = path.join(root, ...relative);
  fs.mkdirSync(path.dirname(expected), { recursive: true });
  fs.writeFileSync(expected, '');
  const runtime = discoverRuntime({ env: { DSH_APP_ROOT: root }, platform: process.platform });
  assert.equal(runtime.appExecutable, path.resolve(expected));

  const empty = tempDir(t, 'bt-runtime-empty-');
  assert.throws(
    () => discoverRuntime({ env: { DSH_APP_ROOT: empty }, platform: 'win32' }),
    (error) => error instanceof Error && error.exitCode === 2 && /could not locate DeepSeek Harness/.test(error.message),
  );
  assert.throws(
    () => discoverRuntime({ env: {}, platform: 'win32', app: path.join(empty, 'missing.exe') }),
    (error) => error instanceof Error && error.exitCode === 2 && /executable not found/.test(error.message),
  );
});

test('discoverRuntime: a real POSIX launcher is used directly by buildCliInvocation', (t) => {
  const root = tempDir(t, 'bt-runtime-mac-');
  const launcher = path.join(root, 'Contents', 'Resources', 'runtime', 'cli', 'bin', 'dsh');
  fs.mkdirSync(path.dirname(launcher), { recursive: true });
  fs.writeFileSync(launcher, '#!/bin/sh\n');
  const runtime = discoverRuntime({ env: { DSH_APP_ROOT: root }, platform: 'darwin' });
  assert.equal(runtime.launcher, path.resolve(launcher));
  const invocation = buildCliInvocation(runtime, ['plugin', '--profile', 'web', 'add', 'x.tgz']);
  assert.deepEqual(invocation, { command: path.resolve(launcher), args: ['plugin', '--profile', 'web', 'add', 'x.tgz'], env: {} });
});

test('buildCliInvocation: Electron plus asar CLI entry sets ELECTRON_RUN_AS_NODE and adds no shell', () => {
  const invocation = buildCliInvocation(
    { appExecutable: 'C:/DSH/DeepSeek Harness.exe', cliEntry: 'C:/DSH/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js' },
    ['plugin', '--profile', 'web', 'add', 'C:/stage/plugin.tgz'],
  );
  assert.deepEqual(invocation, {
    command: 'C:/DSH/DeepSeek Harness.exe',
    args: ['--expose-internals', 'C:/DSH/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js', 'plugin', '--profile', 'web', 'add', 'C:/stage/plugin.tgz'],
    env: { ELECTRON_RUN_AS_NODE: '1' },
  });
  assert.equal(cliModuleUrl('D:\\deepseek-harness\\resources\\app.asar\\dsh\\lib\\bin.js'), 'file:///D:/deepseek-harness/resources/app.asar/dsh/lib/bin.js');
  assert.equal(cliModuleUrl('/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/x.js'), 'file:///Applications/DeepSeek Harness.app/Contents/Resources/app.asar/x.js');
});

test('assertDesktopManageSupport: accepts a source-proven CLI or a manifest >= 0.4.0-rc.2 and fails closed otherwise', (t) => {
  const proven = async function runCli(options) {
    if (options?.manageDesktopProfile !== true) throw new Error('no flag');
  };
  assert.doesNotThrow(() => assertDesktopManageSupport({ runCli: proven }));
  assert.throws(() => assertDesktopManageSupport({ runCli: {} }), IncompatibleDshError);

  const root = tempDir(t, 'bt-cli-probe-');
  const lib = path.join(root, 'lib');
  fs.mkdirSync(lib, { recursive: true });
  const entry = path.join(lib, 'bin.js');
  fs.writeFileSync(entry, 'export async function runCli() {}\n');
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.4.0-rc.1' }));
  const unsupported = async function runCli() { return 0; };
  assert.throws(() => assertDesktopManageSupport({ runCli: unsupported, cliEntry: entry }), IncompatibleDshError);
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.4.0-rc.2' }));
  assert.doesNotThrow(() => assertDesktopManageSupport({ runCli: unsupported, cliEntry: entry }));
});

// ---------------------------------------------------------------------------
// Successful installs
// ---------------------------------------------------------------------------

test('main: default desktop profile runs through imported runCli with manageDesktopProfile and verifies from disk', async (t) => {
  const fixture = makeFixture(t);
  seedProfile(t, fixture, 'desktop');
  const native = makeImportCli(fixture);
  const io = makeIo();
  const beforeArgv = [...process.argv];
  const code = await main(askArgs(fixture, ['--cli-entry', fixture.fakeCli, '--tarball', fixture.tarball, '--json']), {
    io,
    root: fixture.root,
    env: baseEnv(fixture),
    isElectron: true,
    importCli: native.importCli,
    cwd: fixture.root,
  });
  assert.deepEqual(process.argv, beforeArgv, 'process.argv must be restored after runCli');
  assert.equal(code, 0, io.err());
  assert.equal(native.calls.length, 1);
  assert.equal(native.calls[0].options.manageDesktopProfile, true);
  assert.deepEqual(native.calls[0].options, { manageDesktopProfile: true });
  assert.equal(native.imports[0], cliModuleUrl(fixture.fakeCli));
  const summary = JSON.parse(io.out());
  assert.equal(native.calls[0].argv.length, 7);
  assert.deepEqual(native.calls[0].argv.slice(1), ['dsh', 'plugin', '--profile', 'desktop', 'add', summary.tarball.stagedPath]);
  assert.equal(summary.ok, true);
  assert.equal(summary.profile, 'desktop');
  assert.deepEqual(summary.package, { name: 'dsh-boost-teamwork', version: '9.9.9' });
  assert.equal(summary.action, 'install');
  assert.equal(summary.repaired, false);
  assert.deepEqual(summary.native.commands, ['add']);
  assert.equal(summary.tarball.source, 'provided');
  assert.equal(summary.installed.version, '9.9.9');
  assert.equal(summary.installed.realDirectory, true);
  assert.match(summary.profileDependency, /^file:/);
  assert.equal('restartMentioned' in summary.native, false);
});

test('main: a custom profile invokes the official CLI without a shell and stages outside the checkout', async (t) => {
  const fixture = makeFixture(t);
  seedProfile(t, fixture, 'web');
  const native = makeSpawnCli(fixture);
  const io = makeIo();
  const code = await main(askArgs(fixture, ['--profile', 'web', '--tarball', fixture.tarball, '--app', fixture.fakeApp, '--json']), {
    io,
    root: fixture.root,
    env: {},
    platform: 'win32',
    isElectron: false,
    spawnCli: native.spawnCli,
    cwd: fixture.root,
  });
  assert.equal(code, 0, io.err());
  assert.equal(native.calls.length, 1);
  const call = native.calls[0];
  assert.equal(call.command, fixture.fakeApp);
  assert.deepEqual(call.options.shell, false);
  assert.deepEqual(call.args.slice(0, 6), ['--expose-internals', fixture.fakeCli, 'plugin', '--profile', 'web', 'add']);
  assert.equal(call.options.env.ELECTRON_RUN_AS_NODE, '1');
  assert.equal(call.options.env.DSH_HOME, path.resolve(fixture.home));
  const summary = JSON.parse(io.out());
  const staged = summary.tarball.stagedPath;
  assert.equal(call.args[6], staged);
  assert.equal(fs.existsSync(staged), true);
  assert.ok(staged.startsWith(path.join(fixture.home, 'boost-teamwork-install', 'web') + path.sep), 'staged under the per-profile DSH home directory');
  assert.equal(staged.startsWith(path.join(fixture.root, '.tmp') + path.sep), false);
  assert.equal(path.resolve(staged).startsWith(path.resolve(fixture.root) + path.sep), false, 'staged outside the checkout');
  assert.deepEqual(fs.readFileSync(staged), fs.readFileSync(fixture.tarball));
  const hash = createHash('sha256').update(fs.readFileSync(fixture.tarball)).digest('hex');
  assert.equal(summary.tarball.sha256, hash);
  assert.equal(path.basename(staged), `dsh-boost-teamwork-9.9.9-${hash.slice(0, 16)}.tgz`);
  assert.equal(summary.tarball.reused, false);
  assert.equal(summary.profile, 'web');
  assert.deepEqual(summary.native.commands, ['add']);
});

test('main: without --tarball it uses packFresh, verifies the packed archive, and removes the disposable pack directory', async (t) => {
  const fixture = makeFixture(t);
  seedProfile(t, fixture, 'web');
  const packDirectory = path.join(fixture.root, '.tmp', 'pack-verify', 'run-fixture');
  fs.mkdirSync(packDirectory, { recursive: true });
  const packedTarball = path.join(packDirectory, 'dsh-boost-teamwork-9.9.9.tgz');
  fs.copyFileSync(fixture.tarball, packedTarball);
  const packCalls = [];
  const verifyCalls = [];
  const native = makeSpawnCli(fixture);
  const io = makeIo();
  const code = await main(askArgs(fixture, ['--profile', 'web', '--app', fixture.fakeApp, '--json']), {
    io,
    root: fixture.root,
    env: {},
    platform: 'win32',
    isElectron: false,
    packFresh: async (options) => {
      packCalls.push(options);
      return { tarball: packedTarball, directory: packDirectory };
    },
    verifyTarball: (file, options) => {
      verifyCalls.push({ file, options });
      return verifyTarball(file, options);
    },
    spawnCli: native.spawnCli,
    cwd: fixture.root,
  });
  assert.equal(code, 0, io.err());
  assert.equal(packCalls.length, 1);
  assert.equal(packCalls[0].root, fixture.root);
  assert.equal(verifyCalls.length, 1);
  assert.equal(verifyCalls[0].file, packedTarball);
  assert.equal(verifyCalls[0].options.root, fixture.root);
  assert.equal(fs.existsSync(packDirectory), false, 'disposable pack directory is cleaned after staging');
  const summary = JSON.parse(io.out());
  assert.equal(summary.tarball.source, 'packed');
  assert.equal(fs.existsSync(summary.tarball.stagedPath), true);
  assert.equal(native.calls.length, 1);
});

test('main: identical staged bytes are reused on a second run', async (t) => {
  const fixture = makeFixture(t);
  seedProfile(t, fixture, 'web');
  const first = makeSpawnCli(fixture);
  const io1 = makeIo();
  assert.equal(await main(askArgs(fixture, ['--profile', 'web', '--tarball', fixture.tarball, '--app', fixture.fakeApp, '--json']), {
    io: io1, root: fixture.root, env: {}, platform: 'win32', isElectron: false, spawnCli: first.spawnCli, cwd: fixture.root,
  }), 0, io1.err());
  const firstSummary = JSON.parse(io1.out());
  const second = makeSpawnCli(fixture);
  const io2 = makeIo();
  assert.equal(await main(askArgs(fixture, ['--profile', 'web', '--tarball', fixture.tarball, '--app', fixture.fakeApp, '--json']), {
    io: io2, root: fixture.root, env: {}, platform: 'win32', isElectron: false, spawnCli: second.spawnCli, cwd: fixture.root,
  }), 0, io2.err());
  const secondSummary = JSON.parse(io2.out());
  assert.equal(secondSummary.tarball.stagedPath, firstSummary.tarball.stagedPath);
  assert.equal(secondSummary.tarball.reused, true);
  assert.equal(second.calls.length, 1, 'a normal upgrade uses native add only');
});

test('main: a same-version tarball with different bytes gets a distinct staged filename and never overwrites', async (t) => {
  const fixture = makeFixture(t);
  seedProfile(t, fixture, 'web');
  const native = makeSpawnCli(fixture);
  const io = makeIo();
  assert.equal(await main(askArgs(fixture, ['--profile', 'web', '--tarball', fixture.tarball, '--app', fixture.fakeApp, '--json']), {
    io, root: fixture.root, env: {}, platform: 'win32', isElectron: false, spawnCli: native.spawnCli, cwd: fixture.root,
  }), 0, io.err());
  const firstStaged = JSON.parse(io.out()).tarball.stagedPath;

  const changed = path.join(fixture.scratch, 'changed', 'dsh-boost-teamwork-9.9.9.tgz');
  fs.mkdirSync(path.dirname(changed), { recursive: true });
  const entries = [
    { name: 'package/package.json', content: JSON.stringify({ name: 'dsh-boost-teamwork', version: '9.9.9' }) },
    { name: 'package/index.js', content: 'export const changed = true;\n' },
  ];
  fs.writeFileSync(changed, gzipSync(buildTar(entries)));
  const io2 = makeIo();
  const native2 = makeSpawnCli(fixture);
  assert.equal(await main(askArgs(fixture, ['--profile', 'web', '--tarball', changed, '--app', fixture.fakeApp, '--json']), {
    io: io2, root: fixture.root, env: {}, platform: 'win32', isElectron: false, spawnCli: native2.spawnCli, cwd: fixture.root,
  }), 0, io2.err());
  const secondStaged = JSON.parse(io2.out()).tarball.stagedPath;
  assert.notEqual(secondStaged, firstStaged);
  assert.equal(fs.existsSync(firstStaged), true, 'the earlier staged file stays intact for existing references');
  assert.equal(fs.existsSync(secondStaged), true);
  assert.deepEqual(fs.readFileSync(secondStaged), fs.readFileSync(changed));
  assert.deepEqual(fs.readFileSync(firstStaged), fs.readFileSync(fixture.tarball));
});

test('main: a corrupted file at the staged content-hash name is refused, not overwritten', async (t) => {
  const fixture = makeFixture(t);
  seedProfile(t, fixture, 'web');
  const first = makeSpawnCli(fixture);
  const io1 = makeIo();
  assert.equal(await main(askArgs(fixture, ['--profile', 'web', '--tarball', fixture.tarball, '--app', fixture.fakeApp, '--json']), {
    io: io1, root: fixture.root, env: {}, platform: 'win32', isElectron: false, spawnCli: first.spawnCli, cwd: fixture.root,
  }), 0, io1.err());
  const staged = JSON.parse(io1.out()).tarball.stagedPath;
  fs.writeFileSync(staged, 'corrupted bytes');
  const second = makeSpawnCli(fixture);
  const io2 = makeIo();
  const code = await main(askArgs(fixture, ['--profile', 'web', '--tarball', fixture.tarball, '--app', fixture.fakeApp]), {
    io: io2, root: fixture.root, env: {}, platform: 'win32', isElectron: false, spawnCli: second.spawnCli, cwd: fixture.root,
  });
  assert.equal(code, 1);
  assert.match(io2.err(), /already exists with different bytes/);
  assert.equal(second.calls.length, 0, 'native install must not run with unverified staged bytes');
  assert.equal(fs.readFileSync(staged, 'utf8'), 'corrupted bytes', 'the existing staged file is left untouched');
});

test('main: a DSH home inside the checkout or under .tmp is refused before anything is installed', async (t) => {
  const fixture = makeFixture(t);
  const native = makeSpawnCli(fixture);
  for (const home of [path.join(fixture.root, '.tmp', 'home'), path.join(tempDir(t, 'bt-install-dot-'), '.tmp', 'home')]) {
    const io = makeIo();
    const code = await main(['--profile', 'web', '--dsh-home', home, '--tarball', fixture.tarball, '--app', fixture.fakeApp], {
      io, root: fixture.root, env: {}, platform: 'win32', isElectron: false, spawnCli: native.spawnCli, cwd: fixture.root,
    });
    assert.equal(code, 2);
    assert.match(io.err(), /refusing to stage/);
  }
  assert.equal(native.calls.length, 0);
});

// ---------------------------------------------------------------------------
// Normal upgrades never remove or delete; repair only handles dangling records
// ---------------------------------------------------------------------------

test('main: normal upgrade leaves the existing installation in place until the native manager runs', async (t) => {
  const fixture = makeFixture(t);
  const oldTarball = path.join(fixture.scratch, 'old.tgz');
  fs.writeFileSync(oldTarball, 'old');
  seedProfile(t, fixture, 'web', {
    dependencies: { [fixture.name]: `file:${oldTarball.replace(/\\/g, '/')}`, 'other-plugin': '1.0.0' },
    bundles: ['@deepseek-ai/dsh-base', fixture.name, 'other-plugin'],
  });
  seedInstalled(t, fixture, 'web', { version: '0.0.1', marker: true });
  let preState;
  const native = makeSpawnCli(fixture, {
    beforeCall: ({ args, profile }) => {
      const directory = path.join(fixture.home, 'profiles', profile);
      const manifest = readJson(path.join(directory, 'package.json'));
      preState = {
        action: parseInvocation(args).action,
        marker: fs.existsSync(path.join(directory, 'node_modules', '.upgrade-marker')),
        installedVersion: readJson(path.join(directory, 'node_modules', fixture.name, 'package.json')).version,
        dependency: manifest.dependencies[fixture.name],
        otherDependency: manifest.dependencies['other-plugin'],
      };
    },
  });
  const io = makeIo();
  const code = await main(askArgs(fixture, ['--profile', 'web', '--tarball', fixture.tarball, '--app', fixture.fakeApp, '--json']), {
    io, root: fixture.root, env: {}, platform: 'win32', isElectron: false, spawnCli: native.spawnCli, cwd: fixture.root,
  });
  assert.equal(code, 0, io.err());
  assert.equal(native.calls.length, 1, 'only add is invoked on the normal path');
  assert.equal(preState.action, 'add');
  assert.equal(preState.marker, true, 'node_modules/<pkg> must not be deleted before the native manager runs');
  assert.equal(preState.installedVersion, '0.0.1');
  assert.equal(preState.dependency, `file:${oldTarball.replace(/\\/g, '/')}`);
  assert.equal(preState.otherDependency, '1.0.0', 'unrelated dependencies are untouched');
  const manifest = readJson(path.join(fixture.home, 'profiles', 'web', 'package.json'));
  assert.equal(manifest.dependencies['other-plugin'], '1.0.0');
  assert.deepEqual(manifest.dsh.profile.bundles.filter((name) => name === fixture.name).length, 1, 'bundle list is not duplicated');
});

test('main: desktop normal upgrade uses one native add with no pre-removal', async (t) => {
  const fixture = makeFixture(t);
  const oldTarball = path.join(fixture.scratch, 'old.tgz');
  fs.writeFileSync(oldTarball, 'old');
  seedProfile(t, fixture, 'desktop', {
    dependencies: { [fixture.name]: `file:${oldTarball.replace(/\\/g, '/')}` },
    bundles: ['@deepseek-ai/dsh-base', fixture.name],
  });
  seedInstalled(t, fixture, 'desktop', { version: '0.0.1', marker: true });
  let sawOldInstall = false;
  const native = makeImportCli(fixture, {
    beforeCall: ({ action, profile }) => {
      const directory = path.join(fixture.home, 'profiles', profile);
      sawOldInstall = action === 'add'
        && fs.existsSync(path.join(directory, 'node_modules', fixture.name, 'package.json'))
        && readJson(path.join(directory, 'node_modules', fixture.name, 'package.json')).version === '0.0.1';
    },
  });
  const io = makeIo();
  const code = await main(askArgs(fixture, ['--profile', 'desktop', '--tarball', fixture.tarball, '--cli-entry', fixture.fakeCli, '--json']), {
    io, root: fixture.root, env: baseEnv(fixture), isElectron: true, importCli: native.importCli, cwd: fixture.root,
  });
  assert.equal(code, 0, io.err());
  assert.equal(sawOldInstall, true, 'the old installation still exists when the native add starts');
  assert.equal(native.calls.length, 1);
  assert.equal(parseInvocation(native.calls[0].argv.slice(2)).action, 'add');
  const summary = JSON.parse(io.out());
  assert.equal(summary.repaired, false);
  assert.deepEqual(summary.native.commands, ['add']);
});

test('main: a dangling record without --repair fails before packing and never calls native remove or add', async (t) => {
  const fixture = makeFixture(t);
  const missing = path.join(fixture.scratch, 'gone.tgz');
  seedProfile(t, fixture, 'web', {
    dependencies: { [fixture.name]: `file:${missing.replace(/\\/g, '/')}` },
    bundles: ['@deepseek-ai/dsh-base', fixture.name],
  });
  seedInstalled(t, fixture, 'web', { version: '0.0.1' });
  let packCalls = 0;
  const native = makeSpawnCli(fixture);
  const io = makeIo();
  const code = await main(askArgs(fixture, ['--profile', 'web', '--app', fixture.fakeApp]), {
    io,
    root: fixture.root,
    env: {},
    platform: 'win32',
    isElectron: false,
    packFresh: async () => {
      packCalls += 1;
      return { tarball: fixture.tarball };
    },
    spawnCli: native.spawnCli,
    cwd: fixture.root,
  });
  assert.equal(code, 1);
  assert.equal(packCalls, 0, 'a broken record is reported before building');
  assert.equal(native.calls.length, 0, 'normal path must not remove or add');
  assert.match(io.err(), /--repair/);
  assert.match(io.err(), /previous installation was not removed/i);
  assert.match(io.err(), new RegExp(missing.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.equal(io.out(), '');
});

test('main: --repair asks DSH to remove a proven dangling record and then adds the staged tarball', async (t) => {
  const fixture = makeFixture(t);
  const missing = path.join(fixture.scratch, 'gone.tgz');
  seedProfile(t, fixture, 'web', {
    dependencies: { [fixture.name]: `file:${missing.replace(/\\/g, '/')}` },
    bundles: ['@deepseek-ai/dsh-base', fixture.name],
  });
  seedInstalled(t, fixture, 'web', { version: '0.0.1' });
  const native = makeSpawnCli(fixture);
  const io = makeIo();
  const code = await main(askArgs(fixture, ['--profile', 'web', '--repair', '--tarball', fixture.tarball, '--app', fixture.fakeApp, '--json']), {
    io, root: fixture.root, env: {}, platform: 'win32', isElectron: false, spawnCli: native.spawnCli, cwd: fixture.root,
  });
  assert.equal(code, 0, io.err());
  assert.equal(native.calls.length, 2);
  const removeCall = parseInvocation(native.calls[0].args);
  assert.equal(removeCall.action, 'remove');
  assert.equal(removeCall.target, fixture.name);
  assert.equal(removeCall.profile, 'web');
  const addCall = parseInvocation(native.calls[1].args);
  assert.equal(addCall.action, 'add');
  const summary = JSON.parse(io.out());
  assert.equal(addCall.target, summary.tarball.stagedPath);
  assert.equal(summary.repaired, true);
  assert.equal(summary.action, 'repair-and-install');
  assert.deepEqual(summary.native.commands, ['remove', 'add']);
  assert.match(io.err(), /--repair/);
});

test('main: --repair with a resolvable or registry spec never invokes remove', async (t) => {
  for (const scenario of ['resolvable', 'registry']) {
    const fixture = makeFixture(t);
    const oldTarball = path.join(fixture.scratch, 'old.tgz');
    fs.writeFileSync(oldTarball, 'old');
    const dependency = scenario === 'resolvable' ? `file:${oldTarball.replace(/\\/g, '/')}` : '^0.1.1';
    seedProfile(t, fixture, 'web', {
      dependencies: { [fixture.name]: dependency },
      bundles: ['@deepseek-ai/dsh-base', fixture.name],
    });
    seedInstalled(t, fixture, 'web', { version: '0.0.1' });
    const native = makeSpawnCli(fixture);
    const io = makeIo();
    const code = await main(askArgs(fixture, ['--profile', 'web', '--repair', '--tarball', fixture.tarball, '--app', fixture.fakeApp, '--json']), {
      io, root: fixture.root, env: {}, platform: 'win32', isElectron: false, spawnCli: native.spawnCli, cwd: fixture.root,
    });
    assert.equal(code, 0, `${scenario}: ${io.err()}`);
    assert.equal(native.calls.length, 1, `${scenario}: --repair must not remove a usable record`);
    assert.equal(parseInvocation(native.calls[0].args).action, 'add');
    const summary = JSON.parse(io.out());
    assert.equal(summary.repaired, false);
    assert.equal(summary.action, 'install');
  }
});

test('main: desktop --repair uses native remove then add through manageDesktopProfile', async (t) => {
  const fixture = makeFixture(t);
  seedProfile(t, fixture, 'desktop', {
    dependencies: { [fixture.name]: `file:${path.join(fixture.scratch, 'gone.tgz').replace(/\\/g, '/')}` },
    bundles: ['@deepseek-ai/dsh-base', fixture.name],
  });
  seedInstalled(t, fixture, 'desktop', { version: '0.0.1' });
  const native = makeImportCli(fixture);
  const io = makeIo();
  const code = await main(askArgs(fixture, ['--profile', 'desktop', '--repair', '--tarball', fixture.tarball, '--cli-entry', fixture.fakeCli, '--json']), {
    io, root: fixture.root, env: baseEnv(fixture), isElectron: true, importCli: native.importCli, cwd: fixture.root,
  });
  assert.equal(code, 0, io.err());
  assert.equal(native.calls.length, 2);
  assert.deepEqual(native.calls[0].argv.slice(1), ['dsh', 'plugin', '--profile', 'desktop', 'remove', fixture.name]);
  assert.equal(native.calls[0].options.manageDesktopProfile, true);
  const summary = JSON.parse(io.out());
  assert.deepEqual(native.calls[1].argv.slice(1), ['dsh', 'plugin', '--profile', 'desktop', 'add', summary.tarball.stagedPath]);
  assert.equal(native.calls[1].options.manageDesktopProfile, true);
  assert.equal(summary.repaired, true);
  assert.equal(summary.action, 'repair-and-install');
  assert.deepEqual(summary.native.commands, ['remove', 'add']);
});

// ---------------------------------------------------------------------------
// Desktop re-exec and handover
// ---------------------------------------------------------------------------

test('main: plain Node re-executes the installer under Electron with the staged handover and no shell', async (t) => {
  const fixture = makeFixture(t);
  const calls = [];
  let forbidden = 0;
  const spawnReexec = (command, args, options) => {
    calls.push({ command, args: [...args], options });
    return { status: 0, signal: null, error: undefined };
  };
  const io = makeIo();
  const argv = askArgs(fixture, ['--profile', 'desktop', '--tarball', fixture.tarball, '--app', fixture.fakeApp, '--json']);
  const code = await main(argv, {
    io,
    root: fixture.root,
    env: { DSH_APP_ROOT: fixture.emptyAppRoot },
    platform: 'win32',
    isElectron: false,
    spawnReexec,
    spawnCli: async () => { forbidden += 1; return { code: 0, output: '' }; },
    importCli: async () => { forbidden += 1; return {}; },
    cwd: fixture.root,
  });
  assert.equal(code, 0, io.err());
  assert.equal(forbidden, 0, 'the plain Node parent must not run the native step itself');
  assert.equal(calls.length, 1);
  const call = calls[0];
  assert.equal(call.command, fixture.fakeApp);
  assert.equal(path.resolve(call.args[0]), path.join(REPO_ROOT, 'tools', 'install', 'install-local.mjs'));
  assert.deepEqual(call.args.slice(1), argv, 'original arguments are forwarded unchanged');
  assert.equal(call.options.shell, false);
  assert.equal(call.options.cwd, fixture.root);
  const env = call.options.env;
  assert.equal(env.ELECTRON_RUN_AS_NODE, '1');
  assert.equal(env.DSH_HOME, path.resolve(fixture.home));
  assert.equal(env.DSH_APP_EXECUTABLE, fixture.fakeApp);
  const staged = env[HANDOVER_ENV];
  assert.ok(staged.startsWith(path.join(fixture.home, 'boost-teamwork-install', 'desktop') + path.sep));
  assert.equal(fs.existsSync(staged), true, 'staged bytes exist before the re-exec starts');
  assert.deepEqual(fs.readFileSync(staged), fs.readFileSync(fixture.tarball));
  assert.equal(env[HANDOVER_SOURCE_ENV], 'provided');
  assert.equal(env[HANDOVER_REUSED_ENV], '0');
  assert.equal(io.out(), '', 'the Electron child prints the final summary');
  assert.equal(io.err().includes('re-running under'), true);
});

test('main: plain Node desktop propagates child failure codes and reports spawn errors', async (t) => {
  for (const scenario of [{ status: 2 }, { status: 1 }, { status: null, error: { message: 'spawn ENOENT', code: 'ENOENT' } }]) {
    const fixture = makeFixture(t);
    const io = makeIo();
    const code = await main(askArgs(fixture, ['--profile', 'desktop', '--tarball', fixture.tarball, '--app', fixture.fakeApp]), {
      io,
      root: fixture.root,
      env: { DSH_APP_ROOT: fixture.emptyAppRoot },
      platform: 'win32',
      isElectron: false,
      spawnReexec: () => ({ status: scenario.status, signal: null, error: scenario.error }),
      cwd: fixture.root,
    });
    if (scenario.error !== undefined) {
      assert.equal(code, 2);
      assert.match(io.err(), /could not start/);
    } else {
      assert.equal(code, scenario.status === 2 ? 2 : 1);
      assert.equal(io.out(), '');
    }
  }
});

test('main: the Electron child installs the handed-over staged tarball without packing again', async (t) => {
  const fixture = makeFixture(t);
  seedProfile(t, fixture, 'desktop');
  const stagedDir = path.join(fixture.home, 'boost-teamwork-install', 'desktop');
  fs.mkdirSync(stagedDir, { recursive: true });
  const stagedPath = path.join(stagedDir, 'handover.tgz');
  fs.copyFileSync(fixture.tarball, stagedPath);
  const native = makeImportCli(fixture);
  let packCalls = 0;
  const io = makeIo();
  const code = await main(askArgs(fixture, ['--profile', 'desktop', '--cli-entry', fixture.fakeCli, '--json']), {
    io,
    root: fixture.root,
    env: {
      DSH_APP_ROOT: fixture.emptyAppRoot,
      [HANDOVER_ENV]: stagedPath,
      [HANDOVER_SOURCE_ENV]: 'packed',
      [HANDOVER_REUSED_ENV]: '1',
    },
    isElectron: true,
    importCli: native.importCli,
    packFresh: async () => {
      packCalls += 1;
      return { tarball: fixture.tarball };
    },
    cwd: fixture.root,
  });
  assert.equal(code, 0, io.err());
  assert.equal(packCalls, 0, 'the Electron child must not pack a second time');
  assert.equal(native.calls.length, 1);
  const summary = JSON.parse(io.out());
  assert.deepEqual(native.calls[0].argv.slice(1), ['dsh', 'plugin', '--profile', 'desktop', 'add', stagedPath]);
  assert.equal(summary.tarball.stagedPath, stagedPath);
  assert.equal(summary.tarball.source, 'packed');
  assert.equal(summary.tarball.reused, true);
});

test('main: a missing handed-over tarball fails closed instead of repacking', async (t) => {
  const fixture = makeFixture(t);
  seedProfile(t, fixture, 'desktop');
  const stagedDir = path.join(fixture.home, 'boost-teamwork-install', 'desktop');
  fs.mkdirSync(stagedDir, { recursive: true });
  const native = makeImportCli(fixture);
  const io = makeIo();
  const code = await main(askArgs(fixture, ['--profile', 'desktop', '--cli-entry', fixture.fakeCli]), {
    io,
    root: fixture.root,
    env: { DSH_APP_ROOT: fixture.emptyAppRoot, [HANDOVER_ENV]: path.join(stagedDir, 'gone.tgz') },
    isElectron: true,
    importCli: native.importCli,
    packFresh: async () => { throw new Error('must not pack'); },
    cwd: fixture.root,
  });
  assert.equal(code, 1);
  assert.match(io.err(), /handed-over staged tarball is gone/);
  assert.equal(native.calls.length, 0);
});

// ---------------------------------------------------------------------------
// Probe, environment, and tarball failures
// ---------------------------------------------------------------------------

test('main: discovery, import, export, and manage-support probes fail closed with exit 2', async (t) => {
  const fixture = makeFixture(t);
  seedProfile(t, fixture, 'desktop');

  // Discovery failure: configured root has no app, and no default root is tried afterwards.
  {
    const io = makeIo();
    let nativeCalls = 0;
    const code = await main(['--dsh-home', fixture.home, '--tarball', fixture.tarball, '--json'], {
      io,
      root: fixture.root,
      env: { DSH_APP_ROOT: fixture.emptyAppRoot },
      platform: 'win32',
      isElectron: false,
      spawnReexec: () => { nativeCalls += 1; return { status: 0 }; },
      spawnCli: async () => { nativeCalls += 1; return { code: 0, output: '' }; },
      cwd: fixture.root,
    });
    assert.equal(code, 2);
    assert.match(io.err(), /could not locate DeepSeek Harness/);
    assert.equal(nativeCalls, 0);
    assert.equal(io.out(), '');
  }

  // Import failure.
  {
    const io = makeIo();
    const code = await main(askArgs(fixture, ['--profile', 'desktop', '--tarball', fixture.tarball, '--cli-entry', fixture.fakeCli]), {
      io,
      root: fixture.root,
      env: baseEnv(fixture),
      isElectron: true,
      importCli: async () => { throw new Error('ERR_MODULE_NOT_FOUND'); },
      cwd: fixture.root,
    });
    assert.equal(code, 2);
    assert.match(io.err(), /could not load the DSH CLI entry/);
  }

  // Imported module does not export runCli.
  {
    const io = makeIo();
    const code = await main(askArgs(fixture, ['--profile', 'desktop', '--tarball', fixture.tarball, '--cli-entry', fixture.fakeCli]), {
      io,
      root: fixture.root,
      env: baseEnv(fixture),
      isElectron: true,
      importCli: async () => ({}),
      cwd: fixture.root,
    });
    assert.equal(code, 2);
    assert.match(io.err(), /does not export runCli/);
  }

  // runCli exists but cannot prove manageDesktopProfile support.
  {
    const probeRoot = tempDir(t, 'bt-probe-');
    const lib = path.join(probeRoot, 'lib');
    fs.mkdirSync(lib, { recursive: true });
    const entry = path.join(lib, 'bin.js');
    fs.writeFileSync(entry, 'export async function runCli() { return 0; }\n');
    fs.writeFileSync(path.join(probeRoot, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.4.0-rc.1' }));
    const io = makeIo();
    let called = 0;
    const code = await main(askArgs(fixture, ['--profile', 'desktop', '--tarball', fixture.tarball, '--cli-entry', entry]), {
      io,
      root: fixture.root,
      env: baseEnv(fixture),
      isElectron: true,
      importCli: async () => ({ runCli: async function runCli() { called += 1; return 0; } }),
      cwd: fixture.root,
    });
    assert.equal(code, 2);
    assert.match(io.err(), /manageDesktopProfile/);
    assert.equal(called, 0, 'an unproven CLI is never called');
  }
});

test('main: malformed tarball, package identity mismatch, and unreadable input fail before native execution', async (t) => {
  const fixture = makeFixture(t);
  seedProfile(t, fixture, 'web');
  const native = makeSpawnCli(fixture);
  const base = {
    root: fixture.root,
    env: {},
    platform: 'win32',
    isElectron: false,
    spawnCli: native.spawnCli,
    cwd: fixture.root,
  };

  const malformed = path.join(fixture.scratch, 'not-a-tarball.tgz');
  fs.writeFileSync(malformed, 'this is not gzip');
  {
    const io = makeIo();
    const code = await main(askArgs(fixture, ['--profile', 'web', '--tarball', malformed, '--app', fixture.fakeApp]), { ...base, io });
    assert.equal(code, 1);
    assert.match(io.err(), /tarball verification failed/);
    assert.match(io.err(), /malformed-gzip/);
    assert.equal(io.out(), '');
  }

  {
    const io = makeIo();
    const code = await main(askArgs(fixture, ['--profile', 'web', '--tarball', path.join(fixture.scratch, 'missing.tgz'), '--app', fixture.fakeApp]), { ...base, io });
    assert.equal(code, 2);
    assert.match(io.err(), /tarball not found/);
  }

  {
    const wrongName = makeFixture(t, { tarballName: 'not-this-plugin' });
    seedProfile(t, wrongName, 'web');
    const io = makeIo();
    const code = await main(askArgs(wrongName, ['--profile', 'web', '--tarball', wrongName.tarball, '--app', wrongName.fakeApp]), { ...base, io, root: wrongName.root });
    assert.equal(code, 1);
    assert.match(io.err(), /package name/);
    assert.match(io.err(), /not-this-plugin/);
  }

  {
    const wrongVersion = makeFixture(t, { tarballVersion: '1.2.3' });
    seedProfile(t, wrongVersion, 'web');
    const io = makeIo();
    const code = await main(askArgs(wrongVersion, ['--profile', 'web', '--tarball', wrongVersion.tarball, '--app', wrongVersion.fakeApp]), { ...base, io, root: wrongVersion.root });
    assert.equal(code, 1);
    assert.match(io.err(), /version/);
    assert.match(io.err(), /1\.2\.3/);
  }

  assert.equal(native.calls.length, 0, 'no native call may run for an invalid tarball');
});

test('main: packFresh environment failures exit 2 and other packing failures exit 1', async (t) => {
  for (const scenario of [
    { code: 'pnpm-not-found', expected: 2, message: 'pnpm was not found' },
    { code: 'pnpm-exited-nonzero', expected: 1, message: 'packing the current checkout failed' },
  ]) {
    const fixture = makeFixture(t);
    seedProfile(t, fixture, 'web');
    const io = makeIo();
    const code = await main(askArgs(fixture, ['--profile', 'web', '--app', fixture.fakeApp]), {
      io,
      root: fixture.root,
      env: {},
      platform: 'win32',
      isElectron: false,
      packFresh: async () => {
        const error = new Error(scenario.message);
        error.code = scenario.code;
        throw error;
      },
      spawnCli: async () => { throw new Error('must not run'); },
      cwd: fixture.root,
    });
    assert.equal(code, scenario.expected);
    assert.match(io.err(), new RegExp(scenario.message));
  }
});

// ---------------------------------------------------------------------------
// Native failures and post-install verification
// ---------------------------------------------------------------------------

test('main: EPERM and EBUSY native failures exit 1 with the non-pre-removal message and no quit demand', async (t) => {
  for (const behavior of ['eperm', 'busy']) {
    const fixture = makeFixture(t);
    seedProfile(t, fixture, 'web');
    const native = makeSpawnCli(fixture, { behavior });
    const io = makeIo();
    const code = await main(askArgs(fixture, ['--profile', 'web', '--tarball', fixture.tarball, '--app', fixture.fakeApp]), {
      io, root: fixture.root, env: {}, platform: 'win32', isElectron: false, spawnCli: native.spawnCli, cwd: fixture.root,
    });
    assert.equal(code, 1);
    const err = io.err();
    assert.match(err, /previous installation was not removed first/);
    assert.match(err, /Retry/);
    assert.match(err, /DSH's own plugin reload\/retry/);
    assert.match(err, /did not kill or restart DSH/);
    assert.doesNotMatch(err, /quit/i);
    assert.equal(io.out(), '');
    assert.equal(fs.existsSync(path.join(fixture.home, 'profiles', 'web', 'node_modules', fixture.name)), false, 'verification is not reported on failure');
  }
});

test('main: a non-EPERM native failure exits 1 and a zero exit without verification is still rejected', async (t) => {
  {
    const fixture = makeFixture(t);
    seedProfile(t, fixture, 'web');
    const native = makeSpawnCli(fixture, { behavior: 'fail' });
    const io = makeIo();
    const code = await main(askArgs(fixture, ['--profile', 'web', '--tarball', fixture.tarball, '--app', fixture.fakeApp]), {
      io, root: fixture.root, env: {}, platform: 'win32', isElectron: false, spawnCli: native.spawnCli, cwd: fixture.root,
    });
    assert.equal(code, 1);
    assert.match(io.err(), /DSH native plugin add failed \(exit code 1\)/);
    assert.match(io.err(), /previous installation was not removed first/);
    assert.equal(io.out(), '');
  }
  {
    const fixture = makeFixture(t);
    seedProfile(t, fixture, 'web');
    const native = makeSpawnCli(fixture, { behavior: 'noop' });
    const io = makeIo();
    const code = await main(askArgs(fixture, ['--profile', 'web', '--tarball', fixture.tarball, '--app', fixture.fakeApp]), {
      io, root: fixture.root, env: {}, platform: 'win32', isElectron: false, spawnCli: native.spawnCli, cwd: fixture.root,
    });
    assert.equal(code, 1, 'native exit 0 is not enough; the profile is verified from disk');
    assert.match(io.err(), /does not record|missing/);
    assert.equal(io.out(), '');
  }
});

test('main: Electron runCli EPERM is captured and reported with non-pre-removal guidance', async (t) => {
  const fixture = makeFixture(t);
  seedProfile(t, fixture, 'desktop');
  const native = makeImportCli(fixture, { behavior: 'eperm' });
  const io = makeIo();
  const before = [...process.argv];
  const code = await main(askArgs(fixture, ['--profile', 'desktop', '--tarball', fixture.tarball, '--cli-entry', fixture.fakeCli]), {
    io, root: fixture.root, env: baseEnv(fixture), isElectron: true, importCli: native.importCli, cwd: fixture.root,
  });
  assert.deepEqual(process.argv, before);
  assert.equal(code, 1);
  assert.match(io.err(), /previous installation was not removed first/);
  assert.match(io.err(), /Retry/);
  assert.match(io.err(), /did not kill or restart DSH/);
  assert.equal(io.out(), '');
});

test('main: a native need-restart message is surfaced when present and never fabricated when absent', async (t) => {
  const fixture = makeFixture(t);
  seedProfile(t, fixture, 'web');
  const message = 'Install complete. A restart is required to load the plugin.\n';
  const native = makeSpawnCli(fixture, { output: message });
  const io = makeIo();
  assert.equal(await main(askArgs(fixture, ['--profile', 'web', '--tarball', fixture.tarball, '--app', fixture.fakeApp, '--json']), {
    io, root: fixture.root, env: {}, platform: 'win32', isElectron: false, spawnCli: native.spawnCli, cwd: fixture.root,
  }), 0, io.err());
  assert.equal(JSON.parse(io.out()).native.restartMentioned, true);

  const nativeHuman = makeSpawnCli(fixture, { output: message });
  const humanIo = makeIo();
  assert.equal(await main(askArgs(fixture, ['--profile', 'web', '--tarball', fixture.tarball, '--app', fixture.fakeApp]), {
    io: humanIo, root: fixture.root, env: {}, platform: 'win32', isElectron: false, spawnCli: nativeHuman.spawnCli, cwd: fixture.root,
  }), 0, humanIo.err());
  assert.match(humanIo.out(), /DSH's native output mentioned that a restart may be needed/);

  const nativeQuiet = makeSpawnCli(fixture, { output: 'Done.\n' });
  const quietIo = makeIo();
  assert.equal(await main(askArgs(fixture, ['--profile', 'web', '--tarball', fixture.tarball, '--app', fixture.fakeApp, '--json']), {
    io: quietIo, root: fixture.root, env: {}, platform: 'win32', isElectron: false, spawnCli: nativeQuiet.spawnCli, cwd: fixture.root,
  }), 0, quietIo.err());
  assert.equal('restartMentioned' in JSON.parse(quietIo.out()).native, false, 'no restart signal is invented');
  const quietHuman = makeIo();
  const nativeQuietHuman = makeSpawnCli(fixture, { output: 'Done.\n' });
  assert.equal(await main(askArgs(fixture, ['--profile', 'web', '--tarball', fixture.tarball, '--app', fixture.fakeApp]), {
    io: quietHuman, root: fixture.root, env: {}, platform: 'win32', isElectron: false, spawnCli: nativeQuietHuman.spawnCli, cwd: fixture.root,
  }), 0, quietHuman.err());
  assert.match(quietHuman.out(), /activation is left to DSH/);
  assert.doesNotMatch(quietHuman.out(), /restart may be needed/);
});

test('main: post-install verification rejects a wrong profile record, bundle, installed version, missing entry, or link', async (t) => {
  const scenarios = [
    {
      name: 'dependency is not file:',
      mutate: ({ fixture, profile }) => {
        const manifestPath = path.join(fixture.home, 'profiles', profile, 'package.json');
        const manifest = readJson(manifestPath);
        manifest.dependencies[fixture.name] = '^9.9.9';
        fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
      },
      expected: /does not record dsh-boost-teamwork as a file: dependency/,
    },
    {
      name: 'dependency points elsewhere',
      mutate: ({ fixture, profile }) => {
        const manifestPath = path.join(fixture.home, 'profiles', profile, 'package.json');
        const manifest = readJson(manifestPath);
        const other = path.join(fixture.scratch, 'elsewhere.tgz');
        fs.writeFileSync(other, 'elsewhere');
        manifest.dependencies[fixture.name] = `file:${other.replace(/\\/g, '/')}`;
        fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
      },
      expected: /does not resolve to the staged tarball/,
    },
    {
      name: 'bundle is not recorded',
      mutate: ({ fixture, profile }) => {
        const manifestPath = path.join(fixture.home, 'profiles', profile, 'package.json');
        const manifest = readJson(manifestPath);
        manifest.dsh.profile.bundles = manifest.dsh.profile.bundles.filter((name) => name !== fixture.name);
        fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
      },
      expected: /dsh\.profile\.bundles does not include dsh-boost-teamwork/,
    },
    {
      name: 'installed version differs',
      mutate: ({ fixture, profile }) => {
        const file = path.join(fixture.home, 'profiles', profile, 'node_modules', fixture.name, 'package.json');
        const installed = readJson(file);
        installed.version = '0.0.1';
        fs.writeFileSync(file, JSON.stringify(installed, null, 2));
      },
      expected: /version "0\.0\.1" does not match expected "9\.9\.9"/,
    },
    {
      name: 'installed entry is missing',
      mutate: ({ fixture, profile }) => {
        fs.rmSync(path.join(fixture.home, 'profiles', profile, 'node_modules', fixture.name), { recursive: true, force: true });
      },
      expected: /installed package directory is missing/,
    },
    {
      name: 'installed entry is a link',
      mutate: ({ fixture, profile }) => {
        const entry = path.join(fixture.home, 'profiles', profile, 'node_modules', fixture.name);
        fs.rmSync(entry, { recursive: true, force: true });
        const target = path.join(fixture.scratch, 'linked-package');
        fs.mkdirSync(target, { recursive: true });
        fs.writeFileSync(path.join(target, 'package.json'), JSON.stringify({ name: fixture.name, version: '9.9.9' }, null, 2));
        fs.symlinkSync(target, entry, process.platform === 'win32' ? 'junction' : 'dir');
      },
      expected: /symbolic link or junction/,
    },
  ];
  for (const scenario of scenarios) {
    const fixture = makeFixture(t);
    seedProfile(t, fixture, 'web');
    const native = makeSpawnCli(fixture, { mutate: scenario.mutate });
    const io = makeIo();
    const code = await main(askArgs(fixture, ['--profile', 'web', '--tarball', fixture.tarball, '--app', fixture.fakeApp]), {
      io, root: fixture.root, env: {}, platform: 'win32', isElectron: false, spawnCli: native.spawnCli, cwd: fixture.root,
    });
    assert.equal(code, 1, `${scenario.name}: ${io.err()}`);
    assert.match(io.err(), scenario.expected, scenario.name);
    assert.equal(io.out(), '', scenario.name);
  }
});

test('main: --json is the only stdout and human output stays concise without unrelated profile data', async (t) => {
  const fixture = makeFixture(t);
  seedProfile(t, fixture, 'web', {
    dependencies: { 'unrelated-plugin': 'file:C:/very/private/unrelated.tgz' },
    bundles: ['@deepseek-ai/dsh-base', 'unrelated-plugin'],
  });
  const native = makeSpawnCli(fixture);
  const io = makeIo();
  const code = await main(askArgs(fixture, ['--profile', 'web', '--tarball', fixture.tarball, '--app', fixture.fakeApp]), {
    io, root: fixture.root, env: { SECRET_TOKEN: 'do-not-print-me' }, platform: 'win32', isElectron: false, spawnCli: native.spawnCli, cwd: fixture.root,
  });
  assert.equal(code, 0, io.err());
  const out = io.out();
  assert.match(out, /installed dsh-boost-teamwork 9\.9\.9 into profile "web"/);
  assert.match(out, /profile dependency: file:/);
  assert.match(out, /activation is left to DSH/);
  assert.doesNotMatch(out, /unrelated-plugin|private\/unrelated|do-not-print-me/);
  assert.doesNotMatch(io.err(), /unrelated-plugin|private\/unrelated|do-not-print-me/);
});

// ---------------------------------------------------------------------------
// Compatibility wrapper and no-process-control guarantees
// ---------------------------------------------------------------------------

test('install-desktop.ps1 only forwards parameters to install-local.mjs', () => {
  const source = fs.readFileSync(path.join(REPO_ROOT, 'tools', 'install', 'install-desktop.ps1'), 'utf8');
  const code = source.split(/\r?\n/).filter((line) => !line.trim().startsWith('#')).join('\n');
  assert.match(code, /install-local\.mjs/);
  assert.match(code, /@forward/);
  assert.match(code, /DSH_CLI/);
  assert.doesNotMatch(code, /Get-CimInstance|Win32_Process|Get-Process/i);
  assert.doesNotMatch(code, /Remove-Item|rmdir\b/i);
  assert.doesNotMatch(code, /\bremove\b/i);
  assert.doesNotMatch(code, /dsh plugin/i);
});

test('installer sources contain no process probing or termination calls', () => {
  for (const file of ['tools/install/install-local.mjs', 'tools/install/dsh-install-bridge.mjs']) {
    const source = fs.readFileSync(path.join(REPO_ROOT, file), 'utf8');
    assert.doesNotMatch(source, /Get-CimInstance|Win32_Process|tasklist|wmic|taskkill|process\.kill|process\.exec\(/i, file);
  }
});
