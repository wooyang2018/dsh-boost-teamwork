#!/usr/bin/env node
// Static DSH compatibility site check for dsh-boost-teamwork.
//
// Interface:
//   node tools/checks/check-dsh-compat.mjs [options]
//   --dsh-root <path>     DSH install root, resources dir, app.asar, or extracted dsh/ directory.
//                         Also accepted: DSH_ROOT, DSH_CLI, DSH_INSTALL_DIR, DSH_NODE_EXECUTABLE, or dsh on PATH.
//   --dsh-cli <path>      Path to a dsh executable/script; the install root is derived from it.
//   --dsh-version <ver>   Override the runtime version used for engines.dsh evaluation (test injection).
//                         Also accepted: DSH_VERSION. Package manifests still report the real installed version.
//   --plugin-root <path>  Plugin root to check (defaults to this repository root).
//   --sites <path>        Site table JSON (defaults to tools/compat/dsh-sites.json).
//   --json                Print one machine-readable JSON report on stdout.
//   --help                Print usage.
//
// Exit codes: 0 all required sites pass and coverage is complete; 1 a required site
// failed or a discovered DSH-facing use is absent from the site table; 2 environment,
// site-table or plugin-manifest is invalid/unreadable. Informational site failures are
// reported but do not change the exit code. DSH source is never executed; only package
// metadata and installed bundle/declaration text are read. This check covers one
// installed DSH version and does not certify the whole declared engines range or runtime
// behavior in a browser.
import { readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, stringArg } from '../lib/args.mjs';
import { isMain } from '../lib/entry.mjs';
import { collectCoverage } from '../compat/coverage.mjs';
import { CompatEnvironmentError, openDshInstall } from '../compat/dsh-install.mjs';
import { compareVersions, parseVersion, rangeSatisfies, SemVerError } from '../compat/semver.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_PLUGIN_ROOT = resolve(HERE, '..', '..');
const DEFAULT_SITES_PATH = resolve(HERE, '..', 'compat', 'dsh-sites.json');

const HELP = [
  'Usage: node tools/checks/check-dsh-compat.mjs [--dsh-root <path>] [--dsh-cli <path>]',
  '       [--dsh-version <version>] [--plugin-root <path>] [--sites <path>] [--json] [--help]',
  '',
  'Checks the plugin DSH-facing use sites against one installed DSH without executing DSH code.',
  'DSH discovery: --dsh-root, DSH_ROOT, --dsh-cli/DSH_CLI, DSH_INSTALL_DIR, DSH_NODE_EXECUTABLE, or dsh on PATH.',
  'Exit codes: 0 verified, 1 required site/coverage failure, 2 invalid environment or inputs.',
  '',
].join('\n');

function environmentError(message) {
  return new CompatEnvironmentError(message);
}

function loadSiteTable(sitesPath = DEFAULT_SITES_PATH) {
  let raw;
  try {
    raw = readFileSync(sitesPath, 'utf8');
  } catch (error) {
    throw environmentError(`cannot read site table ${sitesPath}: ${error.message}`);
  }
  let table;
  try {
    table = JSON.parse(raw);
  } catch (error) {
    throw environmentError(`site table is not valid JSON: ${sitesPath}: ${error.message}`);
  }
  if (!table || typeof table !== 'object' || !Array.isArray(table.sites) || table.sites.length === 0) {
    throw environmentError(`site table has no sites array: ${sitesPath}`);
  }
  const seen = new Set();
  for (const site of table.sites) {
    if (!site || typeof site !== 'object') throw environmentError(`site table contains a non-object entry: ${sitesPath}`);
    if (typeof site.id !== 'string' || site.id === '') throw environmentError(`site table entry has no id: ${sitesPath}`);
    if (seen.has(site.id)) throw environmentError(`site table has duplicate id ${site.id}: ${sitesPath}`);
    seen.add(site.id);
    if (site.severity !== 'required' && site.severity !== 'informational') {
      throw environmentError(`site ${site.id} has invalid severity ${JSON.stringify(site.severity)}`);
    }
    if (!site.use || typeof site.use !== 'object') throw environmentError(`site ${site.id} has no use declaration`);
    if (!site.contract || typeof site.contract !== 'object') throw environmentError(`site ${site.id} has no contract declaration`);
    if (!site.probe || typeof site.probe !== 'object' || typeof site.probe.kind !== 'string') {
      throw environmentError(`site ${site.id} has no probe`);
    }
    if (!Array.isArray(site.covers) || site.covers.some((token) => typeof token !== 'string')) {
      throw environmentError(`site ${site.id} has no covers token list`);
    }
    if (typeof site.proves !== 'string' || typeof site.doesNotProve !== 'string') {
      throw environmentError(`site ${site.id} must state proves and doesNotProve`);
    }
  }
  return table.sites;
}

