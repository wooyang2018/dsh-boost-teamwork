// Tests for the DSH compatibility site check.
// Synthetic DSH roots are written to temporary directories; they never copy the
// installed DSH runtime. The clean fixtures are hand-authored and independent of
// the site table so the passing tests cannot be satisfied by construction.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compareVersions, parseVersion, rangeSatisfies, RangeSyntaxError, SemVerError } from '../tools/compat/semver.mjs';
import { runDshCompatCheck } from '../tools/checks/check-dsh-compat.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const CLI = join(REPO_ROOT, 'tools', 'checks', 'check-dsh-compat.mjs');
const CORDIS_VERSION = '4.3.0';

function makeTemp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-compat-test-'));
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch (error) {
      // Windows may briefly retain a handle in the temp directory after a child exits.
      if (!['EPERM', 'EBUSY', 'ENOTEMPTY'].includes(error.code)) throw error;
    }
  });
  return dir;
}

function fixturePackages(version) {
  const clientExports = { '.': './lib/index.js', './client': './lib/client.js' };
  const hostExports = { '.': './lib/index.js' };
  const pkg = (name, files, extra = {}) => ({
    name,
    version: name === '@deepseek-ai/cordis' ? CORDIS_VERSION : version,
    files,
    packageJson: { name, version: name === '@deepseek-ai/cordis' ? CORDIS_VERSION : version, type: 'module', ...extra },
  });
  return [
    pkg('@deepseek-ai/cordis', {
      'lib/index.js': [
        'export { Context, Service, Logger };',
        'class Context { effect(fn) {} inject(deps, cb) {} sample(ctx) { ctx.get("service"); ctx.on("event", () => {}); } }',
        '',
      ].join('\n'),
    }, { exports: hostExports }),
    pkg('@deepseek-ai/dsh-app-boot', {
      'lib/index.js': 'export { evaluatePluginCompatibility, readBundlePatches, bundlePatchFiles };\n',
    }, { exports: hostExports }),
    pkg('@deepseek-ai/dsh-client-modules', {
      'lib/index.js': 'const queue = "__ModuleLoader__"; if (decl.platform !== "web") return null;\n',
      'lib/client.js': 'export function createClientModuleSystem() {}\n',
    }, { exports: clientExports }),
    pkg('@deepseek-ai/dsh-client-ui-conversation', {
      'lib/index.js': 'export { apply };\n',
      'lib/client.js': 'window.__ModuleLoader__.load({ id: "@deepseek-ai/dsh-client-ui-conversation", factory: require => { const React = require("react"); } });\nconst slot = "conversation.input.dock";\n',
    }, { exports: clientExports }),
    pkg('@deepseek-ai/dsh-client-ui-action-cards', {
      'lib/index.js': 'export { apply };\n',
      'lib/client.js': 'function mount(ctx) { ctx.reflect.provide(`actionCards`, registry); }\nclass Registry { register(descriptor) {} }\nconst fence = "action-card";\n',
    }, { exports: clientExports }),
    pkg('@deepseek-ai/dsh-client-ui-chat', {
      'lib/index.js': 'export { apply };\n',
      'lib/client.js': 'const slot = "conversation.chat.commandview";\n',
    }, { exports: clientExports }),
    pkg('@deepseek-ai/dsh-client-ui-layout', {
      'lib/index.js': 'export { apply };\n',
      'lib/client.js': 'const slots = { "main": { kind: `keyed` } };\nconst layout = { selectPanel(id) {} };\nctx.reflect.provide(`layout`, layout);\n',
    }, { exports: clientExports }),
    pkg('@deepseek-ai/dsh-client-ui-sidebar', {
      'lib/index.js': 'export { apply };\n',
      'lib/client.js': 'const slot = "sidebar.panellist";\n',
    }, { exports: clientExports }),
    pkg('@deepseek-ai/dsh-client-ui-renderer', {
      'lib/index.js': 'export { apply };\n',
      'lib/client.js': 'class SlotRegistry { constructor(ctx) { super(ctx, `slots`); } inject(key, cb) {} register(options, component) {} }\n',
    }, { exports: clientExports }),
    pkg('@deepseek-ai/dsh-client-ui-slots', {
      'lib/index.js': 'export { apply };\n',
      'lib/client.js': 'class SlotCore {}\nexports.SlotCore = SlotCore;\n',
    }, { exports: clientExports }),
    pkg('@deepseek-ai/dsh-client-locale', {
      'lib/index.js': 'export { apply };\n',
      'lib/client.js': 'ctx.provide(`locale`, locale);\nlocale.register(ns, dicts);\n',
    }, { exports: clientExports }),
    pkg('@deepseek-ai/dsh-client-ui-workspace', {
      'lib/index.js': 'export { apply };\n',
      'lib/client.js': 'class UiWorkspaceService { constructor(ctx) { super(ctx, `uiWorkspace`); } openSession(id) {} }\n',
    }, { exports: clientExports }),
    pkg('@deepseek-ai/dsh-commands', {
      'lib/index.js': 'export { CommandRuntime };\nclass CommandRuntime { constructor(ctx) { super(ctx, "commands"); } register(definition) {} }\nconst invocation = { rawInput: "" };\n',
    }, { exports: hostExports }),
    pkg('@deepseek-ai/dsh-tools', {
      'lib/index.js': 'export { ToolsService };\nclass ToolsService { constructor(ctx) { super(ctx, "tools"); } assertToolDefinition(tool) {} register(tool) {} guard(guard) {} checkGuards(exec) {} restrict(filter) { throw new Error("tools.restrict() requires a scoped context"); } }\n',
    }, { exports: hostExports }),
    pkg('@deepseek-ai/dsh-action-cards', {
      'lib/index.js': 'export { ActionCards };\nclass ActionCards { constructor(ctx) { super(ctx, "actionCards"); } register(kind) {} record(agent, decision) {} }\nconst fence = "action-card";\nconst statusGuidance = "";\nconst schema = { safeParse() {} };\n',
    }, { exports: hostExports }),
    pkg('@deepseek-ai/dsh-session-projection', {
      'lib/index.js': 'export { SessionProjectionRegistry };\nclass SessionProjectionRegistry { constructor(ctx) { super(ctx, "sessionProjections"); } register(definition) {} }\n',
    }, { exports: hostExports }),
    pkg('@deepseek-ai/dsh-host-webserver', {
      'lib/index.js': 'export { WebServer };\nclass WebServer { constructor(ctx) { super(ctx, "webServer"); } register(route) { if (route.kind === "exact" && route.auth === "required") {} } }\n',
    }, { exports: hostExports }),
    pkg('@deepseek-ai/dsh-subagent', {
      'lib/index.js': 'export { SubagentRuntime };\nclass SubagentRuntime { constructor(ctx) { super(ctx, "subagents"); } startActivation(spec) {} namesOf(agent) {} }\n',
    }, { exports: hostExports }),
    pkg('@deepseek-ai/dsh-agent', {
      'lib/index.js': 'export { AgentRegistry };\nclass AgentRegistry { constructor(ctx) { super(ctx, "agents"); } }\nconst event = "agent/created";\n',
      'src/runtime-types.ts': 'interface Agent { followup(message: UserMessage): void }\n',
    }, { exports: hostExports }),
    pkg('@deepseek-ai/dsh-session', {
      'lib/index.js': 'export { SessionStore };\n',
      'src/index.ts': "interface Events { 'session/event'(this: Scoped<Session>, session: Session, event: SessionEvent): void }\n",
    }, { exports: hostExports }),
    pkg('@deepseek-ai/dsh-working-directory', {
      'lib/index.js': 'export { WorkingDirectoryService };\nclass WorkingDirectoryService { constructor(ctx) { super(ctx, "workingDirectory"); } get(session) {} }\n',
    }, { exports: hostExports }),
    pkg('@deepseek-ai/dsh-goal', {
      'lib/index.js': 'export { GoalService };\nclass GoalService { constructor(ctx) { super(ctx, "goals"); } }\n',
    }, { exports: hostExports }),
    pkg('@deepseek-ai/dsh-system-prompt', {
      'lib/index.js': 'export { SystemPrompt };\nclass SystemPrompt { constructor(ctx) { super(ctx, "systemPrompt"); } }\n',
    }, { exports: hostExports }),
    pkg('@deepseek-ai/dsh-agent-team', {
      'lib/index.js': 'export { TeamService };\nclass TeamService { constructor(ctx) { super(ctx, "agentTeams"); } }\n',
    }, { exports: hostExports }),
    pkg('@deepseek-ai/dsh-experimental-worktree', {
      'lib/index.js': 'export { WorktreeService };\nclass WorktreeService { constructor(ctx) { super(ctx, "worktrees"); } }\n',
    }, { exports: hostExports }),
    pkg('@deepseek-ai/dsh-storage-domain', {
      'lib/index.js': 'export function apply(ctx) { ctx.provide("storageDomain", {}); }\n',
    }, { exports: hostExports }),
    pkg('@deepseek-ai/dsh-agent-default-model', {
      'lib/index.js': 'export class AgentDefaultModelConfig { constructor(ownerContext) { super(ownerContext, "agentDefaultModel"); } }\n',
    }, { exports: hostExports }),
    pkg('@deepseek-ai/dsh-jobs', {
      'lib/index.js': 'export { JobRegistry };\nclass JobRegistry { constructor(ctx) { super(ctx, "jobs"); } }\n',
    }, { exports: hostExports }),
  ];
}

