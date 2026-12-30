#!/usr/bin/env node
// Acceptance runner: executes one explicit-check scenario, records redacted evidence,
// builds an evidence manifest and writes a validated verdict document.
//
// A run directory is always fresh: existing output directories are rejected and the
// verdict is written atomically without overwriting an existing file. The runner never
// turns scenario completion into a pass; only explicit checks can pass.
import {
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { isMain } from '../lib/entry.mjs';
import { repoRoot, readManifest } from '../lib/paths.mjs';
import { buildDshInvocation, resolveDshCli } from '../lib/dsh-resolve.mjs';
import { packFresh } from '../lib/pack.mjs';
import { verifyTarball } from '../pack/verify-pack.mjs';
import {
  deriveFinalVerdict,
  exitCodeFor,
  isJsonSafe,
  isPlainObject,
  isResultStatus,
  tallyChecks,
} from './lib/results.mjs';
import { MANIFEST_FILE_NAME, buildEvidenceManifest, sha256Hex } from './lib/evidence.mjs';
import { redactDeep, redactError, redactText } from './lib/redact.mjs';
import { MODEL_KINDS, VERDICT_LAYERS, VERDICT_SCHEMA_VERSION, validateVerdict } from './lib/verdict.mjs';

const DEFAULT_CLEANUP_TIMEOUT_MS = 30_000;
const MAX_CLEANUPS = 1000;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const GIT_COMMIT_PATTERN = /^[0-9a-f]{7,64}$/;
const DSH_VERSION_PATTERN = /\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/;
const MAX_EVIDENCE_NAME_LENGTH = 200;
const PATH_SEGMENT_LIMIT = 16;
const DELAYED_IMPORT_COUNTER = { value: 0 };

const MODEL_KINDS_BY_LAYER = Object.freeze({
  deterministic: Object.freeze(['none']),
  scripted: Object.freeze(['scripted']),
  real: Object.freeze(['none', 'real']),
});

const USAGE = [
  'Usage: node tools/acceptance/run.mjs --scenario <id> [options]',
  '       node tools/acceptance/run.mjs --list [options]',
  'Options:',
  '  --module <path>     Explicit scenario module (repeatable).',
  '  --tarball <tgz>     Verify and run against an existing package tarball.',
  '  --out <new dir>     Fresh run directory (must not already exist).',
  '  --timeout <ms>      Optional scenario timeout.',
  '  --json              Print a machine-readable summary / verdict.',
  '  --list              List available scenarios.',
  '  --help              Show this help.',
].join('\n');

/** Invocation or scenario-definition problem. The CLI reports it and exits 2. */
export class AcceptanceUsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'AcceptanceUsageError';
  }
}

/**
 * Error a scenario throws when the environment (not the product) is invalid.
 * The runner records environment.status = 'environment-invalid', a non-thrown
 * environment-invalid check and exits 2 (unless a fail check exists).
 */
export class EnvironmentError extends Error {
  constructor(message, details = undefined) {
    super(message);
    this.name = 'EnvironmentError';
    this.details = details;
  }
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function errorMessage(error) {
  if (error instanceof Error) return error.message || error.name || 'Error';
  return typeof error === 'string' ? error : String(error);
}

/**
 * Validate and normalize a scenario definition. Scenario modules are code: they
 * export an object `{ id, title, layer, model, requires?, run }`.
 * Allowed layer/model pairs are deterministic/none, scripted/scripted and
 * real/none or real/real. The runner never upgrades a model kind.
 */
export function validateScenario(scenario) {
  if (!isPlainObject(scenario)) {
    throw new AcceptanceUsageError('scenario module must export a scenario object');
  }
  const { id, title, layer, model, requires, run } = scenario;
  if (typeof id !== 'string' || id.length === 0 || id !== id.trim() || /[\s\u0000-\u001f\u007f]/.test(id) || id.length > 200) {
    throw new AcceptanceUsageError('scenario id must be a non-empty stable string without whitespace or control characters');
  }
  if (!isNonEmptyString(title)) {
    throw new AcceptanceUsageError(`scenario ${id}: title must be a non-empty string`);
  }
  if (!VERDICT_LAYERS.includes(layer)) {
    throw new AcceptanceUsageError(`scenario ${id}: layer must be deterministic, scripted or real`);
  }
  if (!isPlainObject(model)) {
    throw new AcceptanceUsageError(`scenario ${id}: model must be a plain object`);
  }
  if (!MODEL_KINDS.includes(model.kind)) {
    throw new AcceptanceUsageError(`scenario ${id}: model.kind must be none, scripted or real`);
  }
  if (!MODEL_KINDS_BY_LAYER[layer].includes(model.kind)) {
    throw new AcceptanceUsageError(`scenario ${id}: layer ${layer} cannot declare model kind ${model.kind}`);
  }
  if (model.name !== undefined && !isNonEmptyString(model.name)) {
    throw new AcceptanceUsageError(`scenario ${id}: model.name must be a non-empty string when present`);
  }
  if (model.id !== undefined && !isNonEmptyString(model.id)) {
    throw new AcceptanceUsageError(`scenario ${id}: model.id must be a non-empty string when present`);
  }
  let normalizedRequires = { dsh: false };
  if (requires !== undefined) {
    if (!isPlainObject(requires)) throw new AcceptanceUsageError(`scenario ${id}: requires must be a plain object`);
    if (requires.dsh !== undefined && typeof requires.dsh !== 'boolean') {
      throw new AcceptanceUsageError(`scenario ${id}: requires.dsh must be a boolean when present`);
    }
    normalizedRequires = { dsh: requires.dsh === true };
  }
  if (typeof run !== 'function') {
    throw new AcceptanceUsageError(`scenario ${id}: run must be a function`);
  }
  const normalizedModel = { kind: model.kind };
  if (model.name !== undefined) normalizedModel.name = model.name;
  if (model.id !== undefined) normalizedModel.id = model.id;
  return { id, title, layer, model: normalizedModel, requires: normalizedRequires, run };
}

// ---------------------------------------------------------------------------
// Evidence storage, sanitization and containment
// ---------------------------------------------------------------------------

function sanitizeEvidenceName(name, extension) {
  if (typeof name !== 'string') throw new TypeError('evidence name must be a string');
  const trimmed = name.trim();
  if (trimmed.length === 0) throw new TypeError('evidence name must be a non-empty string');
  const segments = [];
  for (const part of trimmed.replace(/\\/g, '/').split('/')) {
    if (part === '' || part === '.' || part === '..') continue;
    let segment = part
      .replace(/[^A-Za-z0-9._-]+/g, '-')
      .replace(/\.{2,}/g, '.')
      .replace(/-{2,}/g, '-');
    segment = segment.replace(/^[.-]+/, '').replace(/[.-]+$/, '');
    if (segment.length === 0) segment = 'artifact';
    segments.push(segment.slice(0, 100));
  }
  if (segments.length === 0) segments.push('artifact');
  if (segments.length > PATH_SEGMENT_LIMIT) throw new TypeError('evidence name has too many path segments');
  let last = segments[segments.length - 1];
  if (extension !== undefined && !last.toLowerCase().endsWith(extension)) last = `${last}${extension}`;
  segments[segments.length - 1] = last;
  const rel = segments.join('/');
  if (rel.length > MAX_EVIDENCE_NAME_LENGTH) throw new TypeError('evidence name is too long');
  return rel;
}

function pathExistsNoFollow(target) {
  try {
    lstatSync(target);
    return true;
  } catch (error) {
    if (error && error.code === 'ENOENT') return false;
    throw error;
  }
}

function createEvidenceStore(runDir) {
  const evidenceRoot = resolve(runDir, 'evidence');
  mkdirSync(evidenceRoot, { recursive: true });
  const realEvidenceRoot = realpathSync(evidenceRoot);
  const issued = new Set();

  function candidateFor(safeRel, suffix) {
    const segments = safeRel.split('/');
    if (suffix !== '') {
      const last = segments[segments.length - 1];
      const dot = last.lastIndexOf('.');
      segments[segments.length - 1] = dot > 0
        ? `${last.slice(0, dot)}-${suffix}${last.slice(dot)}`
        : `${last}-${suffix}`;
    }
    const relPath = segments.join('/');
    const full = resolve(evidenceRoot, ...segments);
    const rel = relative(evidenceRoot, full);
    if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      throw new Error('evidence path escapes the run evidence directory');
    }
    return { full, relPath, segments, citation: `evidence/${relPath}` };
  }