function readPluginManifest(pluginRoot) {
  const manifestPath = join(pluginRoot, 'package.json');
  let raw;
  try {
    raw = readFileSync(manifestPath, 'utf8');
  } catch (error) {
    throw environmentError(`cannot read plugin manifest ${manifestPath}: ${error.message}`);
  }
  let manifest;
  try {
    manifest = JSON.parse(raw);
  } catch (error) {
    throw environmentError(`plugin manifest is not valid JSON: ${manifestPath}: ${error.message}`);
  }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw environmentError(`plugin manifest is not an object: ${manifestPath}`);
  }
  return manifest;
}

function isFile(path) {
  try { return statSync(path).isFile(); } catch { return false; }
}

function getOwnPath(object, field) {
  let current = object;
  for (const key of String(field).split('.')) {
    if (current === null || typeof current !== 'object' || !Object.hasOwn(current, key)) return { found: false };
    current = current[key];
  }
  return { found: true, value: current };
}

function resolveInside(root, relativePath, label) {
  if (typeof relativePath !== 'string' || relativePath === '') return { error: `${label} must be a non-empty path` };
  if (isAbsolute(relativePath)) return { error: `${label} must be relative: ${relativePath}` };
  const resolved = resolve(root, relativePath);
  const rel = relative(root, resolved);
  if (rel.startsWith('..') || isAbsolute(rel)) return { error: `${label} escapes the plugin root: ${relativePath}` };
  return { path: resolved };
}

function check(ok, detail) {
  return { ok: !!ok, detail };
}

function result(checks, passMessage) {
  const failed = checks.filter((item) => !item.ok);
  return {
    ok: failed.length === 0,
    checks,
    message: failed.length === 0 ? passMessage : failed.map((item) => item.detail).join('; '),
  };
}

function pickExportTarget(value) {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object') {
    for (const condition of ['default', 'import', 'node', 'require']) {
      if (typeof value[condition] === 'string') return value[condition];
    }
    for (const nested of Object.values(value)) {
      const target = pickExportTarget(nested);
      if (target !== undefined) return target;
    }
  }
  return undefined;
}

function exportTarget(packageJson, key) {
  const exportsField = packageJson.exports;
  if (typeof exportsField === 'string') return key === '.' ? exportsField : undefined;
  if (exportsField && typeof exportsField === 'object') {
    if (Object.hasOwn(exportsField, key)) return pickExportTarget(exportsField[key]);
    const hasSubpaths = Object.keys(exportsField).some((entry) => entry.startsWith('.'));
    if (!hasSubpaths && key === '.') return pickExportTarget(exportsField);
  }
  if (key === '.') return typeof packageJson.main === 'string' ? packageJson.main : 'index.js';
  return undefined;
}