function findPackage(packages, name) {
  const found = packages.find((entry) => entry.name === name);
  assert.ok(found, `fixture package missing: ${name}`);
  return found;
}

function createDshRoot(parent, options = {}) {
  const version = options.version ?? '0.4.0-rc.2';
  const root = mkdtempSync(join(parent, 'dsh-root-'));
  const runtimeDir = join(root, 'dsh');
  const packages = fixturePackages(version);
  if (typeof options.mutate === 'function') options.mutate(packages);
  mkdirSync(join(runtimeDir, 'node_modules', '@deepseek-ai'), { recursive: true });
  writeFileSync(join(runtimeDir, 'package.json'), `${JSON.stringify({
    name: '@deepseek-ai/dsh-desktop-runtime',
    private: true,
    version,
    type: 'module',
    dependencies: { '@deepseek-ai/cordis': CORDIS_VERSION, '@deepseek-ai/dsh': version },
  }, null, 2)}\n`);
  for (const entry of packages) {
    const dir = join(runtimeDir, 'node_modules', ...entry.name.split('/'));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'package.json'), `${JSON.stringify(entry.packageJson, null, 2)}\n`);
    for (const [relativePath, content] of Object.entries(entry.files)) {
      const file = join(dir, relativePath);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, content);
    }
  }
  return root;
}

