import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { gzipSync } from 'node:zlib';
import {
  AcceptanceUsageError,
  EnvironmentError,
  loadScenarios,
  main as runMain,
  runAcceptance,
  validateScenario,
} from '../tools/acceptance/run.mjs';
import { validateRunDir } from '../tools/acceptance/validate.mjs';
import { validateVerdict } from '../tools/acceptance/lib/verdict.mjs';
import { verifyEvidenceManifest } from '../tools/acceptance/lib/evidence.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const RUN_CLI = path.join(REPO_ROOT, 'tools', 'acceptance', 'run.mjs');
const VALIDATE_CLI = path.join(REPO_ROOT, 'tools', 'acceptance', 'validate.mjs');
const FIXTURE_ARTIFACT_SHA = 'a'.repeat(64);
const GIT = Object.freeze({ commit: 'abcdef1234567', branch: 'test-branch', dirty: false });

function tempDir(t, prefix = 'bt-acceptance-') {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    try { fs.rmSync(directory, { recursive: true, force: true }); } catch { /* best effort */ }
  });
  return directory;
}

function makeFixture(t, { name = 'dsh-boost-teamwork', version = '0.1.0', files = ['lib'] } = {}) {
  const root = tempDir(t, 'bt-acceptance-root-');
  const pkg = { name, version, files };
  fs.writeFileSync(path.join(root, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`);
  fs.mkdirSync(path.join(root, 'lib'), { recursive: true });
  fs.writeFileSync(path.join(root, 'lib', 'hello.txt'), 'hello\n');
  return { root, pkg };
}

async function inspectFixtureArtifact({ pkg }) {
  return { name: pkg.name, version: pkg.version, sha256: FIXTURE_ARTIFACT_SHA };
}

async function execute(t, scenario, overrides = {}) {
  const { fixture: providedFixture, outRoot: providedOutRoot, ...runOptions } = overrides;
  const fixture = providedFixture ?? makeFixture(t);
  const outRoot = providedOutRoot ?? tempDir(t, 'bt-acceptance-out-');
  const result = await runAcceptance({
    scenario,
    root: fixture.root,
    outRoot,
    git: GIT,
    artifactInspector: inspectFixtureArtifact,
    ...runOptions,
  });
  return { fixture, outRoot, result };
}

function issueCodes(result) {
  return (result.issues ?? []).map((entry) => entry.code);
}

function assertValidVerdict(result) {
  assert.equal(result.written, true, `verdict was not written: ${JSON.stringify(result.issues)}`);
  assert.ok(result.verdict, 'verdict object expected');
  const validation = validateVerdict(result.verdict, { runDir: result.runDir });
  assert.deepEqual(validation.issues, []);
  const stored = JSON.parse(fs.readFileSync(path.join(result.runDir, 'verdict.json'), 'utf8'));
  assert.deepEqual(stored, result.verdict);
  assert.equal(stored.exitCode, result.exitCode);
  const manifest = JSON.parse(fs.readFileSync(path.join(result.runDir, 'evidence-manifest.json'), 'utf8'));
  assert.deepEqual(manifest, result.verdict.evidence);
  assert.deepEqual(verifyEvidenceManifest(manifest, result.runDir), { ok: true, issues: [] });
  return stored;
}

function listFiles(directory, prefix = '') {
  const collected = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) collected.push(...listFiles(full, rel));
    else collected.push({ rel, full });
  }
  return collected;
}

function assertNoBytesInRun(runDir, needle) {
  const needleBytes = Buffer.from(needle, 'utf8');
  for (const file of listFiles(runDir)) {
    const content = fs.readFileSync(file.full);
    assert.equal(content.includes(needleBytes), false, `secret bytes leaked into ${file.rel}`);
  }
}

function sha256(content) {
  return createHash('sha256').update(content).digest('hex');
}

function spawnCli(script, args, options = {}) {
  return spawnSync(process.execPath, [script, ...args], {
    encoding: 'utf8',
    timeout: 60_000,
    ...options,
  });
}

function tarHeader({ name, size, type = '0' }) {
  const header = Buffer.alloc(512, 0);
  header.write(name, 0, 100, 'utf8');
  header.write('0000644\0', 100, 8, 'ascii');
  header.write('0000000\0', 108, 8, 'ascii');
  header.write('0000000\0', 116, 8, 'ascii');
  header.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
  header.write('00000000000\0', 136, 12, 'ascii');
  header.fill(0x20, 148, 156);
  header.write(type, 156, 1, 'ascii');
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  let checksum = 0;
  for (const byte of header) checksum += byte;
  header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  return header;
}

function buildTgz(entries) {
  const chunks = [];
  for (const entry of entries) {
    const content = Buffer.from(entry.content ?? '', 'utf8');
    chunks.push(tarHeader({ name: entry.name, size: content.length, type: entry.type ?? '0' }));
    if (content.length > 0) {
      const padded = Buffer.alloc(Math.ceil(content.length / 512) * 512, 0);
      content.copy(padded);
      chunks.push(padded);
    }
  }
  chunks.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(chunks));
}

function captureIo() {
  const capture = {
    stdout: '',
    stderr: '',
  };
  capture.io = {
    stdout: { write: (chunk) => { capture.stdout += String(chunk); } },
    stderr: { write: (chunk) => { capture.stderr += String(chunk); } },
  };
  return capture;
}

test('passing scenario writes a validated verdict with recorded evidence and metadata', async (t) => {
  const scenario = {
    id: 'basic.pass',
    title: 'Basic passing scenario',
    layer: 'deterministic',
    model: { kind: 'none' },
    requires: { dsh: false },
    async run(ctx) {
      const citation = ctx.record('proof/value', { answer: 42 });
      ctx.check('value.is.42', {
        title: 'answer is 42',
        expected: 42,
        actual: 42,
        evidence: [citation],
      });
      return { ignored: true };
    },
  };
  const { result } = await execute(t, scenario);
  assert.equal(result.exitCode, 0);
  assert.equal(result.ok, true);
  const stored = assertValidVerdict(result);
  assert.equal(stored.verdict, 'pass');
  assert.equal(stored.scenario, 'basic.pass');
  assert.equal(stored.layer, 'deterministic');
  assert.deepEqual(stored.model, { kind: 'none' });
  assert.equal(stored.versions.node, process.version);
  assert.equal(stored.versions.plugin, '0.1.0');
  assert.equal(stored.versions.dsh, 'not-required');
  assert.deepEqual(stored.artifact, {
    name: 'dsh-boost-teamwork',
    version: '0.1.0',
    sha256: FIXTURE_ARTIFACT_SHA,
  });
  assert.deepEqual(stored.git, GIT);
  assert.match(stored.timestamps.startedAt, /^\d{4}-\d{2}-\d{2}T.*Z$/);
  assert.match(stored.timestamps.finishedAt, /^\d{4}-\d{2}-\d{2}T.*Z$/);
  assert.equal(stored.environment.status, 'valid');
  assert.equal(stored.environment.details.requiresDsh, false);
  assert.equal(stored.environment.details.artifactSource, 'injected');
  assert.equal(stored.checks.length, 1);
  assert.equal(stored.checks[0].id, 'value.is.42');
  assert.equal(stored.checks[0].status, 'pass');
  assert.deepEqual(stored.checks[0].evidence, ['evidence/proof/value.json']);
  assert.deepEqual(stored.tally, { total: 1, pass: 1, fail: 0, 'environment-invalid': 0, inconclusive: 0 });
  assert.ok(stored.evidence.files.some((file) => file.path === 'evidence/proof/value.json'));
  const recorded = JSON.parse(fs.readFileSync(path.join(result.runDir, 'evidence', 'proof', 'value.json'), 'utf8'));
  assert.deepEqual(recorded, { answer: 42 });
  assert.equal(fs.existsSync(path.join(result.runDir, 'verdict.json')), true);
  const validated = validateRunDir(result.runDir);
  assert.equal(validated.ok, true);
  assert.equal(validated.exitCode, 0);
  assert.equal(validated.storedStatus, 'pass');
});

test('pass checks without evidence or with missing/bad citations never produce a verdict', async (t) => {
  const noEvidence = {
    id: 'citation.none',
    title: 'No evidence',
    layer: 'deterministic',
    model: { kind: 'none' },
    async run(ctx) {
      ctx.check('pass.without.evidence', { expected: 1, actual: 1 });
    },
  };
  const first = await execute(t, noEvidence);
  assert.equal(first.result.exitCode, 1);
  assert.equal(first.result.written, false);
  assert.equal(first.result.verdict, null);
  assert.ok(issueCodes(first.result).includes('CHECK_PASS_WITHOUT_EVIDENCE'));
  assert.equal(fs.existsSync(path.join(first.result.runDir, 'verdict.json')), false);
  assert.equal(fs.existsSync(path.join(first.result.runDir, 'evidence-manifest.json')), true);

  const missingCitation = {
    id: 'citation.missing',
    title: 'Missing citation',
    layer: 'deterministic',
    model: { kind: 'none' },
    async run(ctx) {
      ctx.record('proof', { ok: true });
      ctx.check('pass.with.missing', { expected: 1, actual: 1, evidence: ['evidence/missing.json'] });
    },
  };
  const second = await execute(t, missingCitation);
  assert.equal(second.result.exitCode, 1);
  assert.equal(second.result.written, false);
  assert.ok(issueCodes(second.result).includes('CITATION_NOT_IN_MANIFEST'));
  assert.equal(fs.existsSync(path.join(second.result.runDir, 'verdict.json')), false);

  const badCitation = {
    id: 'citation.escape',
    title: 'Escaping citation',
    layer: 'deterministic',
    model: { kind: 'none' },
    async run(ctx) {
      ctx.check('pass.with.escape', { expected: 1, actual: 1, evidence: ['../escape.json'] });
    },
  };
  const third = await execute(t, badCitation);
  assert.equal(third.result.exitCode, 1);
  assert.equal(third.result.written, false);
  assert.ok(issueCodes(third.result).includes('PATH_TRAVERSAL'));
  assert.equal(fs.existsSync(path.join(third.result.runDir, 'verdict.json')), false);
});

test('explicit fail check writes a valid fail verdict with exit 1', async (t) => {
  const scenario = {
    id: 'explicit.fail',
    title: 'Explicit failure',
    layer: 'deterministic',
    model: { kind: 'none' },
    async run(ctx) {
      const citation = ctx.record('proof', { observed: 'bad' });
      ctx.check('observed.value', {
        status: 'fail',
        expected: 'good',
        actual: 'bad',
        evidence: [citation],
      });
    },
  };
  const { result } = await execute(t, scenario);
  assert.equal(result.exitCode, 1);
  assert.equal(result.written, true);
  const stored = assertValidVerdict(result);
  assert.equal(stored.verdict, 'fail');
  assert.equal(stored.checks[0].status, 'fail');
  const validated = validateRunDir(result.runDir);
  assert.equal(validated.ok, true);
  assert.equal(validated.exitCode, 0);
  assert.equal(validated.storedStatus, 'fail');
});

test('duplicate check ids fail verdict construction without writing a verdict', async (t) => {
  const scenario = {
    id: 'duplicate.check',
    title: 'Duplicate check id',
    layer: 'deterministic',
    model: { kind: 'none' },
    async run(ctx) {
      const citation = ctx.record('proof', { ok: true });
      ctx.check('duplicate', { expected: true, actual: true, evidence: [citation] });
      ctx.check('duplicate', { expected: true, actual: true, evidence: [citation] });
    },
  };
  const { result } = await execute(t, scenario);
  assert.equal(result.exitCode, 1);
  assert.equal(result.written, false);
  assert.equal(result.verdict, null);
  assert.ok(issueCodes(result).includes('CHECK_ID_DUPLICATE'));
  assert.equal(fs.existsSync(path.join(result.runDir, 'verdict.json')), false);
});

test('unexpected throw records a threw fail check and runs deferred cleanup', async (t) => {
  const order = [];
  const scenario = {
    id: 'scenario.throws',
    title: 'Unexpected throw',
    layer: 'deterministic',
    model: { kind: 'none' },
    async run(ctx) {
      ctx.defer(() => order.push('cleanup'));
      throw new Error('kaboom from scenario');
    },
  };
  const { result } = await execute(t, scenario);
  assert.equal(result.exitCode, 1);
  assert.deepEqual(order, ['cleanup']);
  const stored = assertValidVerdict(result);
  assert.equal(stored.verdict, 'fail');
  const thrown = stored.checks.find((check) => check.id === 'scenario.error');
  assert.ok(thrown, 'expected scenario.error check');
  assert.equal(thrown.status, 'fail');
  assert.equal(thrown.threw, true);
  assert.match(thrown.error, /kaboom from scenario/);
  assert.equal(thrown.evidence.length, 1);
  assert.ok(stored.evidence.files.some((file) => file.path === thrown.evidence[0]));
  assert.equal(stored.checks.some((check) => check.id === 'scenario.no-checks'), false);
});

test('EnvironmentError writes an environment-invalid verdict with a non-thrown check and exit 2', async (t) => {
  let cleaned = false;
  const scenario = {
    id: 'scenario.environment',
    title: 'Environment invalid',
    layer: 'deterministic',
    model: { kind: 'none' },
    async run(ctx) {
      ctx.defer(() => { cleaned = true; });
      throw new EnvironmentError('sandbox unavailable', { phase: 'start' });
    },
  };
  const { result } = await execute(t, scenario);
  assert.equal(result.exitCode, 2);
  assert.equal(cleaned, true);
  const stored = assertValidVerdict(result);
  assert.equal(stored.verdict, 'environment-invalid');
  assert.equal(stored.environment.status, 'environment-invalid');
  assert.ok(Array.isArray(stored.environment.issues));
  assert.equal(stored.environment.issues.length, 1);
  assert.match(stored.environment.issues[0], /sandbox unavailable/);
  const envCheck = stored.checks.find((check) => check.id === 'environment.error');
  assert.ok(envCheck, 'expected environment.error check');
  assert.equal(envCheck.status, 'environment-invalid');
  assert.equal(envCheck.threw, undefined);
  assert.equal(envCheck.error, undefined);
  assert.deepEqual(envCheck.actual.details, { phase: 'start' });
  assert.equal(envCheck.evidence.length, 1);
  const validated = validateRunDir(result.runDir);
  assert.equal(validated.ok, true);
  assert.equal(validated.storedStatus, 'environment-invalid');
});

test('an explicit non-thrown environment-invalid check yields exit 2', async (t) => {
  const scenario = {
    id: 'check.environment',
    title: 'Explicit environment check',
    layer: 'deterministic',
    model: { kind: 'none' },
    async run(ctx) {
      const citation = ctx.record('env', { reachable: false });
      ctx.check('environment.reachable', {
        status: 'environment-invalid',
        expected: 'reachable',
        actual: 'unreachable',
        evidence: [citation],
      });
    },
  };
  const { result } = await execute(t, scenario);
  assert.equal(result.exitCode, 2);
  const stored = assertValidVerdict(result);
  assert.equal(stored.verdict, 'environment-invalid');
  assert.equal(stored.checks[0].status, 'environment-invalid');
});

test('a scenario returning without any explicit check fails with exit 1', async (t) => {
  const scenario = {
    id: 'no.checks',
    title: 'No checks',
    layer: 'deterministic',
    model: { kind: 'none' },
    async run() {
      return 'pretending to pass';
    },
  };
  const { result } = await execute(t, scenario);
  assert.equal(result.exitCode, 1);
  const stored = assertValidVerdict(result);
  assert.equal(stored.verdict, 'fail');
  const noChecks = stored.checks.find((check) => check.id === 'scenario.no-checks');
  assert.ok(noChecks, 'expected scenario.no-checks check');
  assert.equal(noChecks.status, 'fail');
});

test('deferred cleanup runs LIFO and cleanup failure adds a fail check without rewriting checks', async (t) => {
  const order = [];
  const scenario = {
    id: 'cleanup.lifo',
    title: 'Cleanup order',
    layer: 'deterministic',
    model: { kind: 'none' },
    async run(ctx) {
      const citation = ctx.record('proof', { ok: true });
      ctx.check('pass.before.cleanup', { expected: true, actual: true, evidence: [citation] });
      ctx.defer(() => order.push('first'));
      ctx.defer(() => order.push('second'));
      ctx.defer(() => order.push('third'));
    },
  };
  const passing = await execute(t, scenario);
  assert.equal(passing.result.exitCode, 0);
  assert.deepEqual(order, ['third', 'second', 'first']);
  assertValidVerdict(passing.result);

  let firstCleanupRan = false;
  const failingCleanup = {
    id: 'cleanup.throws',
    title: 'Cleanup throws',
    layer: 'deterministic',
    model: { kind: 'none' },
    async run(ctx) {
      const citation = ctx.record('proof', { ok: true });
      ctx.check('pass.before.cleanup', { expected: true, actual: true, evidence: [citation] });
      ctx.defer(() => { firstCleanupRan = true; });
      ctx.defer(async () => { throw new Error('cleanup exploded'); });
    },
  };
  const failing = await execute(t, failingCleanup);
  assert.equal(failing.result.exitCode, 1);
  assert.equal(firstCleanupRan, true);
  const stored = assertValidVerdict(failing.result);
  assert.equal(stored.verdict, 'fail');
  const original = stored.checks.find((check) => check.id === 'pass.before.cleanup');
  assert.equal(original.status, 'pass');
  assert.equal(original.threw, undefined);
  const cleanupCheck = stored.checks.find((check) => check.id === 'cleanup.error');
  assert.ok(cleanupCheck, 'expected cleanup.error check');
  assert.equal(cleanupCheck.status, 'fail');
  assert.match(cleanupCheck.actual.message, /cleanup exploded/);
  assert.equal(cleanupCheck.evidence.length, 1);
  assert.ok(stored.evidence.files.some((file) => file.path === cleanupCheck.evidence[0]));
});

test('registered secrets and secret-named keys are redacted from evidence, checks and errors', async (t) => {
  const secret = 'opaque-registered-secret-987654321';
  const scenario = {
    id: 'redaction.pass',
    title: 'Redaction',
    layer: 'deterministic',
    model: { kind: 'none' },
    async run(ctx) {
      ctx.registerSecret(secret);
      const citation = ctx.record('secrets', {
        note: `value ${secret} end`,
        apiKey: 'plain-api-key-value',
        token: 'plain-token-value',
        nested: { password: 'plain-password-value' },
        flag: true,
      });
      ctx.check('redacted.check', {
        title: `title ${secret}`,
        expected: `value ${secret} end`,
        actual: `value ${secret} end`,
        evidence: [citation],
      });
      ctx.defer(() => { throw new Error(`cleanup leaked ${secret}`); });
    },
  };
  const { result } = await execute(t, scenario);
  assert.equal(result.exitCode, 1);
  const stored = assertValidVerdict(result);
  assertNoBytesInRun(result.runDir, secret);
  assertNoBytesInRun(result.runDir, 'plain-api-key-value');
  assertNoBytesInRun(result.runDir, 'plain-token-value');
  assertNoBytesInRun(result.runDir, 'plain-password-value');
  const evidence = JSON.parse(fs.readFileSync(path.join(result.runDir, 'evidence', 'secrets.json'), 'utf8'));
  assert.equal(evidence.note, 'value [REDACTED] end');
  assert.equal(evidence.apiKey, '[REDACTED]');
  assert.equal(evidence.token, '[REDACTED]');
  assert.equal(evidence.nested.password, '[REDACTED]');
  assert.equal(evidence.flag, true);
  const check = stored.checks.find((entry) => entry.id === 'redacted.check');
  assert.match(check.title, /\[REDACTED\]/);
  assert.equal(check.expected, 'value [REDACTED] end');
  assert.equal(check.actual, 'value [REDACTED] end');
  assertNoBytesInRun(result.runDir, secret);
  const cleanupCheck = stored.checks.find((entry) => entry.id === 'cleanup.error');
  assert.match(cleanupCheck.actual.message, /\[REDACTED\]/);
  assertNoBytesInRun(result.runDir, secret);

  const secondSecret = 'second-opaque-secret-123456789';
  const throwing = {
    id: 'redaction.throw',
    title: 'Redaction throw',
    layer: 'deterministic',
    model: { kind: 'none' },
    async run(ctx) {
      ctx.registerSecret(secondSecret);
      throw new Error(`boom ${secondSecret}`);
    },
  };
  const second = await execute(t, throwing);
  assert.equal(second.result.exitCode, 1);
  const secondStored = assertValidVerdict(second.result);
  const thrown = secondStored.checks.find((entry) => entry.id === 'scenario.error');
  assert.match(thrown.error, /\[REDACTED\]/);
  assertNoBytesInRun(second.result.runDir, secondSecret);

  const thirdSecret = 'third-opaque-secret-123456789';
  const envError = {
    id: 'redaction.environment',
    title: 'Redaction environment',
    layer: 'deterministic',
    model: { kind: 'none' },
    async run(ctx) {
      ctx.registerSecret(thirdSecret);
      throw new EnvironmentError(`missing ${thirdSecret}`, { token: thirdSecret });
    },
  };
  const third = await execute(t, envError);
  assert.equal(third.result.exitCode, 2);
  const thirdStored = assertValidVerdict(third.result);
  const envCheck = thirdStored.checks.find((entry) => entry.id === 'environment.error');
  assert.match(envCheck.actual.message, /\[REDACTED\]/);
  assert.equal(envCheck.actual.details.token, '[REDACTED]');
  assertNoBytesInRun(third.result.runDir, thirdSecret);
});

test('evidence names are sanitized and binary artifact paths stay inside the run evidence directory', async (t) => {
  const scenario = {
    id: 'evidence.paths',
    title: 'Evidence path safety',
    layer: 'deterministic',
    model: { kind: 'none' },
    async run(ctx) {
      const citation = ctx.record('../../escape/secret name', { ok: true });
      const binaryPath = ctx.artifactPath('../../captures/pixel shot.bin');
      fs.writeFileSync(binaryPath, Buffer.from([0, 1, 2, 255]));
      ctx.check('paths', {
        expected: ['evidence/escape/secret-name.json', 'evidence/captures/pixel-shot.bin'],
        actual: [citation, 'evidence/captures/pixel-shot.bin'],
        evidence: [citation, 'evidence/captures/pixel-shot.bin'],
      });
      assert.equal(citation, 'evidence/escape/secret-name.json');
      const rel = path.relative(ctx.runDir, binaryPath).split(path.sep).join('/');
      assert.equal(rel, 'evidence/captures/pixel-shot.bin');
      assert.ok(binaryPath.startsWith(path.join(ctx.runDir, 'evidence')));
      const duplicateRejected = (() => {
        try {
          ctx.record('same-name', { first: true });
          ctx.record('same-name', { second: true });
          return false;
        } catch {
          return true;
        }
      })();
      assert.equal(duplicateRejected, true);
      const duplicateCitation = ctx.record('duplicate-proof', { duplicateRejected });
      ctx.check('duplicate.record.rejected', {
        expected: true,
        actual: duplicateRejected,
        evidence: [duplicateCitation],
      });
    },
  };
  const { result } = await execute(t, scenario);
  assert.equal(result.exitCode, 0, JSON.stringify(result.issues));
  const stored = assertValidVerdict(result);
  assert.ok(stored.evidence.files.some((file) => file.path === 'evidence/captures/pixel-shot.bin'));
  const bytes = fs.readFileSync(path.join(result.runDir, 'evidence', 'captures', 'pixel-shot.bin'));
  assert.deepEqual([...bytes], [0, 1, 2, 255]);
  const sameName = JSON.parse(fs.readFileSync(path.join(result.runDir, 'evidence', 'same-name.json'), 'utf8'));
  assert.deepEqual(sameName, { first: true });
});

test('scenario timeout aborts the signal, records a timeout fail check and runs cleanup', async (t) => {
  const events = [];
  const scenario = {
    id: 'scenario.timeout',
    title: 'Timeout',
    layer: 'deterministic',
    model: { kind: 'none' },
    async run(ctx) {
      ctx.signal.addEventListener('abort', () => events.push('aborted'));
      ctx.defer(() => events.push('cleaned'));
      await new Promise(() => {});
    },
  };
  const { result } = await execute(t, scenario, { timeoutMs: 80 });
  assert.equal(result.exitCode, 1);
  assert.deepEqual(events, ['aborted', 'cleaned']);
  const stored = assertValidVerdict(result);
  assert.equal(stored.verdict, 'fail');
  const timeoutCheck = stored.checks.find((check) => check.id === 'scenario.timeout');
  assert.ok(timeoutCheck, 'expected scenario.timeout check');
  assert.equal(timeoutCheck.status, 'fail');
  assert.match(timeoutCheck.actual.message, /timed out after 80ms/);
  assert.equal(timeoutCheck.evidence.length, 1);
});

test('DSH requirement records the resolved version and missing DSH is environment-invalid exit 2', async (t) => {
  const withVersion = {
    id: 'dsh.required',
    title: 'Requires DSH',
    layer: 'deterministic',
    model: { kind: 'none' },
    requires: { dsh: true },
    async run(ctx) {
      const citation = ctx.record('proof', { ok: true });
      ctx.check('dsh.ok', { expected: true, actual: true, evidence: [citation] });
    },
  };
  const first = await execute(t, withVersion, { dshVersion: '0.4.0-rc.2' });
  assert.equal(first.result.exitCode, 0, JSON.stringify(first.result.issues));
  const storedFirst = assertValidVerdict(first.result);
  assert.equal(storedFirst.versions.dsh, '0.4.0-rc.2');
  assert.equal(storedFirst.environment.details.requiresDsh, true);

  let scenarioRan = false;
  const missing = {
    id: 'dsh.missing',
    title: 'Missing DSH',
    layer: 'deterministic',
    model: { kind: 'none' },
    requires: { dsh: true },
    async run() {
      scenarioRan = true;
    },
  };
  const second = await execute(t, missing, { env: {} });
  assert.equal(second.result.exitCode, 2);
  assert.equal(scenarioRan, false);
  const storedSecond = assertValidVerdict(second.result);
  assert.equal(storedSecond.verdict, 'environment-invalid');
  assert.equal(storedSecond.environment.status, 'environment-invalid');
  const dshCheck = storedSecond.checks.find((check) => check.id === 'environment.dsh');
  assert.ok(dshCheck, 'expected environment.dsh check');
  assert.equal(dshCheck.status, 'environment-invalid');
  assert.equal(dshCheck.threw, undefined);
  assert.equal(dshCheck.evidence.length, 1);
});

test('tarball verification rejects an unverified tarball and accepts a verified fixture tarball', async (t) => {
  const fixture = makeFixture(t);
  const badTarball = path.join(tempDir(t, 'bt-acceptance-bad-'), 'bad.tgz');
  fs.writeFileSync(badTarball, 'this is not a tarball');
  let scenarioRan = false;
  const scenario = {
    id: 'artifact.tarball',
    title: 'Artifact verification',
    layer: 'deterministic',
    model: { kind: 'none' },
    async run(ctx) {
      scenarioRan = true;
      const citation = ctx.record('artifact', { artifact: ctx.artifact });
      ctx.check('artifact.recorded', { expected: true, actual: ctx.tarball !== null, evidence: [citation] });
    },
  };
  const rejected = await execute(t, scenario, {
    fixture,
    tarball: badTarball,
    artifactInspector: undefined,
  });
  assert.equal(rejected.result.exitCode, 2);
  assert.equal(rejected.result.written, false);
  assert.equal(rejected.result.verdict, null);
  assert.equal(scenarioRan, false);
  assert.ok(issueCodes(rejected.result).includes('ENVIRONMENT_INVALID'));
  assert.equal(fs.existsSync(path.join(rejected.result.runDir, 'verdict.json')), false);
  const envErrorFile = path.join(rejected.result.runDir, 'evidence', 'environment-error.json');
  assert.equal(fs.existsSync(envErrorFile), true);
  assert.equal(JSON.parse(fs.readFileSync(envErrorFile, 'utf8')).phase, 'artifact');

  const tarFixture = makeFixture(t, { name: 'fixture-plugin', version: '1.2.3' });
  const packageJsonText = fs.readFileSync(path.join(tarFixture.root, 'package.json'), 'utf8');
  const tgzPath = path.join(tempDir(t, 'bt-acceptance-tgz-'), 'fixture-1.2.3.tgz');
  fs.writeFileSync(tgzPath, buildTgz([
    { name: 'package/package.json', content: packageJsonText },
    { name: 'package/lib/hello.txt', content: 'hello\n' },
    { name: 'package/lib/', type: '5' },
  ]));
  const tgzSha = sha256(fs.readFileSync(tgzPath));
  let observed = null;
  const verifiedScenario = {
    id: 'artifact.verified',
    title: 'Verified tarball',
    layer: 'deterministic',
    model: { kind: 'none' },
    async run(ctx) {
      observed = { tarball: ctx.tarball, artifact: ctx.artifact };
      const citation = ctx.record('artifact', { artifact: ctx.artifact });
      ctx.check('artifact.identity', {
        expected: { name: 'fixture-plugin', version: '1.2.3', sha256: tgzSha },
        actual: ctx.artifact,
        evidence: [citation],
      });
    },
  };
  const verified = await execute(t, verifiedScenario, {
    fixture: tarFixture,
    tarball: tgzPath,
    artifactInspector: undefined,
  });
  assert.equal(verified.result.exitCode, 0, JSON.stringify(verified.result.issues));
  const stored = assertValidVerdict(verified.result);
  assert.equal(observed.tarball, path.resolve(tgzPath));
  assert.deepEqual(observed.artifact, { name: 'fixture-plugin', version: '1.2.3', sha256: tgzSha });
  assert.deepEqual(stored.artifact, { name: 'fixture-plugin', version: '1.2.3', sha256: tgzSha });
  assert.equal(stored.environment.details.artifactSource, 'tarball');
  assert.equal(stored.versions.plugin, '1.2.3');
});

test('existing output directories are rejected and stale verdicts are never overwritten', async (t) => {
  const fixture = makeFixture(t);
  const outRoot = tempDir(t, 'bt-acceptance-out-');
  const explicitOut = path.join(outRoot, 'explicit-run');
  const scenario = {
    id: 'fresh.dir',
    title: 'Fresh directory',
    layer: 'deterministic',
    model: { kind: 'none' },
    async run(ctx) {
      const citation = ctx.record('proof', { ok: true });
      ctx.check('fresh.ok', { expected: true, actual: true, evidence: [citation] });
    },
  };
  const first = await runAcceptance({
    scenario,
    root: fixture.root,
    outDir: explicitOut,
    git: GIT,
    artifactInspector: inspectFixtureArtifact,
  });
  assert.equal(first.exitCode, 0);
  const verdictText = fs.readFileSync(path.join(explicitOut, 'verdict.json'), 'utf8');
  await assert.rejects(
    runAcceptance({
      scenario,
      root: fixture.root,
      outDir: explicitOut,
      git: GIT,
      artifactInspector: inspectFixtureArtifact,
    }),
    (error) => error instanceof AcceptanceUsageError && /already exists/.test(error.message),
  );
  assert.equal(fs.readFileSync(path.join(explicitOut, 'verdict.json'), 'utf8'), verdictText);

  const emptyOut = path.join(outRoot, 'empty-existing');
  fs.mkdirSync(emptyOut);
  await assert.rejects(
    runAcceptance({
      scenario,
      root: fixture.root,
      outDir: emptyOut,
      git: GIT,
      artifactInspector: inspectFixtureArtifact,
    }),
    (error) => error instanceof AcceptanceUsageError && /already exists/.test(error.message),
  );
  assert.equal(fs.existsSync(path.join(emptyOut, 'verdict.json')), false);

  const generatedRoot = tempDir(t, 'bt-acceptance-generated-');
  const runA = await runAcceptance({
    scenario,
    root: fixture.root,
    outRoot: generatedRoot,
    git: GIT,
    artifactInspector: inspectFixtureArtifact,
  });
  const runB = await runAcceptance({
    scenario,
    root: fixture.root,
    outRoot: generatedRoot,
    git: GIT,
    artifactInspector: inspectFixtureArtifact,
  });
  assert.equal(runA.exitCode, 0);
  assert.equal(runB.exitCode, 0);
  assert.notEqual(runA.runDir, runB.runDir);
  assert.ok(runA.runDir.startsWith(path.resolve(generatedRoot)));
  assert.ok(runB.runDir.startsWith(path.resolve(generatedRoot)));
});

test('validate CLI accepts a valid verdict, rejects byte tampering and reports missing verdicts', async (t) => {
  const scenario = {
    id: 'validate.cli',
    title: 'Validate CLI',
    layer: 'deterministic',
    model: { kind: 'none' },
    async run(ctx) {
      const citation = ctx.record('proof', { ok: true });
      ctx.check('validate.ok', { expected: true, actual: true, evidence: [citation] });
    },
  };
  const { result } = await execute(t, scenario);
  assert.equal(result.exitCode, 0);

  const okRun = spawnCli(VALIDATE_CLI, [result.runDir]);
  assert.equal(okRun.status, 0, okRun.stderr);
  assert.equal(okRun.stderr, '');
  assert.match(okRun.stdout, /validate: OK/);
  assert.match(okRun.stdout, /assertions are not re-executed/);

  const evidenceFile = path.join(result.runDir, 'evidence', 'proof.json');
  fs.appendFileSync(evidenceFile, ' ');
  const tampered = spawnCli(VALIDATE_CLI, [result.runDir]);
  assert.equal(tampered.status, 1);
  assert.equal(tampered.stdout, '');
  assert.match(tampered.stderr, /validate: INVALID/);
  assert.match(tampered.stderr, /MANIFEST_(HASH|BYTES)_MISMATCH/);
  const direct = validateRunDir(result.runDir);
  assert.equal(direct.exitCode, 1);
  assert.equal(direct.ok, false);

  const missingDir = tempDir(t, 'bt-acceptance-empty-');
  const missing = spawnCli(VALIDATE_CLI, [missingDir]);
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /validate: ERROR/);
  assert.match(missing.stderr, /verdict\.json/);

  const missingArgument = spawnCli(VALIDATE_CLI, []);
  assert.equal(missingArgument.status, 2);
  assert.match(missingArgument.stderr, /expected exactly one run directory/);

  const parsed = JSON.parse(spawnCli(VALIDATE_CLI, [result.runDir, '--json']).stdout);
  assert.equal(parsed.exitCode, 1);
  assert.equal(parsed.ok, false);
  assert.ok(parsed.issues.length > 0);
});

test('validate CLI accepts a structurally valid fail verdict and rejects manifest/seq tampering', async (t) => {
  const scenario = {
    id: 'validate.seq',
    title: 'Validate seq',
    layer: 'deterministic',
    model: { kind: 'none' },
    async run(ctx) {
      const events = ctx.record('events/run', { events: [{ seq: 7, type: 'complete' }] });
      ctx.check('events.seq', { expected: 7, actual: 7, evidence: [`${events}#seq=7`] });
    },
  };
  const { result } = await execute(t, scenario);
  assert.equal(result.exitCode, 0, JSON.stringify(result.issues));
  assertValidVerdict(result);
  const okRun = spawnCli(VALIDATE_CLI, [result.runDir]);
  assert.equal(okRun.status, 0, okRun.stderr);

  const eventsPath = path.join(result.runDir, 'evidence', 'events', 'run.json');
  fs.writeFileSync(eventsPath, fs.readFileSync(eventsPath, 'utf8').replace('"seq": 7', '"seq": 8'));
  const tamperedSeq = spawnCli(VALIDATE_CLI, [result.runDir]);
  assert.equal(tamperedSeq.status, 1);
  assert.match(tamperedSeq.stderr, /MANIFEST_HASH_MISMATCH|CITATION_UNMATCHED_SEQ/);

  const manifestPath = path.join(result.runDir, 'evidence-manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  manifest.files[0].sha256 = '0'.repeat(64);
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  const tamperedManifest = spawnCli(VALIDATE_CLI, [result.runDir]);
  assert.equal(tamperedManifest.status, 1);
  assert.match(tamperedManifest.stderr, /EVIDENCE_MANIFEST_MISMATCH/);

  const missingSeqScenario = {
    id: 'validate.missing.seq',
    title: 'Missing seq',
    layer: 'deterministic',
    model: { kind: 'none' },
    async run(ctx) {
      const events = ctx.record('events/run', { events: [{ seq: 7, type: 'complete' }] });
      ctx.check('events.missing', { expected: 99, actual: 99, evidence: [`${events}#seq=99`] });
    },
  };
  const missingSeq = await execute(t, missingSeqScenario);
  assert.equal(missingSeq.result.exitCode, 1);
  assert.equal(missingSeq.result.written, false);
  assert.ok(issueCodes(missingSeq.result).includes('CITATION_UNMATCHED_SEQ'));
  assert.equal(fs.existsSync(path.join(missingSeq.result.runDir, 'verdict.json')), false);

  const failScenario = {
    id: 'validate.fail',
    title: 'Valid fail verdict',
    layer: 'deterministic',
    model: { kind: 'none' },
    async run(ctx) {
      const citation = ctx.record('proof', { ok: false });
      ctx.check('expected.failure', { status: 'fail', expected: true, actual: false, evidence: [citation] });
    },
  };
  const failing = await execute(t, failScenario);
  assert.equal(failing.result.exitCode, 1);
  assertValidVerdict(failing.result);
  const failValidate = spawnCli(VALIDATE_CLI, [failing.result.runDir]);
  assert.equal(failValidate.status, 0, failValidate.stderr);
  assert.match(failValidate.stdout, /stored verdict: fail/);
});