function normalizePackageTarget(target) {
  if (typeof target !== 'string' || target === '' || isAbsolute(target)) return undefined;
  const normalized = target.replace(/^\.\//, '');
  if (normalized.split('/').includes('..')) return undefined;
  return normalized;
}

function exportedNames(source) {
  const names = new Set();
  for (const match of source.matchAll(/export\s*\{([^}]*)\}/g)) {
    for (const part of match[1].split(',')) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const alias = /\bas\s+([A-Za-z_$][\w$]*)$/.exec(trimmed);
      names.add(alias ? alias[1] : trimmed);
    }
  }
  for (const match of source.matchAll(/export\s+(?:async\s+)?(?:function|class|const|let|var)\s+([A-Za-z_$][\w$]*)/g)) {
    names.add(match[1]);
  }
  if (/export\s+default\b/.test(source)) names.add('default');
  return names;
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function probeEngineRange(probe, ctx) {
  const field = getOwnPath(ctx.manifest, probe.field);
  if (!field.found || typeof field.value !== 'string' || field.value.trim() === '') {
    return result([check(false, `plugin manifest ${probe.field} is missing or not a string`)], '');
  }
  const version = ctx.dsh.version;
  try {
    const ok = rangeSatisfies(version, field.value, { includePrerelease: probe.includePrerelease !== false });
    return result(
      [check(ok, ok
        ? `installed DSH ${version} satisfies ${JSON.stringify(field.value)}`
        : `installed DSH ${version} does not satisfy ${JSON.stringify(field.value)}`)],
      `installed DSH ${version} satisfies ${JSON.stringify(field.value)}`,
    );
  } catch (error) {
    if (error instanceof SemVerError) {
      return result([check(false, `cannot evaluate ${probe.field} ${JSON.stringify(field.value)} against ${version}: ${error.message}`)], '');
    }
    throw error;
  }
}

function probeManifestField(probe, ctx) {
  const field = getOwnPath(ctx.manifest, probe.field);
  if (!field.found) {
    if (probe.optional === true) return result([check(true, `${probe.field} is absent (allowed)`)], `${probe.field} is absent (allowed)`);
    return result([check(false, `plugin manifest ${probe.field} is missing`)], '');
  }
  const value = field.value;
  const checks = [];
  if (Object.hasOwn(probe, 'equals')) checks.push(check(value === probe.equals, `${probe.field} is ${JSON.stringify(value)}${value === probe.equals ? '' : `, expected ${JSON.stringify(probe.equals)}`}`));
  if (probe.type === 'boolean') checks.push(check(typeof value === 'boolean', `${probe.field} must be a boolean, received ${typeof value}`));
  if (probe.type === 'string') checks.push(check(typeof value === 'string' && value !== '', `${probe.field} must be a non-empty string, received ${JSON.stringify(value)}`));
  if (probe.type === 'string-array') {
    const ok = Array.isArray(value) && value.every((entry) => typeof entry === 'string');
    checks.push(check(ok, `${probe.field} must be an array of strings, received ${JSON.stringify(value)}`));
  }
  if (Array.isArray(probe.oneOf)) checks.push(check(probe.oneOf.includes(value), `${probe.field} must be one of ${JSON.stringify(probe.oneOf)}, received ${JSON.stringify(value)}`));
  if (checks.length === 0) checks.push(check(true, `${probe.field} is present`));
  return result(checks, `${probe.field} = ${JSON.stringify(value)}`);
}

function probePluginPatch(probe, ctx) {
  const field = getOwnPath(ctx.manifest, probe.field);
  if (!field.found) return result([check(false, `plugin manifest ${probe.field} is missing`)], '');
  const raw = field.value;
  const paths = typeof raw === 'string' ? [raw] : Array.isArray(raw) ? raw : [];
  if (paths.length === 0 || paths.some((entry) => typeof entry !== 'string' || entry === '')) {
    return result([check(false, `plugin manifest ${probe.field} must be a file path or a list of file paths`)], '');
  }
  const checks = [];
  for (const entry of paths) {
    const resolved = resolveInside(ctx.pluginRoot, entry, probe.field);
    if (resolved.error) {
      checks.push(check(false, resolved.error));
      continue;
    }
    if (!isFile(resolved.path)) {
      checks.push(check(false, `patch target is missing: ${entry}`));
      continue;
    }
    const text = readFileSync(resolved.path, 'utf8');
    checks.push(check(text.trim() !== '', `patch target is empty: ${entry}`));
    for (const needle of probe.mustContain ?? []) {
      checks.push(check(text.includes(needle), `patch target ${entry} does not contain ${JSON.stringify(needle)}`));
    }
  }
  return result(checks, `${probe.field} target(s) exist, are non-empty and contain ${JSON.stringify(probe.mustContain ?? [])}`);
}