  function prepareParent(segments) {
    // Create and verify every intermediate directory without following symlinks.
    let current = evidenceRoot;
    for (let index = 0; index < segments.length - 1; index += 1) {
      current = join(current, segments[index]);
      let stats;
      try {
        stats = lstatSync(current);
      } catch (error) {
        if (!error || error.code !== 'ENOENT') throw error;
        mkdirSync(current);
        stats = lstatSync(current);
      }
      if (stats.isSymbolicLink() || !stats.isDirectory()) {
        throw new Error('evidence path contains a non-directory or symlink segment');
      }
    }
    const realParent = realpathSync(dirname(join(evidenceRoot, ...segments)));
    const relParent = relative(realEvidenceRoot, realParent);
    if (relParent === '..' || relParent.startsWith(`..${sep}`) || isAbsolute(relParent)) {
      throw new Error('evidence path escapes the run evidence directory');
    }
  }

  function allocate(safeRel, { unique }) {
    let suffix = '';
    for (let attempt = 2; attempt < 10_000; attempt += 1) {
      const candidate = candidateFor(safeRel, suffix);
      const taken = issued.has(candidate.citation) || pathExistsNoFollow(candidate.full);
      if (!taken) {
        prepareParent(candidate.segments);
        issued.add(candidate.citation);
        return candidate;
      }
      if (!unique) throw new Error(`evidence artifact already exists: ${candidate.citation}`);
      suffix = String(attempt);
    }
    throw new Error('could not allocate a unique evidence artifact name');
  }

  return {
    writeJson(preferredName, data, { unique = true } = {}) {
      const safeRel = sanitizeEvidenceName(preferredName, '.json');
      const candidate = allocate(safeRel, { unique });
      const text = `${JSON.stringify(data, null, 2)}\n`;
      try {
        writeFileSync(candidate.full, text, { encoding: 'utf8', flag: 'wx' });
      } catch (error) {
        if (error && error.code === 'EEXIST') {
          throw new Error(`evidence artifact already exists: ${candidate.citation}`);
        }
        throw error;
      }
      return candidate.citation;
    },
    reservePath(name) {
      const safeRel = sanitizeEvidenceName(name, undefined);
      return allocate(safeRel, { unique: false });
    },
  };
}

function collectRunArtifacts(runDir) {
  const files = [];
  const walk = (directory, prefix) => {
    const entries = readdirSync(directory, { withFileTypes: true });
    entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
    for (const entry of entries) {
      const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      if (rel === MANIFEST_FILE_NAME || rel === 'verdict.json') continue;
      const full = join(directory, entry.name);
      const stats = lstatSync(full);
      if (stats.isDirectory()) walk(full, rel);
      else files.push(rel);
    }
  };
  walk(runDir, '');
  files.sort();
  return files;
}