function createPluginRoot(parent, options = {}) {
  const root = mkdtempSync(join(parent, 'plugin-root-'));
  cpSync(join(REPO_ROOT, 'src'), join(root, 'src'), { recursive: true });
  cpSync(join(REPO_ROOT, 'cordis.patch.yml'), join(root, 'cordis.patch.yml'));
  const manifest = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'));
  if (typeof options.mutateManifest === 'function') options.mutateManifest(manifest);
  writeFileSync(join(root, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  if (typeof options.addFile === 'function') options.addFile(root);
  return root;
}

function runCli(args, env = {}) {
  const childEnv = { ...process.env };
  delete childEnv.DSH_ROOT;
  delete childEnv.DSH_CLI;
  delete childEnv.DSH_VERSION;
  delete childEnv.DSH_INSTALL_DIR;
  delete childEnv.DSH_NODE_EXECUTABLE;
  Object.assign(childEnv, env);
  return spawnSync(process.execPath, [CLI, ...args], { cwd: REPO_ROOT, encoding: 'utf8', env: childEnv });
}

function findSite(report, id) {
  const site = report.sites.find((entry) => entry.id === id);
  assert.ok(site, `site result missing: ${id}`);
  return site;
}

test('engines.dsh bounded range compares prerelease identifiers correctly', () => {
  const range = '>=0.4.0-rc.1 <0.4.1';
  assert.equal(rangeSatisfies('0.4.0-rc.2', range), true);
  assert.equal(rangeSatisfies('0.4.0-rc.1', range), true);
  assert.equal(rangeSatisfies('0.4.0-rc.0', range), false);
  assert.equal(rangeSatisfies('0.4.0-beta.11', range), false);
  assert.equal(rangeSatisfies('0.4.0', range), true);
  assert.equal(rangeSatisfies('0.4.1-rc.1', range), true);
  assert.equal(rangeSatisfies('0.4.1-rc.1', range, { includePrerelease: false }), false);
  assert.equal(rangeSatisfies('0.4.1', range), false);
  assert.equal(rangeSatisfies('0.5.0', range), false);
  assert.equal(rangeSatisfies('0.4.0-rc.2+build.9', range), true);
  assert.equal(rangeSatisfies('0.4.0-rc.2', '0.4.0-rc.2'), true);
  assert.equal(compareVersions('0.4.0-rc.2', '0.4.0-rc.10'), -1);
  assert.equal(compareVersions('0.4.0-rc.2+build.1', '0.4.0-rc.2'), 0);
  assert.equal(compareVersions('0.4.0', '0.4.0-rc.2'), 1);
  assert.deepEqual(parseVersion('v0.4.0-rc.2').prerelease, ['rc', 2]);
});

test('unsupported range syntax fails closed', () => {
  assert.throws(() => rangeSatisfies('0.4.0-rc.2', '^0.4.0'), RangeSyntaxError);
  assert.throws(() => rangeSatisfies('0.4.0-rc.2', '~0.4.0'), RangeSyntaxError);
  assert.throws(() => rangeSatisfies('0.4.0-rc.2', '>=0.4.0-rc.1 || >=0.5.0'), RangeSyntaxError);
  assert.throws(() => rangeSatisfies('0.4.0-rc.2', '>=0.4.0-rc.1, <0.4.1'), RangeSyntaxError);
  assert.throws(() => rangeSatisfies('0.4.0-rc.2', '0.4.x'), RangeSyntaxError);
  assert.throws(() => rangeSatisfies('0.4.0-rc.2', ''), RangeSyntaxError);
  assert.throws(() => parseVersion('0.4'), SemVerError);
  assert.throws(() => parseVersion('0.4.0-01'), SemVerError);
});

test('clean synthetic DSH install passes every site and coverage guard', (t) => {
  const temp = makeTemp(t);
  const dshRoot = createDshRoot(temp);
  const report = runDshCompatCheck({ dshRoot, pluginRoot: REPO_ROOT, env: {} });
  assert.equal(report.exitCode, 0);
  assert.equal(report.ok, true);
  assert.equal(report.dsh.version, '0.4.0-rc.2');
  assert.equal(report.dsh.installedVersion, '0.4.0-rc.2');
  assert.equal(report.dsh.versionSource, 'runtime-manifest');
  assert.equal(report.dsh.layout, 'directory');
  assert.equal(report.coverage.ok, true);
  assert.ok(report.coverage.total >= 50);
  assert.equal(report.summary.requiredFailed, 0);
  assert.equal(report.summary.informationalFailed, 0);
  assert.ok(report.sites.every((site) => site.status === 'pass'));
  for (const id of ['package-engines-dsh', 'manifest-bundle-patch', 'manifest-client-platform', 'client-module-loader-registration', 'host-web-server-routes']) {
    assert.equal(findSite(report, id).status, 'pass');
  }
  const cli = runCli(['--dsh-root', dshRoot, '--json']);
  assert.equal(cli.status, 0, cli.stderr);
  const parsed = JSON.parse(cli.stdout);
  assert.equal(parsed.exitCode, 0);
  assert.equal(parsed.sites.length, report.sites.length);
  assert.match(cli.stdout, /"id": "package-engines-dsh"/);
});

test('incompatible manifest version exits 1 with the engines site failing', (t) => {
  const temp = makeTemp(t);
  const dshRoot = createDshRoot(temp, { version: '0.4.1' });
  const cli = runCli(['--dsh-root', dshRoot, '--json']);
  assert.equal(cli.status, 1, cli.stderr);
  const report = JSON.parse(cli.stdout);
  assert.equal(report.exitCode, 1);
  const engines = findSite(report, 'package-engines-dsh');
  assert.equal(engines.status, 'fail');
  assert.match(engines.message, /0\.4\.1/);
  assert.match(engines.message, /does not satisfy/);
  assert.equal(report.summary.requiredFailed, 1);
  assert.equal(report.coverage.ok, true);
});

test('--dsh-version and DSH_VERSION override only the engines evaluation', (t) => {
  const temp = makeTemp(t);
  const dshRoot = createDshRoot(temp);
  const direct = runDshCompatCheck({ dshRoot, pluginRoot: REPO_ROOT, dshVersion: '0.4.1', env: {} });
  assert.equal(direct.exitCode, 1);
  assert.equal(direct.dsh.version, '0.4.1');
  assert.equal(direct.dsh.installedVersion, '0.4.0-rc.2');
  assert.equal(direct.dsh.versionSource, 'override');
  assert.equal(findSite(direct, 'package-engines-dsh').status, 'fail');
  assert.equal(direct.summary.requiredFailed, 1);
  const viaEnv = runCli(['--dsh-root', dshRoot, '--json'], { DSH_VERSION: '0.4.1' });
  assert.equal(viaEnv.status, 1, viaEnv.stderr);
  const report = JSON.parse(viaEnv.stdout);
  assert.equal(report.dsh.version, '0.4.1');
  assert.equal(report.dsh.installedVersion, '0.4.0-rc.2');
  assert.equal(report.dsh.versionSource, 'override');
  assert.equal(findSite(report, 'package-engines-dsh').status, 'fail');
});

test('missing runtime export exits 1 and names the missing export', (t) => {
  const temp = makeTemp(t);
  const dshRoot = createDshRoot(temp, {
    mutate(packages) {
      findPackage(packages, '@deepseek-ai/dsh-app-boot').files['lib/index.js'] = 'export { evaluatePluginCompatibility, bundlePatchFiles };\n';
    },
  });
  const cli = runCli(['--dsh-root', dshRoot, '--json']);
  assert.equal(cli.status, 1, cli.stderr);
  const report = JSON.parse(cli.stdout);
  assert.equal(report.exitCode, 1);
  const site = findSite(report, 'manifest-bundle-patch');
  assert.equal(site.status, 'fail');
  assert.match(site.message, /readBundlePatches/);
  assert.ok(site.checks.some((entry) => !entry.ok && /readBundlePatches/.test(entry.detail)));
  assert.equal(findSite(report, 'package-engines-dsh').status, 'pass');
});

test('missing runtime marker exits 1 and names the package file marker', (t) => {
  const temp = makeTemp(t);
  const dshRoot = createDshRoot(temp, {
    mutate(packages) {
      findPackage(packages, '@deepseek-ai/dsh-tools').files['lib/index.js'] = 'export { ToolsService };\nclass ToolsService { constructor(ctx) { super(ctx, "tools"); } assertToolDefinition(tool) {} register(tool) {} }\n';
    },
  });
  const report = runDshCompatCheck({ dshRoot, pluginRoot: REPO_ROOT, env: {} });
  assert.equal(report.exitCode, 1);
  assert.equal(findSite(report, 'host-tools-register').status, 'pass');
  const guard = findSite(report, 'host-tools-guard');
  assert.equal(guard.status, 'fail');
  assert.match(guard.message, /guard\(guard\)/);
  assert.match(guard.message, /checkGuards\(exec/);
});

test('missing client slot declaration exits 1', (t) => {
  const temp = makeTemp(t);
  const dshRoot = createDshRoot(temp, {
    mutate(packages) {
      findPackage(packages, '@deepseek-ai/dsh-client-ui-chat').files['lib/client.js'] = 'const slot = "some-other-slot";\n';
    },
  });
  const report = runDshCompatCheck({ dshRoot, pluginRoot: REPO_ROOT, env: {} });
  assert.equal(report.exitCode, 1);
  const site = findSite(report, 'client-slot-conversation-commandview');
  assert.equal(site.status, 'fail');
  assert.match(site.message, /conversation\.chat\.commandview/);
});

test('missing plugin config exits 1 without hiding the failed site', (t) => {
  const temp = makeTemp(t);
  const dshRoot = createDshRoot(temp);
  const pluginRoot = createPluginRoot(temp, {
    mutateManifest(manifest) {
      delete manifest.dsh.bundle.patch;
      delete manifest.dsh.bundle;
    },
  });
  const cli = runCli(['--dsh-root', dshRoot, '--plugin-root', pluginRoot, '--json']);
  assert.equal(cli.status, 1, cli.stderr);
  const report = JSON.parse(cli.stdout);
  const site = findSite(report, 'manifest-bundle-patch');
  assert.equal(site.status, 'fail');
  assert.match(site.message, /dsh\.bundle\.patch/);
  assert.equal(report.coverage.ok, true);

  const missingTargetRoot = createPluginRoot(temp);
  rmSync(join(missingTargetRoot, 'cordis.patch.yml'));
  const targetReport = runDshCompatCheck({ dshRoot, pluginRoot: missingTargetRoot, env: {} });
  assert.equal(targetReport.exitCode, 1);
  assert.equal(findSite(targetReport, 'manifest-bundle-patch').status, 'fail');
  assert.match(findSite(targetReport, 'manifest-bundle-patch').message, /cordis\.patch\.yml/);
});

test('unreadable or unrecognized DSH install exits 2', (t) => {
  const temp = makeTemp(t);
  const missing = join(temp, 'no-such-dsh-root');
  assert.equal(existsSync(missing), false);
  const cli = runCli(['--dsh-root', missing, '--json']);
  assert.equal(cli.status, 2, cli.stderr);
  const report = JSON.parse(cli.stdout);
  assert.equal(report.ok, false);
  assert.equal(report.exitCode, 2);
  assert.equal(report.error.code, 'environment');
  assert.match(report.error.message, /not found/);
  assert.match(cli.stderr, /dsh-compat:/);
  assert.throws(() => runDshCompatCheck({ dshRoot: missing, pluginRoot: REPO_ROOT, env: {} }), (error) => error.exitCode === 2);

  const empty = mkdtempSync(join(temp, 'not-dsh-'));
  const emptyCli = runCli(['--dsh-root', empty]);
  assert.equal(emptyCli.status, 2, emptyCli.stdout + emptyCli.stderr);
  assert.match(emptyCli.stderr, /no DSH runtime manifest/);

  const broken = mkdtempSync(join(temp, 'broken-dsh-'));
  const brokenRuntime = join(broken, 'dsh');
  mkdirSync(brokenRuntime, { recursive: true });
  writeFileSync(join(brokenRuntime, 'package.json'), '{ not json');
  const brokenCli = runCli(['--dsh-root', broken]);
  assert.equal(brokenCli.status, 2, brokenCli.stdout + brokenCli.stderr);
  assert.match(brokenCli.stderr, /not valid JSON|runtime manifest/);
});

test('unknown DSH-facing source use fails coverage while all sites still pass', (t) => {
  const temp = makeTemp(t);
  const dshRoot = createDshRoot(temp);
  const pluginRoot = createPluginRoot(temp, {
    addFile(root) {
      mkdirSync(join(root, 'src', 'host'), { recursive: true });
      writeFileSync(join(root, 'src', 'host', 'future-use.js'), [
        "import { futureThing } from '@deepseek-ai/dsh-future-api';",
        'export function useFuture(ctx, target) {',
        "  ctx.on('future/event', () => {});",
        "  ctx.inject(['futureService'], () => {});",
        '  window.__DSH_BOOT__ = target;',
        '  return futureThing(target);',
        '}',
        '',
      ].join('\n'));
    },
  });
  const cli = runCli(['--dsh-root', dshRoot, '--plugin-root', pluginRoot, '--json']);
  assert.equal(cli.status, 1, cli.stderr);
  const report = JSON.parse(cli.stdout);
  assert.equal(report.exitCode, 1);
  assert.equal(report.coverage.ok, false);
  const tokens = report.coverage.unknown.map((entry) => entry.token);
  assert.ok(tokens.includes('import:@deepseek-ai/dsh-future-api'), tokens.join(', '));
  assert.ok(tokens.includes('event:future/event'), tokens.join(', '));
  assert.ok(tokens.includes('service:futureService'), tokens.join(', '));
  assert.ok(tokens.includes('global:__DSH_BOOT__'), tokens.join(', '));
  assert.ok(report.coverage.unknown.every((entry) => entry.file === 'src/host/future-use.js' && entry.line > 0));
  assert.equal(report.summary.requiredFailed, 0);
  assert.ok(report.sites.every((site) => site.status === 'pass'));
});

test('informational site failures are reported but do not change the exit code', (t) => {
  const temp = makeTemp(t);
  const dshRoot = createDshRoot(temp, {
    mutate(packages) {
      findPackage(packages, '@deepseek-ai/dsh-client-ui-layout').files['lib/client.js'] = 'const slots = { "main": { kind: `keyed` } };\nconst layout = { selectPanel(id) {} };\n';
    },
  });
  const report = runDshCompatCheck({ dshRoot, pluginRoot: REPO_ROOT, env: {} });
  assert.equal(report.exitCode, 0);
  assert.equal(report.summary.requiredFailed, 0);
  assert.equal(report.summary.informationalFailed, 1);
  assert.equal(findSite(report, 'client-layout-service').status, 'fail');
  assert.equal(findSite(report, 'client-slot-main').status, 'pass');
});

test('rejects a non-string engines.dsh range and an unsupported declared range', (t) => {
  const temp = makeTemp(t);
  const dshRoot = createDshRoot(temp);
  const numericRangeRoot = createPluginRoot(temp, {
    mutateManifest(manifest) { manifest.engines.dsh = 1; },
  });
  const numeric = runDshCompatCheck({ dshRoot, pluginRoot: numericRangeRoot, env: {} });
  assert.equal(numeric.exitCode, 1);
  assert.equal(findSite(numeric, 'package-engines-dsh').status, 'fail');
  assert.match(findSite(numeric, 'package-engines-dsh').message, /missing or not a string/);

  const unsupportedRoot = createPluginRoot(temp, {
    mutateManifest(manifest) { manifest.engines.dsh = '^0.4.0'; },
  });
  const unsupported = runDshCompatCheck({ dshRoot, pluginRoot: unsupportedRoot, env: {} });
  assert.equal(unsupported.exitCode, 1);
  const engines = findSite(unsupported, 'package-engines-dsh');
  assert.equal(engines.status, 'fail');
  assert.match(engines.message, /unsupported range syntax|unsupported range comparator/);
});