function probePluginExports(probe, ctx) {
  const exportsField = ctx.manifest.exports;
  if (!exportsField || typeof exportsField !== 'object') {
    return result([check(false, 'plugin manifest exports is missing or not an object')], '');
  }
  const checks = [];
  for (const expected of probe.expected ?? []) {
    const raw = exportsField[expected.exportKey];
    if (typeof raw !== 'string') {
      checks.push(check(false, `plugin manifest exports[${JSON.stringify(expected.exportKey)}] is missing or not a string`));
      continue;
    }
    const resolved = resolveInside(ctx.pluginRoot, raw, `exports[${JSON.stringify(expected.exportKey)}]`);
    if (resolved.error) {
      checks.push(check(false, resolved.error));
      continue;
    }
    if (!isFile(resolved.path)) {
      checks.push(check(false, `export target is missing for ${expected.exportKey}: ${raw}`));
      continue;
    }
    const text = readFileSync(resolved.path, 'utf8');
    const missing = (expected.contains ?? []).filter((needle) => !text.includes(needle));
    checks.push(check(missing.length === 0, `export ${expected.exportKey} (${raw}) is missing markers: ${JSON.stringify(missing)}`));
  }
  return result(checks, `export entries resolve inside the plugin root: ${(probe.expected ?? []).map((entry) => entry.exportKey).join(', ')}`);
}

function probePluginSource(probe, ctx) {
  const checks = [];
  for (const entry of probe.files ?? []) {
    const resolved = resolveInside(ctx.pluginRoot, entry.file, 'plugin source');
    if (resolved.error) {
      checks.push(check(false, resolved.error));
      continue;
    }
    if (!isFile(resolved.path)) {
      checks.push(check(false, `plugin source file is missing: ${entry.file}`));
      continue;
    }
    const text = readFileSync(resolved.path, 'utf8');
    const missing = [];
    for (const needle of entry.contains ?? []) if (!text.includes(needle)) missing.push(needle);
    for (const pattern of entry.patterns ?? []) {
      let regex;
      try {
        regex = new RegExp(pattern);
      } catch (error) {
        missing.push(`invalid pattern ${pattern}: ${error.message}`);
        continue;
      }
      if (!regex.test(text)) missing.push(`/${pattern}/`);
    }
    checks.push(check(missing.length === 0, `${entry.file} is missing expected use-site markers: ${JSON.stringify(missing)}`));
  }
  if (checks.length === 0) checks.push(check(false, 'plugin-source probe lists no files'));
  return result(checks, `plugin use-site markers present in ${(probe.files ?? []).map((entry) => entry.file).join(', ')}`);
}

function versionExpected(probe, ctx) {
  if (probe.version === 'runtime') return { expected: ctx.dsh.installedVersion, source: 'runtime version' };
  if (typeof probe.versionFromRuntimeDependency === 'string') {
    const expected = ctx.dsh.runtimeDependency(probe.versionFromRuntimeDependency);
    return expected === undefined
      ? { error: `runtime manifest declares no dependency ${probe.versionFromRuntimeDependency}` }
      : { expected, source: `runtime dependency ${probe.versionFromRuntimeDependency}` };
  }
  if (typeof probe.version === 'string') return { expected: probe.version, source: 'declared site version' };
  return { expected: undefined, source: '' };
}

function comparePackageVersion(packageVersion, expected) {
  try {
    if (parseVersion(expected) !== undefined) {
      try {
        return compareVersions(packageVersion, expected) === 0;
      } catch {
        return false;
      }
    }
  } catch { /* expected may be a range */ }
  try {
    return rangeSatisfies(packageVersion, expected, { includePrerelease: true });
  } catch {
    return false;
  }
}

