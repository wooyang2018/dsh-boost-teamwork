// Pure core tests for the acceptance runner's dependency-free modules.
// Only temporary directories created with mkdtempSync are mutated.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  unlinkSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  RESULT_STATUSES,
  EXIT_CODES,
  TALLY_KEYS,
  AcceptanceValidationError,
  isPlainObject,
  isResultStatus,
  exitCodeFor,
  isJsonSafe,
  emptyTally,
  tallyChecks,
  validateCheck,
  validateChecks,
  deriveFinalVerdict,
  validateTally,
  assertTallyConsistent,
} from '../tools/acceptance/lib/results.mjs';
import {
  MANIFEST_VERSION,
  MANIFEST_ALGORITHM,
  MANIFEST_FILE_NAME,
  sha256Hex,
  validateArtifactPath,
  parseCitation,
  buildEvidenceManifest,
  verifyEvidenceManifest,
  validateVerdictEvidenceStructure,
  validateVerdictEvidence,
} from '../tools/acceptance/lib/evidence.mjs';
import {
  REDACTED,
  MIN_KNOWN_SECRET_LENGTH,
  isSensitiveKeyName,
  redactText,
  redactDeep,
  redactError,
} from '../tools/acceptance/lib/redact.mjs';
import {
  VERDICT_SCHEMA_VERSION,
  VERDICT_LAYERS,
  MODEL_KINDS,
  ENVIRONMENT_STATUSES,
  validateVerdict,
} from '../tools/acceptance/lib/verdict.mjs';