function writeVerdictExclusive(verdictPath, document) {
  const text = `${JSON.stringify(document, null, 2)}\n`;
  const tempPath = `${verdictPath}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
  writeFileSync(tempPath, text, { encoding: 'utf8', flag: 'wx' });
  try {
    // linkSync fails with EEXIST instead of overwriting an existing verdict.
    linkSync(tempPath, verdictPath);
  } finally {
    try { unlinkSync(tempPath); } catch { /* best effort */ }
  }
}

// ---------------------------------------------------------------------------
// Redaction and error description
// ---------------------------------------------------------------------------

function describeError(error, knownSecrets, includeDetails = false) {
  if (error instanceof Error) {
    const redacted = redactError(error, { knownSecrets });
    const info = {
      name: isNonEmptyString(redacted.name) ? redacted.name : 'Error',
      message: typeof redacted.message === 'string' && redacted.message.length > 0 ? redacted.message : '(no error message)',
    };
    if (typeof redacted.stack === 'string' && redacted.stack.length > 0) info.stack = redacted.stack;
    if (includeDetails && error instanceof EnvironmentError && error.details !== undefined) {
      const details = redactDeep(error.details, { knownSecrets });
      info.details = isJsonSafe(details)
        ? details
        : redactText(String(error.details), { knownSecrets });
    }
    return info;
  }
  const redacted = redactDeep(error, { knownSecrets });
  let message;
  if (typeof redacted === 'string') message = redacted;
  else if (isJsonSafe(redacted)) {
    try { message = JSON.stringify(redacted); } catch { message = '(unprintable thrown value)'; }
  } else {
    message = '(unprintable thrown value)';
  }
  if (!isNonEmptyString(message)) message = '(no error message)';
  return { name: 'NonError', message };
}

function withTimeout(promise, timeoutMs, createError) {
  if (timeoutMs === undefined || timeoutMs === null) return promise;
  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      rejectPromise(createError());
    }, timeoutMs);
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolvePromise(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        rejectPromise(error);
      },
    );
  });
}

// ---------------------------------------------------------------------------
// Scenario loading
// ---------------------------------------------------------------------------

async function importScenarioModule(modulePath) {
  const absolute = resolve(modulePath);
  let stats;
  try {
    stats = statSync(absolute);
  } catch {
    throw new AcceptanceUsageError(`scenario module not found: ${absolute}`);
  }
  if (!stats.isFile()) throw new AcceptanceUsageError(`scenario module is not a file: ${absolute}`);
  let loaded;
  DELAYED_IMPORT_COUNTER.value += 1;
  try {
    loaded = await import(`${pathToFileURL(absolute).href}?acceptance=${Date.now()}-${DELAYED_IMPORT_COUNTER.value}`);
  } catch (error) {
    throw new AcceptanceUsageError(`failed to load scenario module ${absolute}: ${redactText(errorMessage(error))}`);
  }
  const exported = loaded.default
    ?? loaded.scenario
    ?? (loaded.id !== undefined && typeof loaded.run === 'function' ? loaded : undefined);
  if (exported === undefined) {
    throw new AcceptanceUsageError(`scenario module does not export a scenario: ${absolute}`);
  }
  return validateScenario(exported);
}

/**
 * Load scenarios from explicit module paths, or scan `<root>/tools/acceptance/scenarios/*.mjs`
 * when no explicit modules are supplied. Directories and index.mjs are skipped.
 * @returns {Promise<Array<ReturnType<typeof validateScenario>>>}
 */
export async function loadScenarios(options = {}) {
  const root = options.root === undefined ? repoRoot : resolve(options.root);
  const modulePaths = options.modulePaths === undefined ? [] : options.modulePaths;
  if (!Array.isArray(modulePaths)) throw new AcceptanceUsageError('modulePaths must be an array');
  const scenarios = [];
  if (modulePaths.length > 0) {
    for (const modulePath of modulePaths) {
      if (typeof modulePath !== 'string' || modulePath.trim().length === 0) {
        throw new AcceptanceUsageError('scenario module paths must be non-empty strings');
      }
      scenarios.push(await importScenarioModule(modulePath));
    }
  } else {
    const directory = resolve(options.scenariosDir ?? join(root, 'tools', 'acceptance', 'scenarios'));
    let stats = null;
    try {
      stats = statSync(directory);
    } catch (error) {
      if (!error || error.code !== 'ENOENT') {
        throw new AcceptanceUsageError(`cannot read scenarios directory: ${directory}`);
      }
    }
    if (stats !== null) {
      if (!stats.isDirectory()) throw new AcceptanceUsageError(`scenarios path is not a directory: ${directory}`);
      const names = readdirSync(directory)
        .filter((name) => /\.mjs$/i.test(name) && name.toLowerCase() !== 'index.mjs')
        .sort();
      for (const name of names) {
        const full = join(directory, name);
        let entry;
        try {
          entry = statSync(full);
        } catch {
          continue;
        }
        if (entry.isFile()) scenarios.push(await importScenarioModule(full));
      }
    }
  }
  const seen = new Set();
  for (const scenario of scenarios) {
    if (seen.has(scenario.id)) throw new AcceptanceUsageError(`duplicate scenario id: ${scenario.id}`);
    seen.add(scenario.id);
  }
  return scenarios;
}

async function pickScenario(options) {
  if (isPlainObject(options.scenario)) return validateScenario(options.scenario);
  const id = typeof options.scenario === 'string' ? options.scenario : options.scenarioId;
  if (!isNonEmptyString(id)) {
    throw new AcceptanceUsageError('scenario object or scenarioId is required');
  }
  const modules = options.modules ?? options.modulePaths ?? [];
  if (!Array.isArray(modules)) throw new AcceptanceUsageError('modules must be an array');
  const inline = [];
  const paths = [];
  for (const item of modules) {
    if (typeof item === 'string') paths.push(item);
    else if (isPlainObject(item)) inline.push(validateScenario(item));
    else throw new AcceptanceUsageError('modules entries must be module paths or scenario objects');
  }
  const root = options.root === undefined ? repoRoot : resolve(options.root);
  let loaded;
  if (inline.length > 0 && paths.length === 0) {
    loaded = [...inline];
  } else {
    loaded = [...inline, ...(await loadScenarios({ root, modulePaths: paths, scenariosDir: options.scenariosDir }))];
  }
  const match = loaded.find((scenario) => scenario.id === id);
  if (match === undefined) {
    const available = loaded.length === 0 ? 'no scenarios found' : `available: ${loaded.map((scenario) => scenario.id).join(', ')}`;
    throw new AcceptanceUsageError(`scenario not found: ${id} (${available})`);
  }
  return match;
}

// ---------------------------------------------------------------------------
// Environment metadata helpers
// ---------------------------------------------------------------------------

function readPackageIdentity(root) {
  let manifest;
  try {
    manifest = readManifest(root);
  } catch (error) {
    throw new AcceptanceUsageError(`cannot read package identity from ${join(root, 'package.json')}: ${redactText(errorMessage(error))}`);
  }
  if (!isPlainObject(manifest) || !isNonEmptyString(manifest.name) || !isNonEmptyString(manifest.version)) {
    throw new AcceptanceUsageError(`package.json must declare a non-empty name and version: ${join(root, 'package.json')}`);
  }
  return { name: manifest.name, version: manifest.version };
}

function normalizeGitInfo(value) {
  if (!isPlainObject(value)) throw new AcceptanceUsageError('git override must be a plain object');
  if (typeof value.commit !== 'string' || !GIT_COMMIT_PATTERN.test(value.commit)) {
    throw new AcceptanceUsageError('git.commit must be a 7-64 character lowercase hex object id');
  }
  if (!isNonEmptyString(value.branch)) throw new AcceptanceUsageError('git.branch must be a non-empty string');
  if (typeof value.dirty !== 'boolean') throw new AcceptanceUsageError('git.dirty must be a boolean');
  return { commit: value.commit, branch: value.branch, dirty: value.dirty };
}

function readGitInfo(root) {
  const run = (args) => spawnSync('git', ['-C', root, ...args], {
    encoding: 'utf8',
    timeout: 15_000,
    maxBuffer: 2 * 1024 * 1024,
    windowsHide: true,
  });
  const head = run(['rev-parse', 'HEAD']);
  if (head.error || head.status !== 0) {
    const detail = head.error ? head.error.message : String(head.stderr || head.stdout || '').trim().split(/\r?\n/)[0];
    throw new AcceptanceUsageError(`cannot read git commit for ${root}: ${redactText(detail || 'git rev-parse failed')}`);
  }
  const commit = String(head.stdout).trim().toLowerCase();
  if (!GIT_COMMIT_PATTERN.test(commit)) {
    throw new AcceptanceUsageError(`git commit is not a lowercase hex object id: ${root}`);
  }
  let branch = '';
  const branchRun = run(['rev-parse', '--abbrev-ref', 'HEAD']);
  if (!branchRun.error && branchRun.status === 0) branch = String(branchRun.stdout).trim();
  if (!isNonEmptyString(branch)) branch = 'HEAD';
  const statusRun = run(['status', '--porcelain']);
  if (statusRun.error || statusRun.status !== 0) {
    const detail = statusRun.error ? statusRun.error.message : String(statusRun.stderr || '').trim().split(/\r?\n/)[0];
    throw new AcceptanceUsageError(`cannot read git status for ${root}: ${redactText(detail || 'git status failed')}`);
  }
  return { commit, branch, dirty: String(statusRun.stdout).trim().length > 0 };
}

function resolveDshVersionDefault({ root, env }) {
  const cliPath = resolveDshCli({ env });
  const invocation = buildDshInvocation(cliPath, ['--version'], { platform: process.platform, env });
  const run = spawnSync(invocation.command, invocation.args, {
    ...invocation.options,
    cwd: root,
    env,
    encoding: 'utf8',
    timeout: 20_000,
    maxBuffer: 1024 * 1024,
    windowsHide: true,
  });
  if (run.error) throw new Error(`failed to run DSH CLI while reading --version: ${run.error.message}`);
  if (run.status !== 0) {
    throw new Error(`DSH CLI exited with status ${run.status === null ? 'unknown' : run.status} while reading --version`);
  }
  const output = `${run.stdout ?? ''}\n${run.stderr ?? ''}`;
  const match = DSH_VERSION_PATTERN.exec(output);
  if (match === null) throw new Error('DSH CLI --version did not report a version');
  return match[0];
}

async function resolveDshVersion({ root, env, dshVersion, dshVersionResolver }) {
  let value;
  if (typeof dshVersionResolver === 'function') value = await dshVersionResolver({ root, env });
  else if (dshVersion !== undefined) value = dshVersion;
  else value = resolveDshVersionDefault({ root, env });
  if (!isNonEmptyString(value)) throw new Error('DSH version is unavailable');
  return value.trim();
}

function validateInspectedArtifact(inspected, pkg) {
  if (!isPlainObject(inspected)) throw new Error('artifactInspector must return a plain object');
  if (inspected.name !== pkg.name) throw new Error('artifact name does not match package.json');
  if (inspected.version !== pkg.version) throw new Error('artifact version does not match package.json');
  if (typeof inspected.sha256 !== 'string' || !SHA256_PATTERN.test(inspected.sha256)) {
    throw new Error('artifact sha256 must be 64 lowercase hex characters');
  }
}

async function prepareArtifact({ root, pkg, tarball, artifactInspector }) {
  if (tarball !== undefined && tarball !== null && !isNonEmptyString(tarball)) {
    throw new Error('tarball must be a non-empty path');
  }
  const requestedTarball = tarball === undefined || tarball === null ? null : resolve(tarball);
  if (typeof artifactInspector === 'function') {
    const inspected = await artifactInspector({ root, tarball: requestedTarball, pkg });
    validateInspectedArtifact(inspected, pkg);
    let resolvedTarball = requestedTarball;
    if (inspected.tarball !== undefined) {
      if (!isNonEmptyString(inspected.tarball)) throw new Error('artifactInspector tarball must be a non-empty path');
      resolvedTarball = resolve(inspected.tarball);
    }
    return { name: inspected.name, version: inspected.version, sha256: inspected.sha256, tarball: resolvedTarball, source: 'injected' };
  }
  let artifactPath = requestedTarball;
  let source = 'tarball';
  if (artifactPath === null) {
    const fresh = packFresh({ root });
    artifactPath = resolve(fresh.tarball);
    source = 'packed';
  }
  const verification = verifyTarball(artifactPath, { root });
  if (!verification || verification.ok !== true) {
    const violations = Array.isArray(verification?.violations) ? verification.violations : [];
    throw new EnvironmentError(`tarball verification failed with ${violations.length} violation(s)`, { violations });
  }
  const sha256 = sha256Hex(readFileSync(artifactPath));
  return { name: pkg.name, version: pkg.version, sha256, tarball: artifactPath, source };
}

function prepareRunDir({ root, outRoot, outDir }) {
  if (outDir !== undefined) {
    if (!isNonEmptyString(outDir)) throw new AcceptanceUsageError('outDir must be a non-empty string');
    const absolute = resolve(outDir);
    let exists = false;
    try {
      lstatSync(absolute);
      exists = true;
    } catch (error) {
      if (!error || error.code !== 'ENOENT') {
        throw new AcceptanceUsageError(`cannot inspect output directory ${absolute}: ${redactText(errorMessage(error))}`);
      }
    }
    if (exists) throw new AcceptanceUsageError(`output directory already exists and will not be reused: ${absolute}`);
    try {
      mkdirSync(absolute, { recursive: true });
    } catch (error) {
      throw new AcceptanceUsageError(`cannot create output directory ${absolute}: ${redactText(errorMessage(error))}`);
    }
    return absolute;
  }
  const base = outRoot === undefined ? join(root, '.tmp', 'acceptance') : resolve(outRoot);
  try {
    mkdirSync(base, { recursive: true });
    return mkdtempSync(join(base, 'run-'));
  } catch (error) {
    throw new AcceptanceUsageError(`cannot create run directory under ${base}: ${redactText(errorMessage(error))}`);
  }
}

// ---------------------------------------------------------------------------
// Scenario context
// ---------------------------------------------------------------------------

function createContext({ runDir, artifact, tarball, signal, store, state }) {
  const { secrets } = state;
  const knownSecrets = () => [...secrets];

  function assertOpen() {
    if (state.closed) throw new Error('acceptance context is closed');
  }

  function redactRecordValue(value, label) {
    const redacted = redactDeep(value, { knownSecrets: knownSecrets() });
    if (!isJsonSafe(redacted)) {
      throw new TypeError(`${label} must be JSON-serializable after redaction`);
    }
    return redacted;
  }

  return {
    runDir,
    tarball: tarball ?? null,
    artifact: Object.freeze({ name: artifact.name, version: artifact.version, sha256: artifact.sha256 }),
    signal,

    record(name, data) {
      assertOpen();
      const safe = redactRecordValue(data, 'recorded evidence');
      return store.writeJson(name, safe, { unique: false });
    },

    artifactPath(name) {
      assertOpen();
      return store.reservePath(name).full;
    },

    registerSecret(value) {
      assertOpen();
      if (typeof value !== 'string' || value.length === 0) {
        throw new TypeError('registerSecret expects a non-empty string');
      }
      secrets.add(value);
    },

    check(id, options = {}) {
      assertOpen();
      if (typeof id !== 'string' || id.length === 0) throw new TypeError('check id must be a non-empty string');
      if (!isPlainObject(options)) throw new TypeError('check options must be a plain object');
      const { status = 'pass', title, expected, actual, evidence } = options;
      if (!isResultStatus(status)) {
        throw new TypeError('check status must be pass, fail, environment-invalid or inconclusive');
      }
      if (!Object.hasOwn(options, 'expected')) throw new TypeError('check must record expected');
      if (!Object.hasOwn(options, 'actual')) throw new TypeError('check must record actual');
      const safeId = redactText(id, { knownSecrets: knownSecrets() });
      if (safeId.length === 0) throw new TypeError('check id is empty after redaction');
      let evidenceList = [];
      if (evidence !== undefined) {
        const rawList = Array.isArray(evidence) ? evidence : [evidence];
        evidenceList = rawList.map((citation, index) => {
          if (typeof citation !== 'string' || citation.length === 0) {
            throw new TypeError(`check evidence[${index}] must be a non-empty citation string`);
          }
          return redactText(citation, { knownSecrets: knownSecrets() });
        });
      }
      const recorded = {
        id: safeId,
        status,
        expected: redactRecordValue(expected, 'check expected'),
        actual: redactRecordValue(actual, 'check actual'),
        evidence: evidenceList,
      };
      if (title !== undefined) {
        if (!isNonEmptyString(title)) throw new TypeError('check title must be a non-empty string');
        const safeTitle = redactText(title, { knownSecrets: knownSecrets() });
        if (!isNonEmptyString(safeTitle)) throw new TypeError('check title is empty after redaction');
        recorded.title = safeTitle;
      }
      state.checks.push(recorded);
      state.explicitChecks += 1;
    },

    defer(close) {
      assertOpen();
      if (typeof close !== 'function') throw new TypeError('defer expects a function');
      state.defers.push(close);
    },
  };
}

async function runDefers(state, timeoutMs) {
  const failures = [];
  let processed = 0;
  while (state.defers.length > 0) {
    if (processed >= MAX_CLEANUPS) {
      failures.push({
        name: 'defer',
        error: new Error(`exceeded ${MAX_CLEANUPS} deferred cleanup functions`),
      });
      break;
    }
    const close = state.defers.pop();
    processed += 1;
    try {
      await withTimeout(
        Promise.resolve().then(() => close()),
        timeoutMs,
        () => new Error(`cleanup function timed out after ${timeoutMs}ms`),
      );
    } catch (error) {
      failures.push({ name: typeof close.name === 'string' && close.name.length > 0 ? close.name : 'anonymous', error });
    }
  }
  return failures;
}

async function runScenarioWithSignal(scenario, ctx, controller, timeoutMs) {
  let timedOut = false;
  let timer = null;
  if (timeoutMs !== undefined) {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort(Object.assign(new Error(`scenario timed out after ${timeoutMs}ms`), { code: 'SCENARIO_TIMEOUT' }));
    }, timeoutMs);
  }
  try {
    if (controller.signal.aborted) {
      const reason = controller.signal.reason;
      return {
        kind: reason && reason.code === 'SCENARIO_TIMEOUT' ? 'timeout' : 'aborted',
        error: reason instanceof Error ? reason : new Error('scenario aborted'),
      };
    }
    const scenarioPromise = Promise.resolve().then(() => scenario.run(ctx));
    let rejectAbort;
    const abortPromise = new Promise((resolvePromise, rejectPromise) => {
      rejectAbort = rejectPromise;
    });
    const onAbort = () => {
      rejectAbort(controller.signal.reason instanceof Error ? controller.signal.reason : new Error('scenario aborted'));
    };
    controller.signal.addEventListener('abort', onAbort, { once: true });
    try {
      await Promise.race([scenarioPromise, abortPromise]);
      return { kind: 'completed' };
    } catch (error) {
      if (controller.signal.aborted) {
        // The scenario may still be running; do not let its eventual rejection escape.
        scenarioPromise.catch(() => {});
        const reason = controller.signal.reason;
        const isTimeout = timedOut || (reason && reason.code === 'SCENARIO_TIMEOUT');
        return {
          kind: isTimeout ? 'timeout' : 'aborted',
          error: reason instanceof Error ? reason : new Error('scenario aborted'),
        };
      }
      return { kind: 'error', error };
    } finally {
      controller.signal.removeEventListener('abort', onAbort);
    }
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Public runner API
// ---------------------------------------------------------------------------

/**
 * Run one acceptance scenario in a fresh run directory.
 *
 * Programmatic options:
 *   scenario            Scenario object, or scenario id (string) when modules are supplied.
 *   scenarioId          Scenario id when `scenario` is not an object.
 *   modules/modulePaths Explicit scenario module paths or inline scenario objects.
 *   root                Repository root (default: this repository).
 *   outRoot             Parent directory for generated run dirs (default `<root>/.tmp/acceptance`).
 *   outDir              Exact new run directory; must not exist.
 *   tarball             Existing tarball to verify (otherwise a fresh pack is created).
 *   artifactInspector   Test-only injection returning an already-inspected artifact.
 *   git                 Test-only injection of `{ commit, branch, dirty }`.
 *   dshVersion          Test-only injection of the DSH version string.
 *   dshVersionResolver  Test-only injection resolving the DSH version.
 *   env                 Environment used for git/DSH resolution (default process.env).
 *   timeoutMs           Optional scenario timeout.
 *   cleanupTimeoutMs    Per-cleanup timeout (default 30000).
 *   signal              Optional AbortSignal.
 *
 * Returns `{ scenarioId, runDir, exitCode, written, verdict, verdictPath, checks, tally, issues, ok }`.
 * Throws `AcceptanceUsageError` for invocation/definition errors (CLI exit 2, no verdict).
 */
export async function runAcceptance(options = {}) {
  if (!isPlainObject(options)) throw new AcceptanceUsageError('runAcceptance expects an options object');
  const scenario = await pickScenario(options);
  const root = options.root === undefined ? repoRoot : resolve(options.root);
  const env = options.env ?? process.env;
  if (options.timeoutMs !== undefined && (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0)) {
    throw new AcceptanceUsageError('timeoutMs must be a positive finite number');
  }
  const cleanupTimeoutMs = options.cleanupTimeoutMs === undefined ? DEFAULT_CLEANUP_TIMEOUT_MS : options.cleanupTimeoutMs;
  if (!Number.isFinite(cleanupTimeoutMs) || cleanupTimeoutMs <= 0) {
    throw new AcceptanceUsageError('cleanupTimeoutMs must be a positive finite number');
  }
  if (options.signal !== undefined) {
    const signal = options.signal;
    if (typeof signal !== 'object' || signal === null || typeof signal.aborted !== 'boolean'
      || typeof signal.addEventListener !== 'function' || typeof signal.removeEventListener !== 'function') {
      throw new AcceptanceUsageError('signal must be an AbortSignal');
    }
  }
  if (options.artifactInspector !== undefined && typeof options.artifactInspector !== 'function') {
    throw new AcceptanceUsageError('artifactInspector must be a function');
  }
  if (options.outDir !== undefined && !isNonEmptyString(options.outDir)) {
    throw new AcceptanceUsageError('outDir must be a non-empty string');
  }
  if (options.tarball !== undefined && options.tarball !== null && !isNonEmptyString(options.tarball)) {
    throw new AcceptanceUsageError('tarball must be a non-empty string path');
  }

  const startedAt = new Date().toISOString();
  const pkg = readPackageIdentity(root);
  const git = options.git !== undefined ? normalizeGitInfo(options.git) : readGitInfo(root);
  const runDir = prepareRunDir({ root, outRoot: options.outRoot, outDir: options.outDir });
  const runId = basename(runDir) || randomUUID();
  const store = createEvidenceStore(runDir);
  const requiresDsh = scenario.requires.dsh === true;
  const modelMeta = { ...scenario.model };

  const state = {
    checks: [],
    defers: [],
    secrets: new Set(),
    closed: false,
    explicitChecks: 0,
  };
  const knownSecrets = () => [...state.secrets];

  function runnerRecord(preferredName, data) {
    try {
      const redacted = redactDeep(data, { knownSecrets: knownSecrets() });
      if (!isJsonSafe(redacted)) return null;
      return store.writeJson(preferredName, redacted, { unique: true });
    } catch {
      return null;
    }
  }

  function uniqueCheckId(base) {
    const ids = new Set(state.checks.map((check) => check.id));
    if (!ids.has(base)) return base;
    let suffix = 2;
    while (ids.has(`${base}.${suffix}`)) suffix += 1;
    return `${base}.${suffix}`;
  }

  function addRunnerCheck(check) {
    state.checks.push(check);
    return check;
  }

  let artifact;
  try {
    artifact = await prepareArtifact({
      root,
      pkg,
      tarball: options.tarball,
      artifactInspector: options.artifactInspector,
    });
  } catch (error) {
    const info = describeError(error, knownSecrets(), true);
    const citation = runnerRecord('environment-error', { phase: 'artifact', ...info });
    const message = redactText(`${info.name}: ${info.message}`, { knownSecrets: knownSecrets() });
    return {
      scenarioId: scenario.id,
      layer: scenario.layer,
      model: modelMeta,
      runDir,
      verdictPath: null,
      verdict: null,
      written: false,
      exitCode: 2,
      ok: false,
      checks: [],
      tally: null,
      issues: [{ code: 'ENVIRONMENT_INVALID', path: 'artifact', message }],
      environment: { status: 'environment-invalid' },
      evidence: citation === null ? [] : [citation],
    };
  }
  const artifactMeta = Object.freeze({ name: artifact.name, version: artifact.version, sha256: artifact.sha256 });

  let versionsDsh = 'unavailable';
  let environmentInvalid = false;
  const environmentIssues = [];

  if (requiresDsh) {
    try {
      versionsDsh = await resolveDshVersion({
        root,
        env,
        dshVersion: options.dshVersion,
        dshVersionResolver: options.dshVersionResolver,
      });
    } catch (error) {
      environmentInvalid = true;
      const info = describeError(error, knownSecrets(), true);
      const citation = runnerRecord('environment-error', { phase: 'dsh', ...info });
      const summary = redactText(`${info.name}: ${info.message}`, { knownSecrets: knownSecrets() });
      environmentIssues.push(summary.trim().length > 0 ? summary : 'DSH is unavailable');
      addRunnerCheck({
        id: uniqueCheckId('environment.dsh'),
        status: 'environment-invalid',
        title: 'DSH is available',
        expected: 'DSH CLI resolves and reports a version',
        actual: {
          name: info.name,
          message: info.message,
          ...(info.details !== undefined ? { details: info.details } : {}),
        },
        evidence: citation === null ? [] : [citation],
      });
    }
  } else if (isNonEmptyString(options.dshVersion)) {
    versionsDsh = options.dshVersion.trim();
  } else {
    versionsDsh = 'not-required';
  }

  const externalSignal = options.signal;
  const controller = new AbortController();
  let externalAbortHandler = null;
  if (externalSignal !== undefined) {
    if (externalSignal.aborted) {
      controller.abort(externalSignal.reason instanceof Error ? externalSignal.reason : new Error('scenario aborted'));
    } else {
      externalAbortHandler = () => {
        controller.abort(externalSignal.reason instanceof Error ? externalSignal.reason : new Error('scenario aborted'));
      };
      externalSignal.addEventListener('abort', externalAbortHandler, { once: true });
    }
  }

  try {
    if (!environmentInvalid) {
      const ctx = createContext({
        runDir,
        artifact: artifactMeta,
        tarball: artifact.tarball,
        signal: controller.signal,
        store,
        state,
      });

      let outcome;
      try {
        outcome = await runScenarioWithSignal(scenario, ctx, controller, options.timeoutMs);
      } catch (driverError) {
        outcome = { kind: 'runner-error', error: driverError };
      }
      const scenarioCheckCount = state.explicitChecks;

      try {
        if (outcome.kind === 'error') {
          if (outcome.error instanceof EnvironmentError || outcome.error?.code === 'environment-invalid') {
            environmentInvalid = true;
            const info = describeError(outcome.error, knownSecrets(), true);
            const citation = runnerRecord('environment-error', { phase: 'scenario', ...info });
            const summary = redactText(`${info.name}: ${info.message}`, { knownSecrets: knownSecrets() });
            environmentIssues.push(summary.trim().length > 0 ? summary : 'scenario environment is invalid');
            addRunnerCheck({
              id: uniqueCheckId('environment.error'),
              status: 'environment-invalid',
              title: 'scenario environment is available',
              expected: 'scenario runs in a valid environment',
              actual: {
                name: info.name,
                message: info.message,
                ...(info.details !== undefined ? { details: info.details } : {}),
              },
              evidence: citation === null ? [] : [citation],
            });
          } else {
            const info = describeError(outcome.error, knownSecrets());
            const citation = runnerRecord('scenario-error', info);
            const errorText = redactText(`${info.name}: ${info.message}`, { knownSecrets: knownSecrets() });
            addRunnerCheck({
              id: uniqueCheckId('scenario.error'),
              status: 'fail',
              threw: true,
              title: 'scenario completes without throwing',
              error: isNonEmptyString(errorText) ? errorText : 'scenario threw an error',
              expected: 'scenario completes without throwing',
              actual: { name: info.name, message: info.message },
              evidence: citation === null ? [] : [citation],
            });
          }
        } else if (outcome.kind === 'timeout') {
          const info = describeError(outcome.error, knownSecrets());
          const citation = runnerRecord('scenario-timeout', info);
          addRunnerCheck({
            id: uniqueCheckId('scenario.timeout'),
            status: 'fail',
            title: 'scenario finishes within the timeout',
            expected: `scenario completes within ${options.timeoutMs}ms`,
            actual: { name: info.name, message: info.message },
            evidence: citation === null ? [] : [citation],
          });
        } else if (outcome.kind === 'aborted') {
          const info = describeError(outcome.error, knownSecrets());
          const citation = runnerRecord('scenario-aborted', info);
          addRunnerCheck({
            id: uniqueCheckId('scenario.aborted'),
            status: 'fail',
            title: 'scenario is not aborted',
            expected: 'scenario completes without being aborted',
            actual: { name: info.name, message: info.message },
            evidence: citation === null ? [] : [citation],
          });
        } else if (outcome.kind === 'runner-error') {
          const info = describeError(outcome.error, knownSecrets());
          const citation = runnerRecord('runner-error', { phase: 'scenario-driver', ...info });
          addRunnerCheck({
            id: uniqueCheckId('runner.error'),
            status: 'fail',
            title: 'acceptance runner drives the scenario',
            expected: 'runner drives the scenario without failing',
            actual: { name: info.name, message: info.message },
            evidence: citation === null ? [] : [citation],
          });
        }
      } catch (internalError) {
        const info = describeError(internalError, knownSecrets());
        const citation = runnerRecord('runner-error', { phase: 'scenario-outcome', ...info });
        addRunnerCheck({
          id: uniqueCheckId('runner.error'),
          status: 'fail',
          title: 'acceptance runner records the scenario outcome',
          expected: 'runner handles the scenario outcome without failing',
          actual: { name: info.name, message: info.message },
          evidence: citation === null ? [] : [citation],
        });
      }

      let cleanupFailures;
      try {
        cleanupFailures = await runDefers(state, cleanupTimeoutMs);
      } catch (cleanupLoopError) {
        cleanupFailures = [{ name: 'cleanup', error: cleanupLoopError }];
      }
      state.closed = true;

      for (const failure of cleanupFailures) {
        const info = describeError(failure.error, knownSecrets());
        const safeName = redactText(failure.name, { knownSecrets: knownSecrets() });
        const citation = runnerRecord('cleanup-error', { function: safeName, error: info });
        addRunnerCheck({
          id: uniqueCheckId('cleanup.error'),
          status: 'fail',
          title: 'deferred cleanup completes',
          expected: 'cleanup function completes without throwing',
          actual: { function: safeName, name: info.name, message: info.message },
          evidence: citation === null ? [] : [citation],
        });
      }
      if (outcome.kind === 'completed' && scenarioCheckCount === 0) {
        // Returning from run() without checks is a failure; cleanup checks cannot rescue it.
        addRunnerCheck({
          id: uniqueCheckId('scenario.no-checks'),
          status: 'fail',
          title: 'scenario records explicit checks',
          expected: 'at least one explicit check recorded by the scenario',
          actual: { checks: 0 },
          evidence: [],
        });
      }
    }
  } finally {
    if (externalSignal !== undefined && externalAbortHandler !== null) {
      externalSignal.removeEventListener('abort', externalAbortHandler);
    }
  }

  // Build the manifest over every run artifact except the manifest and verdict themselves.
  let manifest;
  try {
    const artifacts = collectRunArtifacts(runDir);
    manifest = buildEvidenceManifest(runDir, artifacts);
  } catch (error) {
    const info = describeError(error, knownSecrets());
    const issues = Array.isArray(error?.issues) && error.issues.length > 0
      ? error.issues
      : [{ code: 'MANIFEST_BUILD_FAILED', path: '', message: info.message }];
    return {
      scenarioId: scenario.id,
      layer: scenario.layer,
      model: modelMeta,
      runDir,
      verdictPath: null,
      verdict: null,
      written: false,
      exitCode: 1,
      ok: false,
      checks: state.checks,
      tally: null,
      issues,
    };
  }

  const manifestPath = join(runDir, MANIFEST_FILE_NAME);
  try {
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
  } catch (error) {
    return {
      scenarioId: scenario.id,
      layer: scenario.layer,
      model: modelMeta,
      runDir,
      verdictPath: null,
      verdict: null,
      written: false,
      exitCode: 1,
      ok: false,
      checks: state.checks,
      tally: null,
      issues: [{
        code: error && error.code === 'EEXIST' ? 'EVIDENCE_MANIFEST_EXISTS' : 'EVIDENCE_MANIFEST_WRITE_FAILED',
        path: MANIFEST_FILE_NAME,
        message: redactText(errorMessage(error), { knownSecrets: knownSecrets() }),
      }],
    };
  }

  let finishedAt = new Date().toISOString();
  if (Date.parse(finishedAt) < Date.parse(startedAt)) finishedAt = startedAt;
  const environmentDocument = {
    status: environmentInvalid ? 'environment-invalid' : 'valid',
    details: { requiresDsh, artifactSource: artifact.source },
  };
  if (environmentIssues.length > 0) {
    environmentDocument.issues = environmentIssues
      .map((entry) => redactText(String(entry), { knownSecrets: knownSecrets() }))
      .filter((entry) => entry.trim().length > 0);
    if (environmentDocument.issues.length === 0) environmentDocument.issues = ['environment is invalid'];
  }

  let tally;
  let derived;
  try {
    tally = tallyChecks(state.checks);
    derived = deriveFinalVerdict(state.checks, { environmentInvalid });
  } catch (error) {
    const info = describeError(error, knownSecrets());
    return {
      scenarioId: scenario.id,
      layer: scenario.layer,
      model: modelMeta,
      runDir,
      verdictPath: null,
      verdict: null,
      written: false,
      exitCode: 1,
      ok: false,
      checks: state.checks,
      tally: null,
      issues: [{ code: 'VERDICT_DERIVATION_FAILED', path: '', message: info.message }],
    };
  }

  const document = {
    schemaVersion: VERDICT_SCHEMA_VERSION,
    scenario: scenario.id,
    runId,
    layer: scenario.layer,
    model: modelMeta,
    versions: { node: process.version, dsh: versionsDsh, plugin: pkg.version },
    artifact: { name: artifactMeta.name, version: artifactMeta.version, sha256: artifactMeta.sha256 },
    git,
    timestamps: { startedAt, finishedAt },
    environment: environmentDocument,
    checks: state.checks,
    tally,
    evidence: manifest,
    verdict: derived,
    exitCode: exitCodeFor(derived),
  };

  let validation;
  try {
    validation = validateVerdict(document, { runDir });
  } catch (error) {
    validation = {
      ok: false,
      issues: [{ code: 'VERDICT_VALIDATION_FAILED', path: '', message: redactText(errorMessage(error), { knownSecrets: knownSecrets() }) }],
    };
  }
  if (!validation.ok) {
    return {
      scenarioId: scenario.id,
      layer: scenario.layer,
      model: modelMeta,
      runDir,
      verdictPath: null,
      verdict: null,
      written: false,
      exitCode: 1,
      ok: false,
      checks: state.checks,
      tally,
      issues: validation.issues,
    };
  }

  const verdictPath = join(runDir, 'verdict.json');
  let verdictExists = false;
  try {
    lstatSync(verdictPath);
    verdictExists = true;
  } catch { /* expected absent in a fresh run directory */ }
  if (verdictExists) {
    return {
      scenarioId: scenario.id,
      layer: scenario.layer,
      model: modelMeta,
      runDir,
      verdictPath: null,
      verdict: null,
      written: false,
      exitCode: 1,
      ok: false,
      checks: state.checks,
      tally,
      issues: [{ code: 'VERDICT_EXISTS', path: 'verdict.json', message: 'an existing verdict will not be overwritten' }],
    };
  }
  try {
    writeVerdictExclusive(verdictPath, document);
  } catch (error) {
    const exists = error && error.code === 'EEXIST';
    return {
      scenarioId: scenario.id,
      layer: scenario.layer,
      model: modelMeta,
      runDir,
      verdictPath: null,
      verdict: null,
      written: false,
      exitCode: 1,
      ok: false,
      checks: state.checks,
      tally,
      issues: [{
        code: exists ? 'VERDICT_EXISTS' : 'VERDICT_WRITE_FAILED',
        path: 'verdict.json',
        message: exists ? 'an existing verdict will not be overwritten' : redactText(errorMessage(error), { knownSecrets: knownSecrets() }),
      }],
    };
  }

  return {
    scenarioId: scenario.id,
    layer: scenario.layer,
    model: modelMeta,
    runDir,
    verdictPath,
    verdict: document,
    written: true,
    exitCode: document.exitCode,
    ok: document.exitCode === 0,
    checks: state.checks,
    tally,
    issues: [],
  };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parseCli(argv) {
  const parsed = { modules: [], json: false, list: false, help: false };
  const valueOptions = new Set(['scenario', 'module', 'tarball', 'out', 'timeout']);
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === '--help' || token === '-h') {
      parsed.help = true;
      continue;
    }
    if (token === '--json') {
      parsed.json = true;
      continue;
    }
    if (token === '--list') {
      parsed.list = true;
      continue;
    }
    if (!token.startsWith('--')) throw new AcceptanceUsageError(`unexpected argument: ${token}`);
    const equals = token.indexOf('=');
    const name = equals === -1 ? token.slice(2) : token.slice(2, equals);
    let value = equals === -1 ? undefined : token.slice(equals + 1);
    if (!valueOptions.has(name)) throw new AcceptanceUsageError(`unknown option: --${name}`);
    if (value === undefined) {
      const next = argv[index + 1];
      if (next === undefined || next.startsWith('--')) {
        throw new AcceptanceUsageError(`--${name} requires a value`);
      }
      value = next;
      index += 1;
    }
    if (!isNonEmptyString(value)) throw new AcceptanceUsageError(`--${name} requires a non-empty value`);
    if (name === 'module') {
      parsed.modules.push(value);
    } else if (name === 'scenario') {
      if (parsed.scenario !== undefined) throw new AcceptanceUsageError('--scenario may only be given once');
      parsed.scenario = value;
    } else if (name === 'tarball') {
      if (parsed.tarball !== undefined) throw new AcceptanceUsageError('--tarball may only be given once');
      parsed.tarball = value;
    } else if (name === 'out') {
      if (parsed.out !== undefined) throw new AcceptanceUsageError('--out may only be given once');
      parsed.out = value;
    } else if (name === 'timeout') {
      if (parsed.timeout !== undefined) throw new AcceptanceUsageError('--timeout may only be given once');
      if (!/^[1-9][0-9]*$/.test(value)) throw new AcceptanceUsageError('--timeout requires a positive integer number of milliseconds');
      parsed.timeout = Number(value);
      if (!Number.isSafeInteger(parsed.timeout)) throw new AcceptanceUsageError('--timeout is out of range');
    }
  }
  return parsed;
}