function probeRuntimePackage(probe, ctx) {
  const name = probe.package;
  const packageJson = ctx.dsh.readPackageJson(name);
  if (packageJson === undefined) {
    return result([check(false, `package ${name} is not installed in the DSH runtime`)], '');
  }
  const checks = [];
  if (packageJson.name !== name) checks.push(check(false, `package ${name} manifest name is ${JSON.stringify(packageJson.name)}`));
  const wanted = versionExpected(probe, ctx);
  if (wanted.error !== undefined) {
    checks.push(check(false, wanted.error));
  } else if (wanted.expected !== undefined) {
    const ok = typeof packageJson.version === 'string' && comparePackageVersion(packageJson.version, wanted.expected);
    checks.push(check(ok, `package ${name} version is ${JSON.stringify(packageJson.version)}, expected ${JSON.stringify(wanted.expected)} (${wanted.source})`));
  }
  for (const key of probe.exports ?? []) {
    const target = exportTarget(packageJson, key);
    const normalized = normalizePackageTarget(target);
    if (normalized === undefined) {
      checks.push(check(false, `package ${name} has no usable export ${JSON.stringify(key)}`));
      continue;
    }
    const present = ctx.dsh.readPackageFile(name, normalized) !== undefined;
    checks.push(check(present, `package ${name} export ${JSON.stringify(key)} target ${target} is missing`));
  }
  for (const marker of probe.markers ?? []) {
    const text = ctx.dsh.readPackageFile(name, marker.file);
    if (text === undefined) {
      checks.push(check(false, `package ${name} file ${marker.file} is missing`));
      continue;
    }
    if (Object.hasOwn(marker, 'contains')) {
      checks.push(check(text.includes(marker.contains), `package ${name} ${marker.file} does not contain ${JSON.stringify(marker.contains)}`));
    }
    if (Object.hasOwn(marker, 'pattern')) {
      let regex;
      try {
        regex = new RegExp(marker.pattern);
      } catch (error) {
        checks.push(check(false, `package ${name} ${marker.file} marker pattern is invalid: ${error.message}`));
        continue;
      }
      checks.push(check(regex.test(text), `package ${name} ${marker.file} does not match /${marker.pattern}/`));
    }
  }
  return result(checks, `${name}@${packageJson.version} exports ${JSON.stringify(probe.exports ?? [])} and ${(probe.markers ?? []).length} marker(s) present`);
}

function probeRuntimeExport(probe, ctx) {
  const name = probe.package;
  const packageJson = ctx.dsh.readPackageJson(name);
  if (packageJson === undefined) return result([check(false, `package ${name} is not installed in the DSH runtime`)], '');
  const target = exportTarget(packageJson, probe.exportKey);
  const normalized = normalizePackageTarget(target);
  if (normalized === undefined) return result([check(false, `package ${name} has no export ${JSON.stringify(probe.exportKey)}`)], '');
  const text = ctx.dsh.readPackageFile(name, normalized);
  if (text === undefined) return result([check(false, `package ${name} export target ${target} is missing`)], '');
  const names = exportedNames(text);
  const checks = (probe.names ?? []).map((wanted) => check(names.has(wanted), `package ${name} export ${JSON.stringify(probe.exportKey)} is missing named export ${wanted}`));
  return result(checks, `${name} exports ${(probe.names ?? []).join(', ')}`);
}

function probeManifestPackageRows(probe, ctx) {
  const field = getOwnPath(ctx.manifest, probe.field);
  if (!field.found) return result([check(false, `plugin manifest ${probe.field} is missing`)], '');
  const rows = field.value;
  if (!Array.isArray(rows) || rows.length === 0 || rows.some((row) => typeof row !== 'string' || row === '')) {
    return result([check(false, `plugin manifest ${probe.field} must be a non-empty array of package names`)], '');
  }
  const checks = [];
  for (const name of rows) {
    const packageJson = ctx.dsh.readPackageJson(name);
    if (packageJson === undefined) {
      checks.push(check(false, `inject row ${name} is not installed in the DSH runtime`));
      continue;
    }
    if (probe.version === 'runtime') {
      checks.push(check(packageJson.version === ctx.dsh.installedVersion, `inject row ${name} version is ${JSON.stringify(packageJson.version)}, expected runtime version ${JSON.stringify(ctx.dsh.installedVersion)}`));
    }
    if (typeof probe.requireExport === 'string') {
      const target = exportTarget(packageJson, probe.requireExport);
      const normalized = normalizePackageTarget(target);
      if (normalized === undefined) {
        checks.push(check(false, `inject row ${name} has no usable export ${JSON.stringify(probe.requireExport)}`));
        continue;
      }
      checks.push(check(ctx.dsh.readPackageFile(name, normalized) !== undefined, `inject row ${name} export ${JSON.stringify(probe.requireExport)} target ${target} is missing`));
    }
  }
  return result(checks, `${rows.length} ${probe.field} row(s) installed with ${JSON.stringify(probe.requireExport)}`);
}