test('scenario module loading and CLI list/missing-id behavior', async (t) => {
  const emptyRoot = tempDir(t, 'bt-acceptance-noscenarios-');
  assert.deepEqual(await loadScenarios({ root: emptyRoot }), []);

  const capture = captureIo();
  assert.equal(await runMain(['--list'], { ...capture.io, root: emptyRoot }), 0);
  assert.equal(capture.stdout, '');
  assert.equal(capture.stderr, '');

  const missingId = captureIo();
  assert.equal(await runMain(['--scenario', 'missing'], { ...missingId.io, root: emptyRoot }), 2);
  assert.match(missingId.stderr, /scenario not found: missing/);
  assert.match(missingId.stderr, /no scenarios found/);

  const moduleDir = tempDir(t, 'bt-acceptance-modules-');
  const markerPath = path.join(moduleDir, 'scenario-ran.txt');
  const modulePath = path.join(moduleDir, 'cli-scenario.mjs');
  const moduleSource = [
    "import fs from 'node:fs';",
    'export default {',
    "  id: 'cli.pass',",
    "  title: 'CLI pass scenario',",
    "  layer: 'deterministic',",
    "  model: { kind: 'none' },",
    '  async run(ctx) {',
    `    fs.writeFileSync(${JSON.stringify(markerPath)}, 'ran');`,
    "    const citation = ctx.record('cli-proof', { ok: true });",
    "    ctx.check('cli.ok', { expected: true, actual: true, evidence: [citation] });",
    '  },',
    '};',
    '',
  ].join('\n');
  fs.writeFileSync(modulePath, moduleSource);

  const listed = spawnCli(RUN_CLI, ['--list', '--module', modulePath]);
  assert.equal(listed.status, 0, listed.stderr);
  assert.match(listed.stdout, /^cli\.pass\tdeterministic\tnone\tCLI pass scenario$/m);
  const listedJson = spawnCli(RUN_CLI, ['--list', '--json', '--module', modulePath]);
  assert.equal(listedJson.status, 0, listedJson.stderr);
  const listing = JSON.parse(listedJson.stdout);
  assert.equal(listing.length, 1);
  assert.equal(listing[0].id, 'cli.pass');
  assert.equal(listing[0].layer, 'deterministic');
  assert.deepEqual(listing[0].model, { kind: 'none' });

  const noMatch = spawnCli(RUN_CLI, ['--scenario', 'nope', '--module', modulePath]);
  assert.equal(noMatch.status, 2);
  assert.match(noMatch.stderr, /scenario not found: nope/);
  assert.match(noMatch.stderr, /available: cli\.pass/);

  const help = spawnCli(RUN_CLI, ['--help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /^Usage:/);

  const unknown = spawnCli(RUN_CLI, ['--bogus']);
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /unknown option: --bogus/);

  const tarballDir = tempDir(t, 'bt-acceptance-cli-tarball-');
  const missingTarball = path.join(tarballDir, 'missing.tgz');
  const cliOut = path.join(tempDir(t, 'bt-acceptance-cli-out-'), 'run');
  const cliRun = spawnCli(RUN_CLI, [
    '--scenario', 'cli.pass',
    '--module', modulePath,
    '--tarball', missingTarball,
    '--out', cliOut,
    '--json',
  ]);
  assert.equal(cliRun.status, 2, `${cliRun.stdout}\n${cliRun.stderr}`);
  const cliJson = JSON.parse(cliRun.stdout);
  assert.equal(cliJson.exitCode, 2);
  assert.equal(cliJson.verdictWritten, false);
  assert.equal(cliJson.verdict, null);
  assert.equal(cliJson.issues[0].code, 'ENVIRONMENT_INVALID');
  assert.equal(fs.existsSync(path.join(cliOut, 'verdict.json')), false);
  assert.equal(fs.existsSync(path.join(cliOut, 'evidence', 'environment-error.json')), true);
  assert.equal(fs.existsSync(markerPath), false);

  const existingDir = tempDir(t, 'bt-acceptance-cli-existing-');
  const existingRun = spawnCli(RUN_CLI, [
    '--scenario', 'cli.pass',
    '--module', modulePath,
    '--out', existingDir,
  ]);
  assert.equal(existingRun.status, 2);
  assert.match(existingRun.stderr, /already exists/);
  assert.equal(fs.existsSync(markerPath), false);
});

test('scenario definition validation rejects layer/model mismatches without upgrading metadata', () => {
  const base = { id: 'meta', title: 'Metadata', async run() {} };
  assert.throws(
    () => validateScenario({ ...base, layer: 'scripted', model: { kind: 'real' } }),
    AcceptanceUsageError,
  );
  assert.throws(
    () => validateScenario({ ...base, layer: 'deterministic', model: { kind: 'scripted' } }),
    AcceptanceUsageError,
  );
  assert.throws(
    () => validateScenario({ ...base, layer: 'real', model: { kind: 'scripted' } }),
    AcceptanceUsageError,
  );
  assert.throws(
    () => validateScenario({ ...base, layer: 'scripted', model: { kind: 'none' } }),
    AcceptanceUsageError,
  );
  assert.equal(validateScenario({ ...base, layer: 'real', model: { kind: 'none' } }).model.kind, 'none');
  assert.equal(validateScenario({ ...base, layer: 'real', model: { kind: 'real', name: 'Model' } }).model.kind, 'real');
  assert.equal(validateScenario({ ...base, layer: 'scripted', model: { kind: 'scripted' } }).model.kind, 'scripted');
  assert.throws(
    () => validateScenario({ ...base, layer: 'deterministic', model: { kind: 'none' }, requires: { dsh: 'yes' } }),
    AcceptanceUsageError,
  );
  assert.throws(
    () => validateScenario({ ...base, layer: 'deterministic', model: { kind: 'none' }, title: ' ' }),
    AcceptanceUsageError,
  );
});