function summarizeResult(result) {
  const lines = [];
  const modelName = result.model && result.model.name ? ` (${result.model.name})` : '';
  lines.push(`scenario: ${result.scenarioId} [${result.layer ?? 'unknown'}] model: ${result.model?.kind ?? 'unknown'}${modelName}`);
  if (result.verdict) {
    const tally = result.verdict.tally;
    lines.push(`verdict: ${result.verdict.verdict} (exit ${result.exitCode})`);
    lines.push(`checks: ${tally.total} total, ${tally.pass} pass, ${tally.fail} fail, ${tally['environment-invalid']} environment-invalid, ${tally.inconclusive} inconclusive`);
    lines.push(`evidence: ${MANIFEST_FILE_NAME} (${result.verdict.evidence.files.length} files)`);
  } else {
    lines.push(`verdict: not written (exit ${result.exitCode})`);
    lines.push(`checks: ${Array.isArray(result.checks) ? result.checks.length : 0}`);
  }
  if (Array.isArray(result.issues) && result.issues.length > 0) {
    lines.push('issues:');
    for (const issue of result.issues) {
      lines.push(`  [${issue.code}] ${issue.path || '-'}: ${issue.message}`);
    }
  }
  lines.push(`run dir: ${result.runDir}`);
  return `${lines.join('\n')}\n`;
}