function probeServiceProviders(probe, ctx) {
  const checks = [];
  for (const entry of probe.services ?? []) {
    const service = entry.service;
    let providedBy;
    for (const candidate of entry.candidates ?? []) {
      const text = ctx.dsh.readPackageFile(candidate.package, candidate.file);
      if (text === undefined) continue;
      const quoted = `["'\`]`;
      const superRegex = new RegExp(`super\\([A-Za-z_$][\\w$]*,\\s*${quoted}${escapeRegExp(service)}${quoted}\\)`);
      const provideRegex = new RegExp(`provide\\(${quoted}${escapeRegExp(service)}${quoted}`);
      if (superRegex.test(text) || provideRegex.test(text)) {
        providedBy = candidate.package;
        break;
      }
    }
    checks.push(check(providedBy !== undefined, `service ${service} is not provided by ${(entry.candidates ?? []).map((candidate) => candidate.package).join(', ') || '(no candidate packages)'}`));
    if (providedBy !== undefined) checks[checks.length - 1].detail = `service ${service} provided by ${providedBy}`;
  }
  return result(checks, `${(probe.services ?? []).length} optional service(s) have a provider in the installed DSH`);
}

const PROBES = {
  'engine-range': probeEngineRange,
  'manifest-field': probeManifestField,
  'plugin-patch': probePluginPatch,
  'plugin-exports': probePluginExports,
  'plugin-source': probePluginSource,
  'runtime-package': probeRuntimePackage,
  'runtime-export': probeRuntimeExport,
  'manifest-package-rows': probeManifestPackageRows,
  'service-providers': probeServiceProviders,
};

function runProbe(probe, ctx) {
  if (probe.kind === 'all') {
    const subResults = (probe.probes ?? []).map((sub) => ({ sub, outcome: runProbe(sub, ctx) }));
    const checks = subResults.map(({ sub, outcome }) => check(outcome.ok, `${sub.kind}: ${outcome.message}`));
    return result(checks, `${subResults.filter(({ outcome }) => outcome.ok).length}/${subResults.length} probes passed`);
  }
  const handler = PROBES[probe.kind];
  if (handler === undefined) throw environmentError(`site probe kind is not supported: ${JSON.stringify(probe.kind)}`);
  return handler(probe, ctx);
}

function runSite(site, ctx) {
  let outcome;
  try {
    outcome = runProbe(site.probe, ctx);
  } catch (error) {
    if (error instanceof CompatEnvironmentError) throw error;
    outcome = result([check(false, `probe threw: ${error?.message || String(error)}`)], '');
  }
  return {
    id: site.id,
    severity: site.severity,
    group: site.group,
    status: outcome.ok ? 'pass' : 'fail',
    use: site.use,
    contract: site.contract,
    message: outcome.ok ? site.proves : outcome.message,
    proves: site.proves,
    doesNotProve: site.doesNotProve,
    checks: outcome.checks,
  };
}

/**
 * Run the compatibility check programmatically.
 * @param {{ pluginRoot?: string, dshRoot?: string, dshCli?: string, dshVersion?: string, sitesPath?: string, env?: NodeJS.ProcessEnv }} [options]
 */