const tempRoots = [];
after(() => {
  for (const dir of tempRoots) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(prefix = 'boost-acceptance-core-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

function codes(result) {
  return result.issues.map((item) => item.code);
}

function hasCode(result, code) {
  return codes(result).includes(code);
}

function issuePath(result, code) {
  return result.issues.find((item) => item.code === code)?.path;
}

function makeCheck(overrides = {}) {
  return {
    id: 'core-check',
    status: 'pass',
    expected: { ok: true },
    actual: { ok: true },
    evidence: ['summary.json'],
    ...overrides,
  };
}

// A run directory with plain files, JSONL events, JSON array events and a
// wrapped JSON events object.
function makeRun() {
  const root = makeTempDir();
  const runDir = join(root, 'run');
  mkdirSync(join(runDir, 'events'), { recursive: true });
  mkdirSync(join(runDir, 'images'), { recursive: true });
  const files = {
    jsonl: 'events/scenario.jsonl',
    jsonArray: 'events/list.json',
    jsonWrapped: 'events/wrapped.json',
    summary: 'summary.json',
    log: 'log.txt',
    png: 'images/shot.png',
  };
  writeFileSync(
    join(runDir, files.jsonl),
    ['{"seq":1,"type":"start"}', '{"seq":2,"type":"check","value":"ok"}', '{"seq":3,"type":"end"}', ''].join('\n'),
  );
  writeFileSync(join(runDir, files.jsonArray), JSON.stringify([{ seq: 10, type: 'seen' }, { seq: 11, type: 'done' }]));
  writeFileSync(join(runDir, files.jsonWrapped), JSON.stringify({ events: [{ seq: 5 }, { seq: 6 }] }));
  writeFileSync(join(runDir, files.summary), JSON.stringify({ status: 'pass', count: 2 }));
  writeFileSync(join(runDir, files.log), 'runner log line\n');
  writeFileSync(join(runDir, files.png), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0xff]));
  return { root, runDir, files, allPaths: Object.values(files) };
}

function makeVerdict(runDir, overrides = {}) {
  const checks = overrides.checks ?? [makeCheck()];
  const environment = overrides.environment ?? { status: 'valid' };
  const evidence = overrides.evidence ?? buildEvidenceManifest(runDir, ['events/scenario.jsonl', 'summary.json']);
  const verdict = overrides.verdict ?? deriveFinalVerdict(checks, { environmentInvalid: environment.status === 'environment-invalid' });
  return {
    schemaVersion: VERDICT_SCHEMA_VERSION,
    scenario: 'scripted-core-smoke',
    runId: 'run-0001',
    layer: 'scripted',
    model: { kind: 'scripted', name: 'deterministic-script' },
    versions: { node: process.version, dsh: '0.4.0-rc.1', plugin: '0.1.0' },
    artifact: { name: 'dsh-boost-teamwork-0.1.0.tgz', version: '0.1.0', sha256: 'a'.repeat(64) },
    git: { commit: '0123456789abcdef0123456789abcdef01234567', branch: 'tools-verification', dirty: false },
    timestamps: { startedAt: '2026-12-30T10:00:00.000Z', finishedAt: '2026-12-30T10:00:05.000Z' },
    environment,
    checks,
    tally: tallyChecks(checks),
    evidence,
    verdict,
    exitCode: exitCodeFor(verdict),
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// results.mjs
// ---------------------------------------------------------------------------

test('result statuses map to the documented exit codes', () => {
  assert.deepEqual([...RESULT_STATUSES], ['pass', 'fail', 'environment-invalid', 'inconclusive']);
  assert.deepEqual({ ...EXIT_CODES }, { pass: 0, fail: 1, 'environment-invalid': 2, inconclusive: 3 });
  for (const status of RESULT_STATUSES) {
    assert.equal(exitCodeFor(status), EXIT_CODES[status]);
    assert.equal(isResultStatus(status), true);
  }
  assert.equal(isResultStatus('error'), false);
  assert.equal(isResultStatus('PASS'), false);
  assert.equal(isResultStatus(undefined), false);
  assert.throws(() => exitCodeFor('unknown'), RangeError);
});

test('tallyChecks counts every status and total', () => {
  const checks = ['pass', 'pass', 'fail', 'environment-invalid', 'inconclusive'].map((status, index) => ({ id: `c${index}`, status }));
  assert.deepEqual(tallyChecks(checks), { total: 5, pass: 2, fail: 1, 'environment-invalid': 1, inconclusive: 1 });
  assert.deepEqual(emptyTally(), { total: 0, pass: 0, fail: 0, 'environment-invalid': 0, inconclusive: 0 });
  assert.deepEqual([...TALLY_KEYS], ['total', 'pass', 'fail', 'environment-invalid', 'inconclusive']);
  assert.throws(() => tallyChecks([{ id: 'x', status: 'nope' }]), TypeError);
  assert.throws(() => tallyChecks('nope'), TypeError);
});

test('deriveFinalVerdict follows fail > environment-invalid > inconclusive > pass', () => {
  const check = (status) => ({ id: status, status });
  assert.equal(deriveFinalVerdict([check('pass'), check('pass')]), 'pass');
  assert.equal(deriveFinalVerdict([check('pass'), check('fail')]), 'fail');
  assert.equal(deriveFinalVerdict([check('pass'), check('environment-invalid')]), 'environment-invalid');
  assert.equal(deriveFinalVerdict([check('pass'), check('inconclusive')]), 'inconclusive');
  assert.equal(deriveFinalVerdict([check('environment-invalid'), check('inconclusive')]), 'environment-invalid');
  assert.equal(deriveFinalVerdict([check('fail'), check('environment-invalid')]), 'fail');
  assert.equal(deriveFinalVerdict([]), 'inconclusive');
  assert.equal(deriveFinalVerdict([], { environmentInvalid: true }), 'environment-invalid');
  assert.equal(deriveFinalVerdict([check('pass')], { environmentInvalid: true }), 'environment-invalid');
});

test('thrown scenarios can never derive pass', () => {
  assert.equal(deriveFinalVerdict([{ id: 'setup', status: 'pass', threw: true }]), 'fail');
  assert.equal(deriveFinalVerdict([{ id: 'ok', status: 'pass' }, { id: 'threw', status: 'pass', threw: true }]), 'fail');
  assert.equal(deriveFinalVerdict([{ id: 'threw', status: 'fail', threw: true, error: 'boom' }]), 'fail');
  assert.equal(deriveFinalVerdict([{ id: 'env', status: 'environment-invalid', threw: true }]), 'fail');
  assert.throws(() => deriveFinalVerdict([{ id: 'x', status: 'bogus' }]), TypeError);
  assert.throws(() => deriveFinalVerdict('nope'), TypeError);
  assert.throws(() => deriveFinalVerdict([], { environmentInvalid: 'yes' }), TypeError);
});

test('isJsonSafe accepts JSON values and rejects lossy or cyclic values', () => {
  assert.equal(isJsonSafe(null), true);
  assert.equal(isJsonSafe(true), true);
  assert.equal(isJsonSafe('text'), true);
  assert.equal(isJsonSafe(0), true);
  assert.equal(isJsonSafe(-1.5), true);
  assert.equal(isJsonSafe({ a: [1, 'two', true, null, { b: 3 }] }), true);
  const nullProto = Object.create(null);
  nullProto.a = 1;
  assert.equal(isJsonSafe(nullProto), true);
  const shared = { x: 1 };
  assert.equal(isJsonSafe({ a: shared, b: shared }), true);
  assert.equal(isJsonSafe(undefined), false);
  assert.equal(isJsonSafe(Number.NaN), false);
  assert.equal(isJsonSafe(Number.POSITIVE_INFINITY), false);
  assert.equal(isJsonSafe(1n), false);
  assert.equal(isJsonSafe(Symbol('x')), false);
  assert.equal(isJsonSafe(() => {}), false);
  assert.equal(isJsonSafe(new Date()), false);
  assert.equal(isJsonSafe(new Map()), false);
  assert.equal(isJsonSafe({ a: undefined }), false);
  assert.equal(isJsonSafe([1, undefined]), false);
  // eslint-disable-next-line no-sparse-arrays
  assert.equal(isJsonSafe([1, , 3]), false);
  const cyclic = {};
  cyclic.self = cyclic;
  assert.equal(isJsonSafe(cyclic), false);
  assert.equal(isPlainObject({}), true);
  assert.equal(isPlainObject([]), false);
  assert.equal(isPlainObject(null), false);
  assert.equal(isPlainObject(new Date()), false);
});

test('validateCheck accepts a complete, evidence-backed check', () => {
  assert.deepEqual(validateCheck(makeCheck()), []);
  assert.deepEqual(validateCheck(makeCheck({ title: 'renders', durationMs: 12.5, expected: [1, { b: null }], actual: 'ok', threw: false })), []);
});

test('validateCheck rejects missing ids, statuses, expected/actual and malformed evidence', () => {
  assert.ok(codes({ issues: validateCheck(null) }).includes('CHECK_NOT_OBJECT'));
  assert.ok(validateCheck(makeCheck({ id: '' })).some((item) => item.code === 'CHECK_ID_INVALID'));
  assert.ok(validateCheck(makeCheck({ id: 'has space' })).some((item) => item.code === 'CHECK_ID_INVALID'));
  assert.ok(validateCheck(makeCheck({ status: 'ok' })).some((item) => item.code === 'CHECK_STATUS_INVALID'));
  const missingExpected = makeCheck();
  delete missingExpected.expected;
  assert.ok(validateCheck(missingExpected).some((item) => item.code === 'CHECK_EXPECTED_MISSING'));
  const missingActual = makeCheck();
  delete missingActual.actual;
  assert.ok(validateCheck(missingActual).some((item) => item.code === 'CHECK_ACTUAL_MISSING'));
  for (const bad of [undefined, Number.NaN, new Date(), 1n, () => {}, { nested: undefined }]) {
    assert.ok(validateCheck(makeCheck({ expected: bad })).some((item) => item.code === 'CHECK_EXPECTED_NOT_JSON_SAFE'));
    assert.ok(validateCheck(makeCheck({ actual: bad })).some((item) => item.code === 'CHECK_ACTUAL_NOT_JSON_SAFE'));
  }
  const cyclic = {};
  cyclic.self = cyclic;
  assert.ok(validateCheck(makeCheck({ actual: cyclic })).some((item) => item.code === 'CHECK_ACTUAL_NOT_JSON_SAFE'));
  assert.ok(validateCheck(makeCheck({ evidence: 'summary.json' })).some((item) => item.code === 'CHECK_EVIDENCE_NOT_ARRAY'));
  assert.ok(validateCheck(makeCheck({ evidence: [42] })).some((item) => item.code === 'CHECK_EVIDENCE_INVALID' && item.path === 'check.evidence[0]'));
  assert.ok(validateCheck(makeCheck({ evidence: [''] })).some((item) => item.code === 'CHECK_EVIDENCE_INVALID'));
  assert.ok(validateCheck(makeCheck({ title: '  ' })).some((item) => item.code === 'CHECK_TITLE_INVALID'));
  assert.ok(validateCheck(makeCheck({ durationMs: -1 })).some((item) => item.code === 'CHECK_DURATION_INVALID'));
  assert.ok(validateCheck(makeCheck({ durationMs: 'fast' })).some((item) => item.code === 'CHECK_DURATION_INVALID'));
  assert.ok(validateCheck(makeCheck({ threw: 'yes' })).some((item) => item.code === 'CHECK_THREW_INVALID'));
});

test('pass checks require evidence and thrown scenarios must be recorded as fail', () => {
  assert.ok(validateCheck(makeCheck({ evidence: [] })).some((item) => item.code === 'CHECK_PASS_WITHOUT_EVIDENCE'));
  assert.deepEqual(validateCheck(makeCheck({ status: 'fail', evidence: [] })), []);
  assert.deepEqual(validateCheck(makeCheck({ status: 'inconclusive', evidence: [] })), []);
  const threwPass = makeCheck({ threw: true, error: 'boom' });
  assert.ok(validateCheck(threwPass).some((item) => item.code === 'CHECK_THROWN_MUST_FAIL'));
  const threwNoError = makeCheck({ status: 'fail', threw: true, evidence: [] });
  assert.ok(validateCheck(threwNoError).some((item) => item.code === 'CHECK_THROWN_ERROR_MISSING'));
  const threwBlankError = makeCheck({ status: 'fail', threw: true, error: '   ', evidence: [] });
  assert.ok(validateCheck(threwBlankError).some((item) => item.code === 'CHECK_THROWN_ERROR_MISSING'));
  const threwFail = makeCheck({ status: 'fail', threw: true, error: 'Error: boom', evidence: [] });
  assert.deepEqual(validateCheck(threwFail), []);
  assert.deepEqual(validateCheck(makeCheck({ threw: false, error: null })), []);
  assert.ok(validateCheck(makeCheck({ error: 'boom' })).some((item) => item.code === 'CHECK_ERROR_WITHOUT_THREW'));
});

test('validateChecks requires unique stable ids', () => {
  const checks = [makeCheck({ id: 'dup' }), makeCheck({ id: 'dup' })];
  const issues = validateChecks(checks);
  assert.ok(issues.some((item) => item.code === 'CHECK_ID_DUPLICATE' && item.path === 'checks[1].id'));
  assert.deepEqual(validateChecks([makeCheck({ id: 'a' }), makeCheck({ id: 'b' })]), []);
  assert.ok(validateChecks(null).some((item) => item.code === 'CHECKS_NOT_ARRAY'));
});

test('validateTally and assertTallyConsistent detect inconsistent tallies', () => {
  const checks = [makeCheck({ id: 'a', status: 'pass' }), makeCheck({ id: 'b', status: 'fail', evidence: [] })];
  const tally = tallyChecks(checks);
  assert.deepEqual(validateTally(checks, tally), []);
  assert.equal(assertTallyConsistent(checks, tally), tally);
  assert.ok(validateTally(checks, { ...tally, pass: 2 }).some((item) => item.code === 'TALLY_MISMATCH' && item.path === 'tally.pass'));
  assert.ok(validateTally(checks, { ...tally, total: 3 }).some((item) => item.code === 'TALLY_MISMATCH' && item.path === 'tally.total'));
  assert.ok(validateTally(checks, { ...tally, fail: 0 }).some((item) => item.code === 'TALLY_TOTAL_MISMATCH'));
  assert.ok(validateTally(checks, { ...tally, extra: 1 }).some((item) => item.code === 'TALLY_UNKNOWN_FIELD'));
  const missing = { ...tally };
  delete missing.fail;
  assert.ok(validateTally(checks, missing).some((item) => item.code === 'TALLY_FIELD_MISSING'));
  assert.ok(validateTally(checks, { ...tally, inconclusive: -1 }).some((item) => item.code === 'TALLY_FIELD_INVALID'));
  assert.ok(validateTally(checks, { ...tally, inconclusive: 0.5 }).some((item) => item.code === 'TALLY_FIELD_INVALID'));
  assert.ok(validateTally(checks, 'nope').some((item) => item.code === 'TALLY_NOT_OBJECT'));
  assert.ok(validateTally('nope', tally).some((item) => item.code === 'TALLY_CHECKS_NOT_ARRAY'));
  assert.throws(
    () => assertTallyConsistent(checks, { ...tally, pass: 9 }),
    (error) => {
      assert.ok(error instanceof AcceptanceValidationError);
      assert.ok(error.issues.some((item) => item.code === 'TALLY_MISMATCH'));
      return true;
    },
  );
});

// ---------------------------------------------------------------------------
// redact.mjs
// ---------------------------------------------------------------------------

test('known secret values are redacted even when their shape is unrecognizable', () => {
  const secret = 'Zx9-unrecognizable-Value';
  const input = `before ${secret} middle ${secret} after`;
  const output = redactText(input, { knownSecrets: [secret] });
  assert.equal(output, `before ${REDACTED} middle ${REDACTED} after`);
  assert.ok(!output.includes(secret));
});

test('overlapping known values are replaced longest first', () => {
  const short = 'abcdefgh';
  const long = 'abcdefgh-longer-tail';
  const output = redactText(`x ${long} y`, { knownSecrets: [short, long] });
  assert.equal(output, `x ${REDACTED} y`);
  assert.ok(!output.includes(long));
  assert.ok(!output.includes(short));
});

test('empty and short known values never replace text', () => {
  const input = 'alpha beta abc ab abcd short value with "quotes" only';
  for (const value of ['', 'a', 'ab', 'abc', 'short', '   ', '       ', REDACTED, 42, null]) {
    assert.equal(redactText(input, { knownSecrets: [value] }), input);
  }
  const seven = 'abcdefg';
  assert.equal(redactText(`${input} ${seven}`, { knownSecrets: [seven] }), `${input} ${seven}`);
  assert.equal(MIN_KNOWN_SECRET_LENGTH, 8);
  const eight = 'abcdefgh';
  assert.equal(redactText(`${input} ${eight}`, { knownSecrets: [eight] }), `${input} ${REDACTED}`);
  assert.equal(redactText(input), input);
  assert.throws(() => redactText(input, { knownSecrets: 'not-an-array' }), TypeError);
  assert.throws(() => redactText(42), TypeError);
});

test('sk- API keys, Bearer values and query assignments are redacted', () => {
  const sk = 'sk-1234567890abcdef';
  const bearer = 'abc.def-123_secret';
  const token = 'query-secret-token-999';
  const apiKey = 'query-api-key-777';
  const input = `key=${sk} Authorization: Bearer ${bearer} url=https://dsh.example/session/abc?token=${token}&x=1&api_key=${apiKey}#frag`;
  const output = redactText(input);
  for (const secret of [sk, bearer, token, apiKey]) assert.ok(!output.includes(secret), secret);
  assert.ok(output.includes('Authorization: Bearer [REDACTED]'));
  assert.ok(output.includes('key=[REDACTED]'));
  assert.ok(output.includes('?token=[REDACTED]&x=1'));
  assert.ok(output.includes('api_key=[REDACTED]#frag'));
  assert.equal(redactText('bearer lowercase-bearer-token'), `bearer ${REDACTED}`);
  assert.equal(redactText('next=Bearer%20encoded-token-value'), `next=Bearer%20${REDACTED}`);
});

test('DSH URL query tokens are redacted without touching other parameters', () => {
  const token = 'dsh-login-token-123';
  const url = `http://127.0.0.1:5434/login?token=${token}&returnTo=%2Fsessions`;
  const output = redactText(url);
  assert.equal(output, 'http://127.0.0.1:5434/login?token=[REDACTED]&returnTo=%2Fsessions');
  assert.ok(!output.includes(token));
  assert.equal(redactText('https://dsh.example/x?apiKey=key-value-1&password=pw-value-2#done'), `https://dsh.example/x?apiKey=${REDACTED}&password=${REDACTED}#done`);
  assert.equal(redactText('https://dsh.example/x?session_token=sess-value-1&monkey=keep-me'), `https://dsh.example/x?session_token=${REDACTED}&monkey=keep-me`);
  assert.equal(redactText('https://dsh.example/x?x-api-key=x-key-value-1'), `https://dsh.example/x?x-api-key=${REDACTED}`);
});

test('JSON secret fields are redacted textually and boolean flags are kept', () => {
  const input = JSON.stringify({
    token: 'tok-value-123',
    apiKey: 'api-key-value-456',
    api_key: 'api-key-value-789',
    secret: 'secret-value-000',
    password: 'p@ssw0rd-value',
    hasToken: true,
    nested: { clientSecret: 'client-secret-value', ok: 'visible-value' },
    visible: 'kept-visible',
  });
  const output = redactText(input);
  for (const secret of ['tok-value-123', 'api-key-value-456', 'api-key-value-789', 'secret-value-000', 'p@ssw0rd-value', 'client-secret-value']) {
    assert.ok(!output.includes(secret), secret);
  }
  const parsed = JSON.parse(output);
  assert.equal(parsed.token, REDACTED);
  assert.equal(parsed.apiKey, REDACTED);
  assert.equal(parsed.api_key, REDACTED);
  assert.equal(parsed.secret, REDACTED);
  assert.equal(parsed.password, REDACTED);
  assert.equal(parsed.hasToken, true);
  assert.equal(parsed.nested.clientSecret, REDACTED);
  assert.equal(parsed.nested.ok, 'visible-value');
  assert.equal(parsed.visible, 'kept-visible');
  assert.equal(redactText('{"hasToken": true, "password": false}'), '{"hasToken": true, "password": false}');
  assert.equal(redactText('{"token": null}'), `{"token": "${REDACTED}"}`);
});

test('environment assignments containing TOKEN, KEY, SECRET or PASSWORD are redacted', () => {
  const input = [
    'OPENAI_API_KEY=plain-api-key-value',
    'DB_PASSWORD="pw value with spaces"',
    "export GITHUB_TOKEN='ghp_token_value'",
    'APP_SECRET=abc123; NEXT_COMMAND=run',
    'PLAIN_VARIABLE=keep-me',
    'AUTHOR=keep-author',
  ].join('\n');
  const output = redactText(input);
  for (const secret of ['plain-api-key-value', 'pw value with spaces', 'ghp_token_value', 'abc123']) {
    assert.ok(!output.includes(secret), secret);
  }
  assert.ok(output.includes('OPENAI_API_KEY=[REDACTED]'));
  assert.ok(output.includes('DB_PASSWORD="[REDACTED]"'));
  assert.ok(output.includes("export GITHUB_TOKEN='[REDACTED]'"));
  assert.ok(output.includes('APP_SECRET=[REDACTED]; NEXT_COMMAND=run'));
  assert.ok(output.includes('PLAIN_VARIABLE=keep-me'));
  assert.ok(output.includes('AUTHOR=keep-author'));
});

test('isSensitiveKeyName covers secret-named variants and keeps ordinary names', () => {
  for (const name of ['token', 'accessToken', 'refresh_token', 'apiKey', 'api_key', 'apikey', 'mySecret', 'clientSecret', 'password', 'passwd', 'PASSWORD', 'authorization', 'cookie', 'key', 'MY_KEY', 'X-Api-Key', 'accessKeyId', 'privateKey', 'secretKey', 'sshKey']) {
    assert.equal(isSensitiveKeyName(name), true, name);
  }
  for (const name of ['author', 'monkey', 'keyboard', 'hotkey', 'value', 'name', 'ok', 'status', '']) {
    assert.equal(isSensitiveKeyName(name), false, name);
  }
});

test('redactDeep redacts secret-named keys recursively but keeps boolean flags', () => {
  const known = 'unrecognizable-known-value';
  const input = {
    user: {
      token: 'object-token-123',
      apiKey: 'object-api-key-456',
      api_key: 'object-api-key-789',
      hasToken: true,
      secretFlag: false,
      password: 'object-password',
      credentials: { user: 'name', pass: 'pw' },
      list: [{ secret: 'nested-secret-value' }, 'Bearer bearer-value-123'],
    },
    note: `known value ${known} and key sk-abcdefgh12345678`,
    header: 'Authorization: Bearer header-token-111',
    nested: { authorization: 'Bearer deep-token-999', api_key: 'x' },
    visible: 'kept-visible',
    count: 3,
  };
  const snapshot = JSON.stringify(input);
  const output = redactDeep(input, { knownSecrets: [known] });
  const serialized = JSON.stringify(output);
  for (const secret of ['object-token-123', 'object-api-key-456', 'object-api-key-789', 'object-password', 'nested-secret-value', 'bearer-value-123', 'header-token-111', 'deep-token-999', known, 'sk-abcdefgh12345678']) {
    assert.ok(!serialized.includes(secret), `expected ${secret} to be absent`);
  }
  assert.equal(output.user.token, REDACTED);
  assert.equal(output.user.apiKey, REDACTED);
  assert.equal(output.user.api_key, REDACTED);
  assert.equal(output.user.hasToken, true);
  assert.equal(output.user.secretFlag, false);
  assert.equal(output.user.password, REDACTED);
  assert.equal(output.user.credentials, REDACTED);
  assert.deepEqual(output.user.list, [{ secret: REDACTED }, `Bearer ${REDACTED}`]);
  assert.equal(output.visible, 'kept-visible');
  assert.equal(output.count, 3);
  assert.equal(output.header, `Authorization: Bearer ${REDACTED}`);
  assert.equal(output.nested.authorization, REDACTED);
  assert.equal(output.nested.api_key, REDACTED);
  assert.ok(output.note.includes(REDACTED));
  assert.equal(output.note.includes(known), false);
  // Input is not mutated.
  assert.equal(JSON.stringify(input), snapshot);
});

test('redactDeep handles cycles, errors, URL and Date without leaking', () => {
  const known = 'cycle-known-secret';
  const cyclic = { label: 'ok', token: 'cyclic-token-value', note: known };
  cyclic.self = cyclic;
  const output = redactDeep(cyclic, { knownSecrets: [known] });
  assert.equal(output.self, '[Circular]');
  assert.equal(output.token, REDACTED);
  assert.ok(!JSON.stringify(output).includes('cyclic-token-value'));
  assert.ok(!JSON.stringify(output).includes(known));

  const shared = { text: 'shared-value' };
  const sharedOutput = redactDeep({ a: shared, b: shared });
  assert.deepEqual(sharedOutput.a, { text: 'shared-value' });
  assert.deepEqual(sharedOutput.b, { text: 'shared-value' });

  const error = new Error('request failed Bearer error-token-123 at https://dsh.example/x?token=err-query-token');
  error.name = 'UpstreamError';
  const redacted = redactError(error);
  assert.equal(redacted.name, 'UpstreamError');
  assert.ok(!redacted.message.includes('error-token-123'));
  assert.ok(!redacted.message.includes('err-query-token'));
  assert.ok(!JSON.stringify(redacted).includes('error-token-123'));
  assert.ok(redactError('Bearer text-token-999').includes(REDACTED));
  assert.equal(redactError('Bearer text-token-999').includes('text-token-999'), false);

  const url = new URL('https://dsh.example/session?token=url-token-555&x=1');
  const urlOutput = redactDeep(url);
  assert.ok(urlOutput.includes('token=[REDACTED]'));
  assert.ok(!urlOutput.includes('url-token-555'));
  assert.equal(redactDeep(new Date('2026-12-30T10:00:00.000Z')), '2026-12-30T10:00:00.000Z');
  assert.equal(redactDeep('plain text'), 'plain text');
  assert.deepEqual(redactDeep({ n: null, b: true, count: 2 }), { n: null, b: true, count: 2 });
});

test('redaction is idempotent and diagnostics never contain the original', () => {
  const known = 'known-idempotent-secret';
  const input = `token ${known} sk-1234567890abcdef Bearer bearer-value-987 ?token=query-value-654 {"apiKey":"json-value-321"} OPENAI_API_KEY=env-value-111`;
  const once = redactText(input, { knownSecrets: [known] });
  const twice = redactText(once, { knownSecrets: [known] });
  assert.equal(twice, once);
  for (const secret of [known, 'sk-1234567890abcdef', 'bearer-value-987', 'query-value-654', 'json-value-321', 'env-value-111']) {
    assert.ok(!once.includes(secret), secret);
  }
});

// ---------------------------------------------------------------------------
// evidence.mjs
// ---------------------------------------------------------------------------

test('buildEvidenceManifest records sorted paths, byte lengths and SHA-256', (t) => {
  const { runDir, allPaths } = makeRun();
  const manifest = buildEvidenceManifest(runDir, [...allPaths].reverse());
  assert.equal(manifest.version, MANIFEST_VERSION);
  assert.equal(manifest.algorithm, MANIFEST_ALGORITHM);
  assert.deepEqual(manifest.files.map((entry) => entry.path), [...allPaths].sort());
  for (const entry of manifest.files) {
    const bytes = readFileSync(join(runDir, entry.path));
    assert.equal(entry.bytes, bytes.length);
    assert.equal(entry.sha256, createHash('sha256').update(bytes).digest('hex'));
    assert.equal(entry.sha256, sha256Hex(bytes));
  }
  assert.deepEqual(verifyEvidenceManifest(manifest, runDir), { ok: true, issues: [] });
  assert.equal(MANIFEST_FILE_NAME, 'evidence-manifest.json');
  assert.deepEqual(buildEvidenceManifest(runDir, []), { version: 1, algorithm: 'sha256', files: [] });
});

test('buildEvidenceManifest rejects duplicates, invalid paths, directories and missing files', () => {
  const { runDir, root, files } = makeRun();
  const cases = [
    { paths: ['summary.json', 'summary.json'], code: 'MANIFEST_DUPLICATE_PATH' },
    { paths: ['../outside.txt'], code: 'PATH_TRAVERSAL' },
    { paths: ['/abs/summary.json'], code: 'PATH_ABSOLUTE' },
    { paths: ['~/summary.json'], code: 'PATH_HOME' },
    { paths: ['events\\scenario.jsonl'], code: 'PATH_BACKSLASH' },
    { paths: ['https://example.com/a.json?token=build-secret-token'], code: 'PATH_URL' },
    { paths: ['missing.json'], code: 'ARTIFACT_MISSING' },
    { paths: ['events'], code: 'ARTIFACT_IS_DIRECTORY' },
    { paths: ['./summary.json'], code: 'PATH_TRAVERSAL' },
    { paths: ['events//scenario.jsonl'], code: 'PATH_EMPTY_SEGMENT' },
    { paths: ['summary.json/'], code: 'PATH_EMPTY_SEGMENT' },
  ];
  for (const { paths, code } of cases) {
    assert.throws(
      () => buildEvidenceManifest(runDir, paths),
      (error) => {
        assert.ok(error instanceof AcceptanceValidationError);
        assert.ok(error.issues.some((item) => item.code === code), `expected ${code} for ${JSON.stringify(paths)}, got ${JSON.stringify(codes({ issues: error.issues }))}`);
        assert.ok(!JSON.stringify(error.issues).includes('build-secret-token'));
        return true;
      },
    );
  }
  assert.throws(() => buildEvidenceManifest(join(root, 'does-not-exist'), []), AcceptanceValidationError);
  assert.throws(() => buildEvidenceManifest(join(runDir, files.summary), []), AcceptanceValidationError);
  assert.throws(() => buildEvidenceManifest(runDir, 'summary.json'), TypeError);
  assert.throws(() => buildEvidenceManifest('', []), TypeError);
});

test('verifyEvidenceManifest detects content drift, truncation, missing files and duplicates', () => {
  const { runDir } = makeRun();
  const manifest = buildEvidenceManifest(runDir, ['summary.json', 'events/scenario.jsonl', 'images/shot.png']);
  const summaryPath = join(runDir, 'summary.json');
  const original = readFileSync(summaryPath, 'utf8');
  const tampered = original.replace('pass', 'pAss');
  assert.equal(Buffer.byteLength(tampered), Buffer.byteLength(original));
  writeFileSync(summaryPath, tampered);
  let result = verifyEvidenceManifest(manifest, runDir);
  assert.equal(result.ok, false);
  assert.deepEqual(codes(result), ['MANIFEST_HASH_MISMATCH']);
  assert.ok(result.issues.every((item) => !item.message.includes('pAss') && !item.message.includes('pass')));
  writeFileSync(summaryPath, `${tampered} `);
  result = verifyEvidenceManifest(manifest, runDir);
  assert.ok(codes(result).includes('MANIFEST_BYTES_MISMATCH'));
  assert.ok(codes(result).includes('MANIFEST_HASH_MISMATCH'));
  writeFileSync(summaryPath, original);
  assert.deepEqual(verifyEvidenceManifest(manifest, runDir), { ok: true, issues: [] });
  unlinkSync(join(runDir, 'images', 'shot.png'));
  result = verifyEvidenceManifest(manifest, runDir);
  assert.ok(codes(result).includes('MANIFEST_FILE_MISSING'));
  const duplicate = { ...manifest, files: [...manifest.files, { ...manifest.files[0] }] };
  result = verifyEvidenceManifest(duplicate, runDir);
  assert.ok(codes(result).includes('MANIFEST_DUPLICATE_PATH'));
  unlinkSync(summaryPath);
  mkdirSync(summaryPath);
  result = verifyEvidenceManifest(manifest, runDir);
  assert.ok(codes(result).includes('MANIFEST_ENTRY_IS_DIRECTORY'));
});

test('verifyEvidenceManifest rejects malformed manifests and run directories', () => {
  const { runDir } = makeRun();
  const manifest = buildEvidenceManifest(runDir, ['summary.json']);
  const entry = manifest.files[0];
  const variants = [
    { manifest: null, code: 'MANIFEST_NOT_OBJECT' },
    { manifest: { ...manifest, version: 2 }, code: 'MANIFEST_VERSION_UNSUPPORTED' },
    { manifest: { ...manifest, algorithm: 'md5' }, code: 'MANIFEST_ALGORITHM_UNSUPPORTED' },
    { manifest: { ...manifest, files: 'nope' }, code: 'MANIFEST_FILES_NOT_ARRAY' },
    { manifest: { ...manifest, files: [null] }, code: 'MANIFEST_ENTRY_NOT_OBJECT' },
    { manifest: { ...manifest, files: [{ ...entry, path: '../escape.json' }] }, code: 'MANIFEST_PATH_TRAVERSAL' },
    { manifest: { ...manifest, files: [{ ...entry, bytes: -1 }] }, code: 'MANIFEST_ENTRY_BYTES_INVALID' },
    { manifest: { ...manifest, files: [{ ...entry, bytes: 1.5 }] }, code: 'MANIFEST_ENTRY_BYTES_INVALID' },
    { manifest: { ...manifest, files: [{ ...entry, sha256: 'abc' }] }, code: 'MANIFEST_ENTRY_SHA256_INVALID' },
    { manifest: { ...manifest, files: [{ ...entry, sha256: 'A'.repeat(64) }] }, code: 'MANIFEST_ENTRY_SHA256_INVALID' },
  ];
  for (const { manifest: bad, code } of variants) {
    const result = verifyEvidenceManifest(bad, runDir);
    assert.equal(result.ok, false);
    assert.ok(codes(result).includes(code), `expected ${code}, got ${JSON.stringify(codes(result))}`);
  }
  assert.ok(codes(verifyEvidenceManifest(manifest, `${runDir}-missing`)).includes('RUN_DIR_INVALID'));
  assert.ok(codes(verifyEvidenceManifest(manifest, join(runDir, 'summary.json'))).includes('RUN_DIR_NOT_DIRECTORY'));
  assert.ok(codes(verifyEvidenceManifest(manifest, '')).includes('RUN_DIR_INVALID'));
});

test('symlinks that escape the run directory are rejected for manifests and citations', (t) => {
  const { root, runDir } = makeRun();
  const outside = join(root, 'outside');
  mkdirSync(outside, { recursive: true });
  const outsideFile = join(outside, 'leak.json');
  writeFileSync(outsideFile, '{"seq":1,"type":"outside"}\n');
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  try {
    symlinkSync(outside, join(runDir, 'escape-link'), linkType);
  } catch (error) {
    t.skip(`cannot create a directory link on this platform: ${error.code ?? error.message}`);
    return;
  }
  const rel = 'escape-link/leak.json';
  const bytes = readFileSync(outsideFile);
  const manifest = { version: 1, algorithm: 'sha256', files: [{ path: rel, bytes: bytes.length, sha256: sha256Hex(bytes) }] };
  const result = verifyEvidenceManifest(manifest, runDir);
  assert.equal(result.ok, false);
  assert.ok(codes(result).includes('MANIFEST_PATH_ESCAPE'));
  assert.throws(
    () => buildEvidenceManifest(runDir, [rel]),
    (error) => {
      assert.ok(error instanceof AcceptanceValidationError);
      assert.ok(codes({ issues: error.issues }).includes('ARTIFACT_ESCAPE'));
      return true;
    },
  );
  const verdict = {
    checks: [{ id: 'leak', status: 'pass', expected: true, actual: true, evidence: [`${rel}#seq=1`] }],
    evidence: manifest,
  };
  const cited = validateVerdictEvidence(verdict, runDir);
  assert.equal(cited.ok, false);
  assert.ok(codes(cited).includes('MANIFEST_PATH_ESCAPE'));
  assert.ok(codes(cited).includes('CITATION_PATH_ESCAPE'));
});

test('parseCitation accepts only run-relative paths with optional #seq=N for JSON event files', () => {
  assert.deepEqual(parseCitation('events/scenario.jsonl#seq=1'), { ok: true, path: 'events/scenario.jsonl', seq: 1 });
  assert.deepEqual(parseCitation('events/list.json#seq=11'), { ok: true, path: 'events/list.json', seq: 11 });
  assert.deepEqual(parseCitation('summary.json'), { ok: true, path: 'summary.json', seq: null });
  assert.deepEqual(parseCitation('summary.JSON#seq=0'), { ok: true, path: 'summary.JSON', seq: 0 });
  const rejected = [
    ['https://example.com/a.json#seq=1', 'PATH_URL'],
    ['http://127.0.0.1:5434/x?token=secret-token-value', 'PATH_URL'],
    ['file:///C:/x.json', 'PATH_URL'],
    ['C:/x.json', 'PATH_URL'],
    ['//host/share/x.json', 'PATH_UNC'],
    ['/etc/passwd', 'PATH_ABSOLUTE'],
    ['~/a.json', 'PATH_HOME'],
    ['a/~/b.json', 'PATH_HOME'],
    ['../x.json', 'PATH_TRAVERSAL'],
    ['a/../b.json', 'PATH_TRAVERSAL'],
    ['./a.json', 'PATH_TRAVERSAL'],
    ['a//b.json', 'PATH_EMPTY_SEGMENT'],
    ['a/b/', 'PATH_EMPTY_SEGMENT'],
    ['events\\scenario.jsonl', 'PATH_BACKSLASH'],
    ['summary.json?x=1', 'PATH_QUERY'],
    ['events/scenario.jsonl#', 'CITATION_INVALID_POINTER'],
    ['events/scenario.jsonl#seq=', 'CITATION_INVALID_POINTER'],
    ['events/scenario.jsonl#seq=abc', 'CITATION_INVALID_POINTER'],
    ['events/scenario.jsonl#seq=01', 'CITATION_INVALID_POINTER'],
    ['events/scenario.jsonl#seq=-1', 'CITATION_INVALID_POINTER'],
    ['events/scenario.jsonl#seq=1&x=2', 'CITATION_INVALID_POINTER'],
    ['events/scenario.jsonl#/events/0', 'CITATION_INVALID_POINTER'],
    ['events/scenario.jsonl#events[0]', 'CITATION_INVALID_POINTER'],
    ['events/scenario.jsonl#seq=1#seq=2', 'CITATION_INVALID_POINTER'],
    ['events/scenario.jsonl#seq=99999999999999999999', 'CITATION_INVALID_POINTER'],
    ['log.txt#seq=1', 'CITATION_SEQ_NOT_JSON'],
    ['images/shot.png#seq=1', 'CITATION_SEQ_NOT_JSON'],
    ['#seq=1', 'PATH_INVALID'],
  ];
  for (const [citation, code] of rejected) {
    const parsed = parseCitation(citation);
    assert.equal(parsed.ok, false, citation);
    assert.ok(parsed.issues.some((item) => item.code === code), `${citation}: expected ${code}, got ${JSON.stringify(parsed.issues.map((item) => item.code))}`);
    assert.ok(!JSON.stringify(parsed.issues).includes('secret-token-value'));
  }
  for (const value of [null, undefined, 42, '', {}]) {
    assert.equal(parseCitation(value).ok, false);
  }
  assert.deepEqual(validateArtifactPath('events/scenario.jsonl'), []);
  assert.ok(validateArtifactPath('events/scenario.jsonl').length === 0);
});

test('evidence structure validation rejects citations outside the manifest and seq pointers on non-JSON files', () => {
  const { runDir } = makeRun();
  const manifest = buildEvidenceManifest(runDir, ['summary.json', 'log.txt']);
  const base = {
    evidence: manifest,
    checks: [{ id: 'a', status: 'pass', expected: 1, actual: 1, evidence: ['summary.json'] }],
  };
  assert.deepEqual(validateVerdictEvidenceStructure(base), { ok: true, issues: [] });
  const unlisted = { ...base, checks: [{ ...base.checks[0], evidence: ['events/scenario.jsonl'] }] };
  const unlistedResult = validateVerdictEvidenceStructure(unlisted);
  assert.ok(hasCode(unlistedResult, 'CITATION_NOT_IN_MANIFEST'));
  assert.equal(issuePath(unlistedResult, 'CITATION_NOT_IN_MANIFEST'), 'checks[0].evidence[0]');
  const badSeq = { ...base, checks: [{ ...base.checks[0], evidence: ['log.txt#seq=1'] }] };
  assert.ok(hasCode(validateVerdictEvidenceStructure(badSeq), 'CITATION_SEQ_NOT_JSON'));
  const duplicate = { ...base, evidence: { ...manifest, files: [...manifest.files, { ...manifest.files[0] }] } };
  const duplicateResult = validateVerdictEvidenceStructure(duplicate);
  assert.ok(hasCode(duplicateResult, 'MANIFEST_DUPLICATE_PATH'));
  assert.equal(issuePath(duplicateResult, 'MANIFEST_DUPLICATE_PATH'), 'evidence.files[2].path');
  const escaped = {
    evidence: { ...manifest, files: [{ path: '../escape.json', bytes: 1, sha256: 'a'.repeat(64) }] },
    checks: base.checks,
  };
  const escapedResult = validateVerdictEvidenceStructure(escaped);
  assert.ok(hasCode(escapedResult, 'MANIFEST_PATH_TRAVERSAL'));
  assert.ok(hasCode(escapedResult, 'CITATION_NOT_IN_MANIFEST'));
  assert.ok(hasCode(validateVerdictEvidenceStructure(null), 'EVIDENCE_VERDICT_NOT_OBJECT'));
});

test('validateVerdictEvidence resolves seq pointers against JSON event files', () => {
  const { runDir } = makeRun();
  const manifest = buildEvidenceManifest(runDir, ['events/scenario.jsonl', 'events/list.json', 'events/wrapped.json', 'summary.json', 'log.txt']);
  const make = (evidence) => ({
    evidence: manifest,
    checks: [{ id: 'c', status: 'pass', expected: 1, actual: 1, evidence }],
  });
  assert.deepEqual(
    validateVerdictEvidence(make(['events/scenario.jsonl#seq=2', 'events/list.json#seq=10', 'events/wrapped.json#seq=6', 'summary.json']), runDir),
    { ok: true, issues: [] },
  );
  const missing = validateVerdictEvidence(make(['events/scenario.jsonl#seq=99']), runDir);
  assert.equal(missing.ok, false);
  assert.deepEqual(codes(missing), ['CITATION_UNMATCHED_SEQ']);
  assert.equal(missing.issues[0].path, 'checks[0].evidence[0]');
  assert.ok(missing.issues[0].message.includes('99'));
  const summarySeq = validateVerdictEvidence(make(['summary.json#seq=1']), runDir);
  assert.ok(hasCode(summarySeq, 'CITATION_UNMATCHED_SEQ'));
  const notListed = validateVerdictEvidence(
    {
      evidence: buildEvidenceManifest(runDir, ['summary.json']),
      checks: [{ id: 'c', status: 'pass', expected: 1, actual: 1, evidence: ['events/scenario.jsonl#seq=1'] }],
    },
    runDir,
  );
  assert.ok(hasCode(notListed, 'CITATION_NOT_IN_MANIFEST'));
  const unlistedSeq = validateVerdictEvidence(make(['log.txt#seq=1']), runDir);
  assert.ok(hasCode(unlistedSeq, 'CITATION_SEQ_NOT_JSON'));
  assert.deepEqual(validateVerdictEvidence(make([]), runDir), { ok: true, issues: [] });
});

test('validateVerdictEvidence reports malformed JSON event files', () => {
  const { runDir } = makeRun();
  writeFileSync(join(runDir, 'events', 'broken.jsonl'), '{"seq":1}\nnot-json\n');
  const manifest = buildEvidenceManifest(runDir, ['events/broken.jsonl']);
  const verdict = {
    evidence: manifest,
    checks: [{ id: 'c', status: 'inconclusive', expected: 1, actual: 1, evidence: ['events/broken.jsonl#seq=1'] }],
  };
  const result = validateVerdictEvidence(verdict, runDir);
  assert.ok(hasCode(result, 'EVENT_FILE_INVALID_JSON'));
  writeFileSync(join(runDir, 'events', 'broken.jsonl'), '{"seq":1}\n');
  const goodManifest = buildEvidenceManifest(runDir, ['events/broken.jsonl']);
  assert.deepEqual(validateVerdictEvidence({ ...verdict, evidence: goodManifest }, runDir), { ok: true, issues: [] });
});

test('validateVerdictEvidence detects evidence drift and missing manifest files', () => {
  const { runDir } = makeRun();
  const manifest = buildEvidenceManifest(runDir, ['summary.json', 'events/scenario.jsonl']);
  const verdict = {
    evidence: manifest,
    checks: [{ id: 'c', status: 'pass', expected: 1, actual: 1, evidence: ['events/scenario.jsonl#seq=1', 'summary.json'] }],
  };
  assert.deepEqual(validateVerdictEvidence(verdict, runDir), { ok: true, issues: [] });
  writeFileSync(join(runDir, 'summary.json'), '{"status":"fail","count":2}');
  let result = validateVerdictEvidence(verdict, runDir);
  assert.equal(result.ok, false);
  assert.ok(codes(result).includes('MANIFEST_HASH_MISMATCH'));
  assert.equal(issuePath(result, 'MANIFEST_HASH_MISMATCH'), 'evidence.files[1].sha256');
  unlinkSync(join(runDir, 'events', 'scenario.jsonl'));
  result = validateVerdictEvidence(verdict, runDir);
  assert.ok(codes(result).includes('MANIFEST_FILE_MISSING'));
  assert.ok(codes(result).includes('CITATION_FILE_MISSING'));
});

// ---------------------------------------------------------------------------
// verdict.mjs
// ---------------------------------------------------------------------------

test('a complete passing verdict validates with and without a run directory', () => {
  const { runDir, files } = makeRun();
  const checks = [
    makeCheck({ id: 'script-executes', expected: { sequence: 2 }, actual: { sequence: 2 }, evidence: [`${files.jsonl}#seq=2`] }),
    makeCheck({ id: 'summary-written', evidence: [files.summary] }),
  ];
  const document = makeVerdict(runDir, { checks });
  assert.equal(document.verdict, 'pass');
  assert.equal(document.exitCode, 0);
  assert.deepEqual(validateVerdict(document), { ok: true, issues: [] });
  assert.deepEqual(validateVerdict(document, { runDir }), { ok: true, issues: [] });
  // A single versioned plain JSON object survives a JSON round trip.
  assert.deepEqual(JSON.parse(JSON.stringify(document)), document);
  assert.equal(VERDICT_SCHEMA_VERSION, 1);
  assert.deepEqual([...VERDICT_LAYERS], ['deterministic', 'scripted', 'real']);
  assert.deepEqual([...MODEL_KINDS], ['none', 'scripted', 'real']);
  assert.deepEqual([...ENVIRONMENT_STATUSES], ['valid', 'environment-invalid']);
});

test('validateVerdict returns structured issues for non-objects and missing required fields', () => {
  const { runDir } = makeRun();
  const valid = makeVerdict(runDir);
  for (const bad of [null, undefined, [], 'verdict', 42]) {
    const result = validateVerdict(bad);
    assert.equal(result.ok, false);
    assert.equal(result.issues[0].code, 'VERDICT_NOT_OBJECT');
    assert.equal(typeof result.issues[0].path, 'string');
    assert.equal(typeof result.issues[0].message, 'string');
  }
  const deletions = [
    ['schemaVersion', 'VERDICT_SCHEMA_VERSION_UNSUPPORTED'],
    ['scenario', 'VERDICT_SCENARIO_INVALID'],
    ['runId', 'VERDICT_RUN_ID_INVALID'],
    ['layer', 'VERDICT_LAYER_INVALID'],
    ['model', 'VERDICT_MODEL_INVALID'],
    ['versions', 'VERSIONS_INVALID'],
    ['artifact', 'ARTIFACT_INVALID'],
    ['git', 'GIT_INVALID'],
    ['timestamps', 'TIMESTAMPS_INVALID'],
    ['environment', 'ENVIRONMENT_INVALID'],
    ['checks', 'CHECKS_NOT_ARRAY'],
    ['tally', 'TALLY_NOT_OBJECT'],
    ['evidence', 'MANIFEST_NOT_OBJECT'],
    ['verdict', 'VERDICT_STATUS_INVALID'],
    ['exitCode', 'EXIT_CODE_INVALID'],
  ];
  for (const [field, code] of deletions) {
    const broken = { ...valid };
    delete broken[field];
    const result = validateVerdict(broken);
    assert.equal(result.ok, false, field);
    assert.ok(hasCode(result, code), `${field}: expected ${code}, got ${JSON.stringify(codes(result))}`);
  }
  const nested = [
    [['model', 'kind'], 'VERDICT_MODEL_KIND_INVALID'],
    [['versions', 'node'], 'VERSIONS_NODE_INVALID'],
    [['versions', 'dsh'], 'VERSIONS_DSH_INVALID'],
    [['versions', 'plugin'], 'VERSIONS_PLUGIN_INVALID'],
    [['artifact', 'name'], 'ARTIFACT_NAME_INVALID'],
    [['artifact', 'version'], 'ARTIFACT_VERSION_INVALID'],
    [['artifact', 'sha256'], 'ARTIFACT_SHA256_INVALID'],
    [['git', 'commit'], 'GIT_COMMIT_INVALID'],
    [['git', 'branch'], 'GIT_BRANCH_INVALID'],
    [['git', 'dirty'], 'GIT_DIRTY_INVALID'],
    [['timestamps', 'startedAt'], 'TIMESTAMPS_STARTED_INVALID'],
    [['timestamps', 'finishedAt'], 'TIMESTAMPS_FINISHED_INVALID'],
    [['environment', 'status'], 'ENVIRONMENT_STATUS_INVALID'],
  ];
  for (const [path, code] of nested) {
    const broken = structuredClone(valid);
    delete broken[path[0]][path[1]];
    const result = validateVerdict(broken);
    assert.equal(result.ok, false, path.join('.'));
    assert.ok(hasCode(result, code), `${path.join('.')}: expected ${code}, got ${JSON.stringify(codes(result))}`);
  }
});

test('validateVerdict rejects wrong field types and bad enum values', () => {
  const { runDir } = makeRun();
  const valid = makeVerdict(runDir);
  const cases = [
    { schemaVersion: 2, code: 'VERDICT_SCHEMA_VERSION_UNSUPPORTED' },
    { schemaVersion: '1', code: 'VERDICT_SCHEMA_VERSION_UNSUPPORTED' },
    { scenario: '   ', code: 'VERDICT_SCENARIO_INVALID' },
    { runId: 7, code: 'VERDICT_RUN_ID_INVALID' },
    { layer: 'browser', code: 'VERDICT_LAYER_INVALID' },
    { model: { kind: 'human' }, code: 'VERDICT_MODEL_KIND_INVALID' },
    { model: { kind: 'real', name: '' }, code: 'VERDICT_MODEL_NAME_INVALID' },
    { versions: { node: 24, dsh: '0.4.0', plugin: '0.1.0' }, code: 'VERSIONS_NODE_INVALID' },
    { artifact: { ...valid.artifact, sha256: 'A'.repeat(64) }, code: 'ARTIFACT_SHA256_INVALID' },
    { artifact: { ...valid.artifact, sha256: 'a'.repeat(63) }, code: 'ARTIFACT_SHA256_INVALID' },
    { git: { ...valid.git, commit: 'xyz' }, code: 'GIT_COMMIT_INVALID' },
    { git: { ...valid.git, commit: 'ABCDEF1' }, code: 'GIT_COMMIT_INVALID' },
    { git: { ...valid.git, branch: '' }, code: 'GIT_BRANCH_INVALID' },
    { git: { ...valid.git, dirty: 'false' }, code: 'GIT_DIRTY_INVALID' },
    { timestamps: { startedAt: '2026-12-30 10:00:00', finishedAt: '2026-12-30T10:00:05.000Z' }, code: 'TIMESTAMPS_STARTED_INVALID' },
    { timestamps: { startedAt: '2026-12-30T10:00:00', finishedAt: '2026-12-30T10:00:05.000Z' }, code: 'TIMESTAMPS_STARTED_INVALID' },
    { timestamps: { startedAt: 'not-a-date', finishedAt: '2026-12-30T10:00:05.000Z' }, code: 'TIMESTAMPS_STARTED_INVALID' },
    { timestamps: { startedAt: '2026-12-30T10:00:05.000Z', finishedAt: '2026-12-30T10:00:00.000Z' }, code: 'TIMESTAMPS_ORDER_INVALID' },
    { environment: { status: 'broken' }, code: 'ENVIRONMENT_STATUS_INVALID' },
    { environment: { status: 'valid', details: { bad: undefined } }, code: 'ENVIRONMENT_DETAILS_NOT_JSON_SAFE' },
    { environment: { status: 'valid', issues: ['ok', 42] }, code: 'ENVIRONMENT_ISSUES_INVALID' },
    { runId: undefined, code: 'VERDICT_NOT_JSON_SAFE' },
  ];
  for (const { code, ...override } of cases) {
    const result = validateVerdict({ ...valid, ...override });
    assert.equal(result.ok, false, JSON.stringify(override));
    assert.ok(hasCode(result, code), `${JSON.stringify(override)}: expected ${code}, got ${JSON.stringify(codes(result))}`);
  }
  const real = makeVerdict(runDir, { layer: 'real', model: { kind: 'real', id: 'deepseek-chat' } });
  assert.deepEqual(validateVerdict(real), { ok: true, issues: [] });
});

test('pass requires every check to pass and a fail check forces a fail verdict', () => {
  const { runDir } = makeRun();
  const failedCheck = makeCheck({ id: 'assert-fails', status: 'fail', expected: true, actual: false, evidence: ['summary.json'] });
  const checks = [makeCheck({ id: 'ok' }), failedCheck];
  const declaredPass = makeVerdict(runDir, { checks, verdict: 'pass', exitCode: 0 });
  const result = validateVerdict(declaredPass);
  assert.equal(result.ok, false);
  assert.ok(hasCode(result, 'VERDICT_MISMATCH'));
  assert.ok(hasCode(result, 'PASS_WITH_NON_PASSING_CHECKS'));
  const declaredFail = makeVerdict(runDir, { checks, verdict: 'fail', exitCode: 1 });
  assert.deepEqual(validateVerdict(declaredFail), { ok: true, issues: [] });
  const failWithoutFailedCheck = makeVerdict(runDir, { verdict: 'fail' });
  assert.ok(hasCode(validateVerdict(failWithoutFailedCheck), 'VERDICT_MISMATCH'));
  const wrongExit = { ...declaredFail, exitCode: 0 };
  assert.ok(hasCode(validateVerdict(wrongExit), 'EXIT_CODE_MISMATCH'));
  assert.ok(hasCode(validateVerdict(makeVerdict(runDir, { exitCode: 9 })), 'EXIT_CODE_INVALID'));
  const noEvidence = makeVerdict(runDir, { checks: [makeCheck({ evidence: [] })] });
  assert.ok(hasCode(validateVerdict(noEvidence), 'CHECK_PASS_WITHOUT_EVIDENCE'));
});

test('thrown scenarios are validated as fail and can never form a pass verdict', () => {
  const { runDir } = makeRun();
  const thrownPass = {
    id: 'unexpected-throw',
    status: 'pass',
    expected: 'scenario completes',
    actual: 'threw',
    evidence: ['summary.json'],
    threw: true,
    error: 'Error: boom',
  };
  const badDoc = makeVerdict(runDir, { checks: [thrownPass], verdict: 'fail', exitCode: 1 });
  const bad = validateVerdict(badDoc);
  assert.ok(hasCode(bad, 'CHECK_THROWN_MUST_FAIL'));
  assert.equal(bad.ok, false);

  const thrownFail = {
    id: 'unexpected-throw',
    status: 'fail',
    expected: 'scenario completes',
    actual: { error: 'Error: boom' },
    evidence: [],
    threw: true,
    error: 'Error: boom',
  };
  const okFail = makeVerdict(runDir, { checks: [thrownFail] });
  assert.equal(okFail.verdict, 'fail');
  assert.deepEqual(validateVerdict(okFail), { ok: true, issues: [] });

  const missingError = makeVerdict(runDir, { checks: [{ ...thrownFail, error: undefined }] });
  assert.ok(hasCode(validateVerdict(missingError), 'CHECK_THROWN_ERROR_MISSING'));
  const errorWithoutThrew = makeVerdict(runDir, { checks: [makeCheck({ error: 'boom' })] });
  assert.ok(hasCode(validateVerdict(errorWithoutThrew), 'CHECK_ERROR_WITHOUT_THREW'));
  const nonJson = makeVerdict(runDir, { checks: [makeCheck({ actual: { value: Number.NaN } })] });
  assert.ok(hasCode(validateVerdict(nonJson), 'CHECK_ACTUAL_NOT_JSON_SAFE'));
  const duplicateIds = makeVerdict(runDir, { checks: [makeCheck({ id: 'same' }), makeCheck({ id: 'same' })] });
  assert.ok(hasCode(validateVerdict(duplicateIds), 'CHECK_ID_DUPLICATE'));
});

test('environment-invalid and inconclusive verdicts follow the documented precedence', () => {
  const { runDir } = makeRun();
  const passCheck = makeCheck({ id: 'passes' });
  const envInvalidCheck = makeCheck({ id: 'env-setup', status: 'environment-invalid', expected: 'environment ready', actual: 'dsh not running', evidence: [] });
  const inconclusiveCheck = makeCheck({ id: 'needs-review', status: 'inconclusive', expected: 'proven', actual: 'not proven', evidence: [] });
  const failCheck = makeCheck({ id: 'fails', status: 'fail', expected: true, actual: false, evidence: [] });

  const envInvalid = makeVerdict(runDir, { checks: [passCheck, envInvalidCheck] });
  assert.equal(envInvalid.verdict, 'environment-invalid');
  assert.equal(envInvalid.exitCode, 2);
  assert.deepEqual(validateVerdict(envInvalid), { ok: true, issues: [] });

  const inconclusive = makeVerdict(runDir, { checks: [passCheck, inconclusiveCheck] });
  assert.equal(inconclusive.verdict, 'inconclusive');
  assert.equal(inconclusive.exitCode, 3);
  assert.deepEqual(validateVerdict(inconclusive), { ok: true, issues: [] });

  const explicitEnv = makeVerdict(runDir, { environment: { status: 'environment-invalid', issues: ['DSH server did not start'] } });
  assert.equal(explicitEnv.verdict, 'environment-invalid');
  assert.equal(explicitEnv.exitCode, 2);
  assert.deepEqual(validateVerdict(explicitEnv), { ok: true, issues: [] });

  const failAndEnv = makeVerdict(runDir, { checks: [failCheck], environment: { status: 'environment-invalid' } });
  assert.equal(failAndEnv.verdict, 'fail');
  assert.equal(failAndEnv.exitCode, 1);
  assert.deepEqual(validateVerdict(failAndEnv), { ok: true, issues: [] });

  assert.equal(deriveFinalVerdict([passCheck, inconclusiveCheck]), 'inconclusive');
  assert.equal(deriveFinalVerdict([inconclusiveCheck, envInvalidCheck]), 'environment-invalid');

  const empty = makeVerdict(runDir, {
    checks: [],
    environment: { status: 'environment-invalid', details: { phase: 'setup' } },
    evidence: { version: 1, algorithm: 'sha256', files: [] },
  });
  assert.equal(empty.verdict, 'environment-invalid');
  assert.equal(empty.exitCode, 2);
  assert.deepEqual(empty.tally, { total: 0, pass: 0, fail: 0, 'environment-invalid': 0, inconclusive: 0 });
  assert.deepEqual(validateVerdict(empty), { ok: true, issues: [] });

  const emptyPass = makeVerdict(runDir, {
    checks: [],
    verdict: 'pass',
    exitCode: 0,
    evidence: { version: 1, algorithm: 'sha256', files: [] },
  });
  assert.ok(hasCode(validateVerdict(emptyPass), 'VERDICT_MISMATCH'));

  const passWithEnv = makeVerdict(runDir, {
    checks: [passCheck],
    environment: { status: 'environment-invalid' },
    verdict: 'pass',
    exitCode: 0,
  });
  const passWithEnvResult = validateVerdict(passWithEnv);
  assert.ok(hasCode(passWithEnvResult, 'VERDICT_MISMATCH'));
  assert.ok(hasCode(passWithEnvResult, 'PASS_WITH_INVALID_ENVIRONMENT'));

  const emptyInconclusive = makeVerdict(runDir, {
    checks: [],
    verdict: 'inconclusive',
    exitCode: 3,
    evidence: { version: 1, algorithm: 'sha256', files: [] },
  });
  assert.deepEqual(validateVerdict(emptyInconclusive), { ok: true, issues: [] });
});

test('pass verdicts are refused when tally or evidence is inconsistent', () => {
  const { runDir } = makeRun();
  const valid = makeVerdict(runDir);
  const badTally = { ...valid, tally: { ...valid.tally, pass: valid.tally.pass + 1, total: valid.tally.total + 1 } };
  const tallyResult = validateVerdict(badTally);
  assert.equal(tallyResult.ok, false);
  assert.ok(hasCode(tallyResult, 'TALLY_MISMATCH'));

  const outside = makeVerdict(runDir, { checks: [makeCheck({ evidence: ['log.txt'] })] });
  const outsideResult = validateVerdict(outside);
  assert.equal(outsideResult.ok, false);
  assert.ok(hasCode(outsideResult, 'CITATION_NOT_IN_MANIFEST'));
  assert.ok(hasCode(outsideResult, 'PASS_WITH_INVALID_EVIDENCE'));

  const duplicateEvidence = { ...valid.evidence, files: [...valid.evidence.files, { ...valid.evidence.files[0] }] };
  const duplicateResult = validateVerdict({ ...valid, evidence: duplicateEvidence });
  assert.ok(hasCode(duplicateResult, 'MANIFEST_DUPLICATE_PATH'));
  assert.ok(hasCode(duplicateResult, 'PASS_WITH_INVALID_EVIDENCE'));

  const escapeEvidence = { ...valid.evidence, files: [{ path: '../outside.json', bytes: 1, sha256: 'b'.repeat(64) }] };
  const escapeResult = validateVerdict({ ...valid, evidence: escapeEvidence });
  assert.ok(hasCode(escapeResult, 'MANIFEST_PATH_TRAVERSAL'));
  assert.ok(hasCode(escapeResult, 'CITATION_NOT_IN_MANIFEST'));
  assert.ok(hasCode(escapeResult, 'PASS_WITH_INVALID_EVIDENCE'));

  writeFileSync(join(runDir, 'summary.json'), '{"status":"fail","count":2}');
  const drift = validateVerdict(valid, { runDir });
  assert.equal(drift.ok, false);
  assert.ok(hasCode(drift, 'MANIFEST_HASH_MISMATCH'));
  assert.ok(hasCode(drift, 'PASS_WITH_INVALID_EVIDENCE'));
  // Structural validation without runDir cannot observe on-disk drift.
  assert.deepEqual(validateVerdict(valid), { ok: true, issues: [] });

  unlinkSync(join(runDir, 'summary.json'));
  const missing = validateVerdict(valid, { runDir });
  assert.ok(hasCode(missing, 'MANIFEST_FILE_MISSING'));
  assert.ok(hasCode(missing, 'PASS_WITH_INVALID_EVIDENCE'));
});

test('validateVerdict with runDir verifies event sequence pointers', () => {
  const { runDir, files } = makeRun();
  const badSeq = makeVerdict(runDir, { checks: [makeCheck({ evidence: [`${files.jsonl}#seq=99`] })] });
  const result = validateVerdict(badSeq, { runDir });
  assert.equal(result.ok, false);
  assert.ok(hasCode(result, 'CITATION_UNMATCHED_SEQ'));
  assert.equal(issuePath(result, 'CITATION_UNMATCHED_SEQ'), 'checks[0].evidence[0]');
  assert.ok(hasCode(result, 'PASS_WITH_INVALID_EVIDENCE'));
  const goodSeq = makeVerdict(runDir, { checks: [makeCheck({ evidence: [`${files.jsonl}#seq=1`, files.summary] })] });
  assert.deepEqual(validateVerdict(goodSeq, { runDir }), { ok: true, issues: [] });
});

test('validateVerdict reports non-JSON-safe documents without throwing', () => {
  const { runDir } = makeRun();
  const valid = makeVerdict(runDir);
  const cyclic = { ...valid };
  cyclic.environment = { status: 'valid', details: cyclic };
  const cyclicResult = validateVerdict(cyclic);
  assert.equal(cyclicResult.ok, false);
  assert.ok(hasCode(cyclicResult, 'VERDICT_NOT_JSON_SAFE'));
  assert.ok(hasCode(cyclicResult, 'ENVIRONMENT_DETAILS_NOT_JSON_SAFE'));
  const withNaN = { ...valid, environment: { status: 'valid', details: { latency: Number.NaN } } };
  assert.ok(hasCode(validateVerdict(withNaN), 'VERDICT_NOT_JSON_SAFE'));
  const withFunction = { ...valid, extra: () => 'nope' };
  assert.equal(validateVerdict(withFunction).ok, false);
  const badActual = makeVerdict(runDir, { checks: [makeCheck({ actual: new Date() })] });
  assert.ok(hasCode(validateVerdict(badActual), 'CHECK_ACTUAL_NOT_JSON_SAFE'));
  // A hostile property accessor is reported, not thrown.
  const hostile = { ...valid };
  Object.defineProperty(hostile, 'scenario', {
    enumerable: true,
    get() {
      throw new Error('getter exploded');
    },
  });
  const hostileResult = validateVerdict(hostile);
  assert.equal(hostileResult.ok, false);
  assert.ok(hostileResult.issues.length > 0);
});