/**
 * CLI entry point. Returns the process exit code: 0 pass, 1 fail/invalid verdict,
 * 2 environment-invalid or invocation error, 3 inconclusive.
 */
export async function main(argv = process.argv.slice(2), io = { stdout: process.stdout, stderr: process.stderr }) {
  let options;
  try {
    options = parseCli(argv);
  } catch (error) {
    io.stderr.write(`acceptance: ${redactText(errorMessage(error))}\n${USAGE}\n`);
    return 2;
  }
  if (options.help) {
    io.stdout.write(`${USAGE}\n`);
    return 0;
  }
  const root = io.root === undefined ? repoRoot : resolve(io.root);
  try {
    const scenarios = await loadScenarios({
      root,
      modulePaths: options.modules.map((modulePath) => resolve(modulePath)),
    });
    if (options.list) {
      if (options.json) {
        const listing = scenarios.map((scenario) => ({
          id: scenario.id,
          title: scenario.title,
          layer: scenario.layer,
          model: scenario.model,
          requires: scenario.requires,
        }));
        io.stdout.write(`${JSON.stringify(listing, null, 2)}\n`);
      } else {
        const lines = scenarios.map((scenario) => `${scenario.id}\t${scenario.layer}\t${scenario.model.kind}\t${scenario.title}`);
        io.stdout.write(lines.length === 0 ? '' : `${lines.join('\n')}\n`);
      }
      return 0;
    }
    if (options.scenario === undefined) {
      throw new AcceptanceUsageError('--scenario <id> is required (or use --list)');
    }
    const scenario = scenarios.find((entry) => entry.id === options.scenario);
    if (scenario === undefined) {
      const available = scenarios.length === 0 ? 'no scenarios found' : `available: ${scenarios.map((entry) => entry.id).join(', ')}`;
      throw new AcceptanceUsageError(`scenario not found: ${options.scenario} (${available})`);
    }

    const controller = new AbortController();
    const onSigint = () => controller.abort(new Error('interrupted by SIGINT'));
    const onSigterm = () => controller.abort(new Error('interrupted by SIGTERM'));
    process.on('SIGINT', onSigint);
    process.on('SIGTERM', onSigterm);
    let result;
    try {
      result = await runAcceptance({
        scenario,
        root,
        outDir: options.out === undefined ? undefined : resolve(options.out),
        tarball: options.tarball === undefined ? undefined : resolve(options.tarball),
        timeoutMs: options.timeout,
        signal: controller.signal,
      });
    } finally {
      process.off('SIGINT', onSigint);
      process.off('SIGTERM', onSigterm);
    }

    if (options.json) {
      io.stdout.write(`${JSON.stringify({
        scenarioId: result.scenarioId,
        runDir: result.runDir,
        exitCode: result.exitCode,
        verdictWritten: result.written,
        verdict: result.verdict,
        issues: result.issues,
      }, null, 2)}\n`);
    } else {
      io.stdout.write(summarizeResult(result));
    }
    return result.exitCode;
  } catch (error) {
    const usage = error instanceof AcceptanceUsageError;
    io.stderr.write(`acceptance: ${redactText(errorMessage(error))}\n`);
    if (usage) io.stderr.write(`${USAGE}\n`);
    return 2;
  }
}

if (isMain(import.meta.url)) {
  main().then(
    (code) => { process.exitCode = code; },
    (error) => {
      process.stderr.write(`acceptance: ${redactText(errorMessage(error))}\n`);
      process.exitCode = 2;
    },
  );
}