export function runDshCompatCheck(options = {}) {
  const pluginRoot = resolve(options.pluginRoot ?? DEFAULT_PLUGIN_ROOT);
  const sites = loadSiteTable(options.sitesPath ?? DEFAULT_SITES_PATH);
  const manifest = readPluginManifest(pluginRoot);
  const coverage = collectCoverage({ pluginRoot, manifest, sites });
  const dsh = openDshInstall({
    dshRoot: options.dshRoot,
    dshCli: options.dshCli,
    dshVersion: options.dshVersion,
    env: options.env,
  });
  try {
    const ctx = { pluginRoot, manifest, dsh };
    const siteResults = sites.map((site) => runSite(site, ctx));
    const required = siteResults.filter((site) => site.severity === 'required');
    const informational = siteResults.filter((site) => site.severity === 'informational');
    const summary = {
      requiredTotal: required.length,
      requiredPassed: required.filter((site) => site.status === 'pass').length,
      requiredFailed: required.filter((site) => site.status === 'fail').length,
      informationalTotal: informational.length,
      informationalPassed: informational.filter((site) => site.status === 'pass').length,
      informationalFailed: informational.filter((site) => site.status === 'fail').length,
    };
    const exitCode = !coverage.ok || summary.requiredFailed > 0 ? 1 : 0;
    return {
      ok: exitCode === 0,
      exitCode,
      dsh: {
        root: dsh.root,
        layout: dsh.layout,
        version: dsh.version,
        installedVersion: dsh.installedVersion,
        versionSource: dsh.versionSource,
      },
      plugin: { root: pluginRoot },
      coverage: {
        ok: coverage.ok,
        total: coverage.total,
        unknown: coverage.unknown,
      },
      sites: siteResults,
      summary,
      note: 'Static check of one installed DSH version. It does not certify every version in the engines range and does not prove runtime or browser behavior.',
    };
  } finally {
    dsh.close();
  }
}

function formatHuman(report) {
  const lines = [];
  const override = report.dsh.versionSource === 'override'
    ? ` (version override; installed manifest reports ${report.dsh.installedVersion})`
    : '';
  lines.push(`DSH install: ${report.dsh.version}${override} [${report.dsh.layout}] ${report.dsh.root}`);
  lines.push(`Plugin root: ${report.plugin.root}`);
  for (const site of report.sites) {
    lines.push(`${site.status === 'pass' ? 'PASS' : 'FAIL'} ${site.severity} ${site.id} — ${site.message}`);
    if (site.status === 'fail') {
      for (const item of site.checks) {
        if (!item.ok) lines.push(`    - ${item.detail}`);
      }
    }
  }
  if (report.coverage.ok) {
    lines.push(`PASS coverage — ${report.coverage.total} discovered DSH-facing use token(s) are covered by the site table`);
  } else {
    lines.push(`FAIL required coverage — ${report.coverage.unknown.length} DSH-facing use(s) are absent from the site table:`);
    for (const entry of report.coverage.unknown) lines.push(`    - ${entry.token} (${entry.file}:${entry.line})`);
  }
  const s = report.summary;
  lines.push(`Summary: required ${s.requiredPassed}/${s.requiredTotal} passed, informational ${s.informationalPassed}/${s.informationalTotal} passed, coverage ${report.coverage.ok ? 'complete' : 'incomplete'}.`);
  lines.push(`Exit ${report.exitCode}. ${report.note}`);
  return `${lines.join('\n')}\n`;
}

/**
 * CLI entry.
 * @param {string[]} argv
 * @returns {number} process exit code
 */
export function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (args.help === true) {
    process.stdout.write(HELP);
    return 0;
  }
  const json = args.json === true;
  try {
    const report = runDshCompatCheck({
      pluginRoot: stringArg(args, 'plugin-root', undefined),
      dshRoot: stringArg(args, 'dsh-root', undefined),
      dshCli: stringArg(args, 'dsh-cli', undefined),
      dshVersion: stringArg(args, 'dsh-version', undefined),
      sitesPath: stringArg(args, 'sites', undefined),
    });
    process.stdout.write(json ? `${JSON.stringify(report, null, 2)}\n` : formatHuman(report));
    return report.exitCode;
  } catch (error) {
    const message = error?.message || String(error);
    if (json) {
      process.stdout.write(`${JSON.stringify({ ok: false, exitCode: 2, error: { code: 'environment', message } }, null, 2)}\n`);
    }
    process.stderr.write(`dsh-compat: ${message}\n`);
    return 2;
  }
}

if (isMain(import.meta.url)) {
  process.exitCode = main();
}
