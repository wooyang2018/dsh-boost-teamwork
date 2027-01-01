import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { gzipSync } from 'node:zlib';
import {
  DEFAULT_CATALOG_URL,
  EXPECTED_REPO,
  boundedFetch,
  canonicalGithubRepo,
  checkMarket,
  classifyTarballUrl,
  normalizeRepositorySlug,
  parseCatalog,
  probeRaster,
} from '../tools/release/market.mjs';
import { main as marketMain } from '../tools/release/check-market.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const MARKET_CLI = path.join(REPO_ROOT, 'tools', 'release', 'check-market.mjs');
const ICON_BYTES = fs.readFileSync(path.join(REPO_ROOT, 'icon-180.png'));
const CATALOG_URL = DEFAULT_CATALOG_URL;
const ICON_URL = EXPECTED_REPO.icon;
const TARBALL_URL = EXPECTED_REPO.tarball;
const VERSIONED_TARBALL_URL = 'https://github.com/wooyang2018/dsh-boost-teamwork/releases/download/v0.1.1/dsh-boost-teamwork.tgz';
const NPM_URL = 'https://registry.npmjs.org/dsh-boost-teamwork/latest';

function tempDir(t, prefix = 'bt-market-') {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function writeFile(root, relative, content) {
  const full = path.join(root, ...relative.split('/'));
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

function makeFixture(t, { version = '0.1.1', manifestOverrides = {}, screenshots = null, writeScreenshots = true } = {}) {
  const root = tempDir(t);
  const shots = screenshots ?? ['docs/screenshots/one.png'];
  const manifest = {
    name: 'dsh-boost-teamwork',
    version,
    repository: { type: 'git', url: 'git+https://github.com/wooyang2018/dsh-boost-teamwork.git' },
    dsh: { bundle: { patch: './cordis.patch.yml' } },
    ...manifestOverrides,
  };
  writeFile(root, 'package.json', `${JSON.stringify(manifest, null, 2)}\n`);
  writeFile(root, 'cordis.patch.yml', 'plugins: []\n');
  writeFile(root, 'icon-180.png', ICON_BYTES);
  writeFile(root, 'screenshots.json', `${JSON.stringify(shots)}\n`);
  if (writeScreenshots) {
    for (const shot of shots) {
      if (typeof shot !== 'string' || shot.trim() === '' || path.isAbsolute(shot) || shot.includes('..')) continue;
      writeFile(root, shot, ICON_BYTES);
    }
  }
  return root;
}

function catalogEntry(overrides = {}) {
  return {
    name: 'dsh-boost-teamwork',
    owner: 'wooyang2018',
    url: 'https://github.com/wooyang2018/dsh-boost-teamwork',
    category: 'workflow',
    description: {
      en: 'Adds /boost reasoning iterations and /teamwork multi-agent runs with isolated Git worktrees, native approval cards, and evidence-checked gates.',
      zh: '提供 /boost 迭代推理与 /teamwork 多智能体长任务编排，使用独立 Git worktree、原生审批卡片和证据校验门禁。',
    },
    npm: 'dsh-boost-teamwork',
    version: '0.1.1',
    icon: ICON_URL,
    tarball: TARBALL_URL,
    ...overrides,
  };
}

function catalogText(entries) {
  return JSON.stringify({ name: 'awesome-dsh-plugin', updated: '2027-01-01', count: entries.length, plugins: entries });
}

function fakeResponse({ status = 200, headers = {}, body = '', finalUrl } = {}) {
  const normalizedHeaders = {};
  for (const [key, value] of Object.entries(headers)) normalizedHeaders[key.toLowerCase()] = value;
  return {
    status,
    headers: normalizedHeaders,
    body: Buffer.isBuffer(body) ? body : Buffer.from(String(body)),
    ...(finalUrl === undefined ? {} : { finalUrl }),
  };
}

function errorWithCode(code, message = 'fake failure') {
  const error = new Error(message);
  error.code = code;
  return error;
}

function defaultHandlers({ version = '0.1.1' } = {}) {
  return {
    [`GET ${CATALOG_URL}`]: fakeResponse({
      headers: { 'content-type': 'application/json' },
      body: catalogText([catalogEntry({ version })]),
    }),
    [`GET ${ICON_URL}`]: fakeResponse({ headers: { 'content-type': 'image/png' }, body: ICON_BYTES }),
    [`HEAD ${TARBALL_URL}`]: fakeResponse({
      headers: { 'content-type': 'application/octet-stream', 'content-length': '1234' },
      finalUrl: `https://github.com/wooyang2018/dsh-boost-teamwork/releases/download/v${version}/dsh-boost-teamwork.tgz`,
    }),
    [`GET ${NPM_URL}`]: fakeResponse({
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'dsh-boost-teamwork', version }),
    }),
  };
}

function makeFakeFetch(overrides = {}, { version = '0.1.1' } = {}) {
  const handlers = { ...defaultHandlers({ version }), ...overrides };
  const calls = [];
  const fetchFn = async (url, options = {}) => {
    const method = String(options.method ?? 'GET').toUpperCase();
    calls.push({ url, method, options: { ...options } });
    const handler = handlers[`${method} ${url}`];
    if (handler === undefined) throw errorWithCode('ENOENT', 'unexpected fake request');
    const value = typeof handler === 'function' ? await handler(options) : handler;
    if (value instanceof Error) throw value;
    return value;
  };
  return { fetch: fetchFn, calls };
}

async function runCheck(root, fake, options = {}) {
  return checkMarket({ root, fetch: fake.fetch, timeoutMs: 2000, ...options });
}

function issueCodes(result) {
  return result.issues.map((item) => item.code);
}

async function invokeMain(argv, dependencies = {}) {
  let stdout = '';
  let stderr = '';
  const io = {
    stdout: { write(chunk) { stdout += chunk; } },
    stderr: { write(chunk) { stderr += chunk; } },
  };
  const exitCode = await marketMain(argv, io, dependencies);
  return { exitCode, stdout, stderr };
}

// ---------------------------------------------------------------------------
// Listed, missing, unknown.
// ---------------------------------------------------------------------------

test('listed: consistent catalog entry, assets, and npm latest pass with exit 0', async (t) => {
  const root = makeFixture(t);
  const fake = makeFakeFetch();
  const result = await runCheck(root, fake);
  assert.equal(result.state, 'listed');
  assert.equal(result.ok, true);
  assert.equal(result.exitCode, 0);
  assert.deepEqual(result.issues, []);
  assert.deepEqual(result.warnings, []);
  assert.equal(result.package, 'dsh-boost-teamwork');
  assert.equal(result.version, '0.1.1');
  assert.deepEqual(result.entry.fields, {
    url: 'ok',
    name: 'ok',
    owner: 'ok',
    category: 'ok',
    description: 'ok',
    icon: 'ok',
    tarball: 'ok',
    npm: 'ok',
    version: 'ok',
  });
  assert.equal(result.assets.icon.state, 'ok');
  assert.equal(result.assets.tarball.state, 'ok');
  assert.equal(result.assets.tarball.form, 'stable');
  assert.equal(result.assets.tarball.releaseTag, 'v0.1.1');
  assert.equal(result.npm.state, 'ok');
  assert.equal(result.npm.latest, '0.1.1');
  assert.equal(result.local.ok, true);
  assert.deepEqual(fake.calls.map((call) => `${call.method} ${call.url}`), [
    `GET ${CATALOG_URL}`,
    `GET ${ICON_URL}`,
    `HEAD ${TARBALL_URL}`,
    `GET ${NPM_URL}`,
  ]);
});

test('listed: accepts upstream full name and versioned tarball canonicalization', async (t) => {
  const root = makeFixture(t);
  const fake = makeFakeFetch({
    [`GET ${CATALOG_URL}`]: fakeResponse({
      headers: { 'content-type': 'application/json' },
      body: catalogText([catalogEntry({
        name: 'wooyang2018/dsh-boost-teamwork',
        tarball: VERSIONED_TARBALL_URL,
      })]),
    }),
    [`HEAD ${VERSIONED_TARBALL_URL}`]: fakeResponse({
      headers: { 'content-type': 'application/octet-stream', 'content-length': '1234' },
      finalUrl: VERSIONED_TARBALL_URL,
    }),
  });
  const result = await runCheck(root, fake);
  assert.equal(result.state, 'listed');
  assert.equal(result.exitCode, 0);
  assert.equal(result.ok, true);
  assert.deepEqual(issueCodes(result), []);
  assert.equal(result.entry.fields.name, 'ok');
  assert.equal(result.entry.fields.tarball, 'ok');
  assert.equal(result.assets.tarball.state, 'ok');
  assert.equal(result.assets.tarball.form, 'versioned');
  assert.deepEqual(result.warnings.map((item) => item.code), ['catalog.tarball-canonicalized']);
});

test('missing: successful catalog fetch without the target entry exits 1 and skips remote checks', async (t) => {
  const root = makeFixture(t);
  const fake = makeFakeFetch({
    [`GET ${CATALOG_URL}`]: fakeResponse({
      headers: { 'content-type': 'application/json' },
      body: catalogText([catalogEntry({
        url: 'https://github.com/another-owner/another-plugin',
        name: 'another-plugin',
        owner: 'another-owner',
      })]),
    }),
  });
  const result = await runCheck(root, fake);
  assert.equal(result.state, 'missing');
  assert.equal(result.ok, false);
  assert.equal(result.exitCode, 1);
  assert.equal(result.catalog.state, 'missing');
  assert.equal(result.catalog.entryCount, 1);
  assert.equal(result.entry.state, 'missing');
  assert.equal(result.assets.icon.state, 'not-checked');
  assert.equal(result.assets.tarball.state, 'not-checked');
  assert.equal(result.npm.state, 'not-checked');
  assert.deepEqual(issueCodes(result), ['catalog.entry-missing']);
  assert.equal(result.issues[0].kind, 'readiness');
  assert.equal(fake.calls.length, 1);
});

test('unknown: catalog network and timeout failures exit 3 and never report missing', async (t) => {
  const root = makeFixture(t);
  for (const error of [errorWithCode('ECONNREFUSED'), errorWithCode('timeout'), errorWithCode('ENOTFOUND')]) {
    const fake = makeFakeFetch({ [`GET ${CATALOG_URL}`]: error });
    const result = await runCheck(root, fake);
    assert.equal(result.state, 'unknown');
    assert.equal(result.ok, false);
    assert.equal(result.exitCode, 3);
    assert.equal(result.catalog.state, 'unknown');
    assert.equal(result.entry.state, 'unknown');
    assert.deepEqual(issueCodes(result), ['catalog.fetch-failed']);
    assert.equal(result.issues[0].kind, 'unknown');
    assert.equal(fake.calls.length, 1);
  }
});

test('unknown: catalog HTTP errors, malformed JSON/shape, and oversize responses exit 3', async (t) => {
  const root = makeFixture(t);
  const cases = [
    { name: 'HTTP 500', handler: fakeResponse({ status: 500, body: 'boom' }), code: 'catalog.http-status' },
    { name: 'HTTP 401', handler: fakeResponse({ status: 401, body: 'denied' }), code: 'catalog.http-status' },
    { name: 'HTTP 404', handler: fakeResponse({ status: 404, body: 'not found' }), code: 'catalog.http-status' },
    { name: 'invalid JSON', handler: fakeResponse({ body: 'not json' }), code: 'catalog.malformed-json' },
    { name: 'object without plugins', handler: fakeResponse({ body: '{"plugins":{}}' }), code: 'catalog.malformed' },
    { name: 'scalar JSON', handler: fakeResponse({ body: '42' }), code: 'catalog.malformed' },
    { name: 'unusable response', handler: {}, code: 'catalog.fetch-failed' },
  ];
  for (const testCase of cases) {
    const fake = makeFakeFetch({ [`GET ${CATALOG_URL}`]: testCase.handler });
    const result = await runCheck(root, fake);
    assert.equal(result.state, 'unknown', testCase.name);
    assert.equal(result.exitCode, 3, testCase.name);
    assert.equal(result.ok, false, testCase.name);
    assert.ok(issueCodes(result).includes(testCase.code), `${testCase.name}: ${issueCodes(result)}`);
    assert.equal(result.issues.some((item) => item.code === 'catalog.entry-missing'), false, testCase.name);
  }
  const fake = makeFakeFetch();
  const oversize = await runCheck(root, fake, { maxCatalogBytes: 16 });
  assert.equal(oversize.state, 'unknown');
  assert.equal(oversize.exitCode, 3);
  assert.deepEqual(issueCodes(oversize), ['catalog.fetch-failed']);
  assert.match(oversize.message, /size bound/);
});

// ---------------------------------------------------------------------------
// Catalog entry violations.
// ---------------------------------------------------------------------------

test('entry field mismatches: wrong name, owner, category, description, icon, and tarball each fail readiness', async (t) => {
  const root = makeFixture(t);
  const cases = [
    {
      name: 'wrong name',
      entry: { name: 'wooyang2018/other-plugin' },
      code: 'catalog.name-mismatch',
      field: 'name',
    },
    {
      name: 'wrong owner',
      entry: { owner: 'another-owner' },
      code: 'catalog.owner-mismatch',
      field: 'owner',
    },
    {
      name: 'wrong category',
      entry: { category: 'tools' },
      code: 'catalog.category-mismatch',
      field: 'category',
    },
    {
      name: 'empty description object',
      entry: { description: { en: '   ', zh: '' } },
      code: 'catalog.description-missing',
      field: 'description',
    },
    {
      name: 'missing description',
      entry: { description: undefined },
      code: 'catalog.description-missing',
      field: 'description',
    },
    {
      name: 'wrong icon host',
      entry: { icon: 'https://example.test/icon-180.png' },
      code: 'catalog.icon-mismatch',
      field: 'icon',
      skipFetch: `GET ${ICON_URL}`,
    },
    {
      name: 'wrong icon path',
      entry: { icon: 'https://raw.githubusercontent.com/another-owner/repo/main/icon-180.png' },
      code: 'catalog.icon-mismatch',
      field: 'icon',
      skipFetch: `GET ${ICON_URL}`,
    },
    {
      name: 'wrong tarball filename',
      entry: { tarball: 'https://github.com/wooyang2018/dsh-boost-teamwork/releases/latest/download/other.tgz' },
      code: 'catalog.tarball-mismatch',
      field: 'tarball',
      skipFetch: `HEAD ${TARBALL_URL}`,
    },
    {
      name: 'versioned tarball for wrong version',
      entry: { tarball: 'https://github.com/wooyang2018/dsh-boost-teamwork/releases/download/v0.1.0/dsh-boost-teamwork.tgz' },
      code: 'catalog.tarball-mismatch',
      field: 'tarball',
      skipFetch: `HEAD ${TARBALL_URL}`,
    },
  ];
  for (const testCase of cases) {
    const entry = catalogEntry(testCase.entry);
    if (testCase.entry.description === undefined) delete entry.description;
    const fake = makeFakeFetch({
      [`GET ${CATALOG_URL}`]: fakeResponse({
        headers: { 'content-type': 'application/json' },
        body: catalogText([entry]),
      }),
    });
    const result = await runCheck(root, fake);
    assert.equal(result.state, 'listed', testCase.name);
    assert.equal(result.exitCode, 1, testCase.name);
    assert.equal(result.ok, false, testCase.name);
    assert.ok(issueCodes(result).includes(testCase.code), `${testCase.name}: ${issueCodes(result)}`);
    assert.equal(result.entry.fields[testCase.field], 'mismatch', testCase.name);
    if (testCase.skipFetch !== undefined) {
      assert.equal(fake.calls.some((call) => `${call.method} ${call.url}` === testCase.skipFetch), false, testCase.name);
    }
  }
});

test('wrong repository URL: catalog entry for another repository is reported missing, not listed', async (t) => {
  const root = makeFixture(t);
  for (const url of [
    'https://github.com/another-owner/dsh-boost-teamwork',
    'https://github.com/wooyang2018/another-plugin',
    'https://user:pass@github.com/wooyang2018/dsh-boost-teamwork',
  ]) {
    const fake = makeFakeFetch({
      [`GET ${CATALOG_URL}`]: fakeResponse({
        headers: { 'content-type': 'application/json' },
        body: catalogText([catalogEntry({ url })]),
      }),
    });
    const result = await runCheck(root, fake);
    assert.equal(result.state, 'missing', url);
    assert.equal(result.exitCode, 1, url);
    assert.deepEqual(issueCodes(result), ['catalog.entry-missing'], url);
    assert.equal(fake.calls.length, 1, url);
  }
});

test('duplicate catalog entries fail readiness while remaining listed', async (t) => {
  const root = makeFixture(t);
  const fake = makeFakeFetch({
    [`GET ${CATALOG_URL}`]: fakeResponse({
      headers: { 'content-type': 'application/json' },
      body: catalogText([catalogEntry(), catalogEntry({ name: 'wooyang2018/dsh-boost-teamwork' })]),
    }),
  });
  const result = await runCheck(root, fake);
  assert.equal(result.state, 'listed');
  assert.equal(result.exitCode, 1);
  assert.equal(result.catalog.matchedEntries, 2);
  assert.ok(issueCodes(result).includes('catalog.duplicate-entry'));
});

test('entry present with an older version stays listed and reports separate sync issues', async (t) => {
  const root = makeFixture(t);
  const fake = makeFakeFetch({
    [`GET ${CATALOG_URL}`]: fakeResponse({
      headers: { 'content-type': 'application/json' },
      body: catalogText([catalogEntry({ version: '0.1.0' })]),
    }),
    [`GET ${NPM_URL}`]: fakeResponse({
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'dsh-boost-teamwork', version: '0.1.0' }),
    }),
    [`HEAD ${TARBALL_URL}`]: fakeResponse({
      headers: { 'content-type': 'application/octet-stream', 'content-length': '1234' },
      finalUrl: TARBALL_URL,
    }),
  });
  const result = await runCheck(root, fake);
  assert.equal(result.state, 'listed');
  assert.equal(result.ok, false);
  assert.equal(result.exitCode, 1);
  assert.equal(result.entry.fields.version, 'sync-issue');
  assert.ok(issueCodes(result).includes('catalog.version-sync'));
  assert.ok(issueCodes(result).includes('npm.latest-mismatch'));
  assert.equal(result.issues.find((item) => item.code === 'catalog.version-sync').kind, 'sync');
  assert.equal(result.issues.some((item) => item.kind === 'unknown'), false);
  assert.equal(result.npm.latest, '0.1.0');
});

test('stable tarball resolving to another release tag fails as a sync issue', async (t) => {
  const root = makeFixture(t);
  const fake = makeFakeFetch({
    [`HEAD ${TARBALL_URL}`]: fakeResponse({
      headers: { 'content-type': 'application/octet-stream', 'content-length': '1234' },
      finalUrl: 'https://github.com/wooyang2018/dsh-boost-teamwork/releases/download/v0.1.0/dsh-boost-teamwork.tgz',
    }),
  });
  const result = await runCheck(root, fake);
  assert.equal(result.state, 'listed');
  assert.equal(result.exitCode, 1);
  assert.equal(result.assets.tarball.state, 'mismatch');
  assert.equal(result.assets.tarball.releaseTag, 'v0.1.0');
  const syncIssue = result.issues.find((item) => item.code === 'asset.tarball-version-mismatch');
  assert.ok(syncIssue);
  assert.equal(syncIssue.kind, 'sync');
  assert.equal(result.issues.some((item) => item.kind === 'unknown'), false);
});

// ---------------------------------------------------------------------------
// Local manifest and market material.
// ---------------------------------------------------------------------------

test('local manifest: wrong name or repository mapping is a readiness violation', async (t) => {
  const cases = [
    {
      name: 'wrong package name',
      overrides: { name: 'another-package' },
      code: 'local.name-mismatch',
    },
    {
      name: 'wrong repository owner',
      overrides: { repository: { type: 'git', url: 'git+https://github.com/another-owner/dsh-boost-teamwork.git' } },
      code: 'local.repository-mismatch',
    },
    {
      name: 'missing repository',
      overrides: { repository: undefined },
      code: 'local.repository-mismatch',
    },
    {
      name: 'non-GitHub repository',
      overrides: { repository: { type: 'git', url: 'https://gitlab.com/wooyang2018/dsh-boost-teamwork.git' } },
      code: 'local.repository-mismatch',
    },
  ];
  for (const testCase of cases) {
    const root = makeFixture(t, { manifestOverrides: testCase.overrides });
    const fake = makeFakeFetch();
    const result = await runCheck(root, fake);
    assert.equal(result.state, 'listed', testCase.name);
    assert.equal(result.exitCode, 1, testCase.name);
    assert.ok(issueCodes(result).includes(testCase.code), `${testCase.name}: ${issueCodes(result)}`);
    assert.equal(result.local.ok, false, testCase.name);
  }
});

test('local manifest: dsh.bundle.patch must be declared and reference existing files', async (t) => {
  const missingBundle = makeFixture(t, { manifestOverrides: { dsh: {} } });
  const fakeOne = makeFakeFetch();
  const missingResult = await runCheck(missingBundle, fakeOne);
  assert.equal(missingResult.state, 'listed');
  assert.equal(missingResult.exitCode, 1);
  assert.ok(issueCodes(missingResult).includes('local.bundle-patch-missing'));

  const missingFile = makeFixture(t);
  fs.rmSync(path.join(missingFile, 'cordis.patch.yml'));
  const fakeTwo = makeFakeFetch();
  const fileResult = await runCheck(missingFile, fakeTwo);
  assert.equal(fileResult.exitCode, 1);
  assert.ok(issueCodes(fileResult).includes('local.bundle-patch-missing'));

  const escaping = makeFixture(t, {
    manifestOverrides: { dsh: { bundle: { patch: '../outside.yml' } } },
  });
  const fakeThree = makeFakeFetch();
  const escapeResult = await runCheck(escaping, fakeThree);
  assert.equal(escapeResult.exitCode, 1);
  assert.ok(issueCodes(escapeResult).includes('local.bundle-patch-missing'));

  const listForm = makeFixture(t, {
    manifestOverrides: { dsh: { bundle: { patch: ['./cordis.patch.yml'] } } },
  });
  const fakeFour = makeFakeFetch();
  const listResult = await runCheck(listForm, fakeFour);
  assert.equal(listResult.exitCode, 0);
  assert.equal(listResult.ok, true);
});

test('local icon: missing, unreadable, and non-raster files fail readiness', async (t) => {
  const missing = makeFixture(t);
  fs.rmSync(path.join(missing, 'icon-180.png'));
  const missingResult = await runCheck(missing, makeFakeFetch());
  assert.equal(missingResult.exitCode, 1);
  assert.equal(missingResult.state, 'listed');
  assert.ok(issueCodes(missingResult).includes('local.icon-missing'));

  const invalid = makeFixture(t);
  writeFile(invalid, 'icon-180.png', 'this is not an image');
  const invalidResult = await runCheck(invalid, makeFakeFetch());
  assert.equal(invalidResult.exitCode, 1);
  assert.ok(issueCodes(invalidResult).includes('local.icon-invalid'));

  const truncated = makeFixture(t);
  writeFile(truncated, 'icon-180.png', ICON_BYTES.subarray(0, 32));
  const truncatedResult = await runCheck(truncated, makeFakeFetch());
  assert.equal(truncatedResult.exitCode, 1);
  assert.ok(issueCodes(truncatedResult).includes('local.icon-invalid'));
});

test('local screenshots.json: missing, malformed, wrong count, escape, missing file, and non-raster entries fail', async (t) => {
  const cases = [
    {
      name: 'missing manifest',
      setup: (root) => fs.rmSync(path.join(root, 'screenshots.json')),
      code: 'local.screenshots-missing',
    },
    {
      name: 'invalid JSON',
      setup: (root) => writeFile(root, 'screenshots.json', '{not json'),
      code: 'local.screenshots-invalid',
    },
    {
      name: 'not an array',
      setup: (root) => writeFile(root, 'screenshots.json', '{"a":1}'),
      code: 'local.screenshots-invalid',
    },
    {
      name: 'zero entries',
      fixture: { screenshots: [] },
      code: 'local.screenshots-count',
    },
    {
      name: 'nine entries',
      fixture: { screenshots: Array.from({ length: 9 }, (_, index) => `docs/screenshots/${index + 1}.png`) },
      code: 'local.screenshots-count',
    },
    {
      name: 'path escape',
      fixture: { screenshots: ['../outside.png'] },
      code: 'local.screenshots-escape',
    },
    {
      name: 'absolute path',
      fixture: { screenshots: ['/tmp/outside.png'] },
      code: 'local.screenshots-escape',
    },
    {
      name: 'missing file',
      fixture: { screenshots: ['docs/screenshots/missing.png'], writeScreenshots: false },
      code: 'local.screenshot-missing',
    },
    {
      name: 'non-string entry',
      setup: (root) => writeFile(root, 'screenshots.json', '[42]'),
      code: 'local.screenshots-invalid',
    },
    {
      name: 'non-raster content',
      setup: (root) => writeFile(root, 'docs/screenshots/one.png', 'not an image'),
      code: 'local.screenshot-invalid',
    },
    {
      name: 'truncated raster',
      setup: (root) => writeFile(root, 'docs/screenshots/one.png', ICON_BYTES.subarray(0, 40)),
      code: 'local.screenshot-invalid',
    },
  ];
  for (const testCase of cases) {
    const root = makeFixture(t, testCase.fixture ?? {});
    if (testCase.setup) testCase.setup(root);
    const result = await runCheck(root, makeFakeFetch());
    assert.equal(result.state, 'listed', testCase.name);
    assert.equal(result.exitCode, 1, testCase.name);
    assert.equal(result.ok, false, testCase.name);
    assert.ok(issueCodes(result).includes(testCase.code), `${testCase.name}: ${issueCodes(result)}`);
    assert.equal(result.local.ok, false, testCase.name);
  }
});

test('local manifest read and version errors return exit 2', async (t) => {
  const empty = tempDir(t);
  const fakeEmpty = makeFakeFetch();
  const unreadable = await runCheck(empty, fakeEmpty);
  assert.equal(unreadable.exitCode, 2);
  assert.equal(unreadable.state, 'unknown');
  assert.ok(issueCodes(unreadable).includes('local.manifest-unreadable'));
  assert.equal(fakeEmpty.calls.length, 0);

  const invalidJson = tempDir(t);
  writeFile(invalidJson, 'package.json', '{broken');
  const invalid = await runCheck(invalidJson, makeFakeFetch());
  assert.equal(invalid.exitCode, 2);
  assert.ok(issueCodes(invalid).includes('local.manifest-invalid'));

  const badVersion = tempDir(t);
  writeFile(badVersion, 'package.json', `${JSON.stringify({ name: 'dsh-boost-teamwork', version: 'not-semver' })}\n`);
  const defaultVersion = await runCheck(badVersion, makeFakeFetch());
  assert.equal(defaultVersion.exitCode, 2);
  assert.ok(issueCodes(defaultVersion).includes('version-invalid'));

  const root = makeFixture(t, { manifestOverrides: { version: 'not-semver' } });
  const explicit = await runCheck(root, makeFakeFetch(), { version: '0.1.1' });
  assert.equal(explicit.state, 'listed');
  assert.equal(explicit.exitCode, 1);
  assert.ok(issueCodes(explicit).includes('local.version-invalid'));
});

// ---------------------------------------------------------------------------
// npm mapping and latest version.
// ---------------------------------------------------------------------------

test('npm mapping: catalog npm must match the package and latest must match the requested version', async (t) => {
  const root = makeFixture(t);
  const cases = [
    {
      name: 'catalog npm mismatch',
      handlers: {
        [`GET ${CATALOG_URL}`]: fakeResponse({
          headers: { 'content-type': 'application/json' },
          body: catalogText([catalogEntry({ npm: 'another-package' })]),
        }),
      },
      exitCode: 1,
      code: 'catalog.npm-mismatch',
      npmState: 'skipped',
      expectNoNpmCall: true,
    },
    {
      name: 'catalog npm missing',
      handlers: {
        [`GET ${CATALOG_URL}`]: fakeResponse({
          headers: { 'content-type': 'application/json' },
          body: catalogText([catalogEntry({ npm: null })]),
        }),
      },
      exitCode: 1,
      code: 'catalog.npm-mismatch',
      npmState: 'skipped',
      expectNoNpmCall: true,
    },
    {
      name: 'npm latest older than requested',
      handlers: {
        [`GET ${NPM_URL}`]: fakeResponse({
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'dsh-boost-teamwork', version: '0.1.0' }),
        }),
      },
      exitCode: 1,
      code: 'npm.latest-mismatch',
      npmState: 'mismatch',
    },
    {
      name: 'npm package absent',
      handlers: { [`GET ${NPM_URL}`]: fakeResponse({ status: 404, body: 'not found' }) },
      exitCode: 1,
      code: 'npm.package-missing',
      npmState: 'unavailable',
    },
    {
      name: 'npm server error',
      handlers: { [`GET ${NPM_URL}`]: fakeResponse({ status: 500, body: 'boom' }) },
      exitCode: 3,
      code: 'npm.unknown',
      npmState: 'unknown',
    },
    {
      name: 'npm network failure',
      handlers: { [`GET ${NPM_URL}`]: errorWithCode('ECONNREFUSED') },
      exitCode: 3,
      code: 'npm.unknown',
      npmState: 'unknown',
    },
    {
      name: 'npm timeout',
      handlers: { [`GET ${NPM_URL}`]: errorWithCode('timeout') },
      exitCode: 3,
      code: 'npm.unknown',
      npmState: 'unknown',
    },
    {
      name: 'npm malformed JSON',
      handlers: { [`GET ${NPM_URL}`]: fakeResponse({ body: '{' }) },
      exitCode: 3,
      code: 'npm.unknown',
      npmState: 'unknown',
    },
    {
      name: 'npm missing version',
      handlers: { [`GET ${NPM_URL}`]: fakeResponse({ body: JSON.stringify({ name: 'dsh-boost-teamwork' }) }) },
      exitCode: 3,
      code: 'npm.unknown',
      npmState: 'unknown',
    },
    {
      name: 'npm metadata name mismatch',
      handlers: {
        [`GET ${NPM_URL}`]: fakeResponse({
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'another-package', version: '0.1.1' }),
        }),
      },
      exitCode: 1,
      code: 'npm.name-mismatch',
      npmState: 'mismatch',
    },
  ];
  for (const testCase of cases) {
    const fake = makeFakeFetch(testCase.handlers);
    const result = await runCheck(root, fake);
    assert.equal(result.state, 'listed', testCase.name);
    assert.equal(result.exitCode, testCase.exitCode, testCase.name);
    assert.equal(result.ok, false, testCase.name);
    assert.ok(issueCodes(result).includes(testCase.code), `${testCase.name}: ${issueCodes(result)}`);
    assert.equal(result.npm.state, testCase.npmState, testCase.name);
    if (testCase.expectNoNpmCall) {
      assert.equal(fake.calls.some((call) => call.url === NPM_URL), false, testCase.name);
    }
  }
});

// ---------------------------------------------------------------------------
// Advertised remote assets.
// ---------------------------------------------------------------------------

test('remote icon: unreachable, invalid content, and unknown network outcomes are classified', async (t) => {
  const root = makeFixture(t);
  const cases = [
    {
      name: 'icon 404',
      handler: fakeResponse({ status: 404, body: 'missing' }),
      exitCode: 1,
      code: 'asset.icon-unreachable',
      state: 'unavailable',
    },
    {
      name: 'icon 403',
      handler: fakeResponse({ status: 403, body: 'denied' }),
      exitCode: 3,
      code: 'asset.icon-unknown',
      state: 'unknown',
    },
    {
      name: 'icon 500',
      handler: fakeResponse({ status: 500, body: 'boom' }),
      exitCode: 3,
      code: 'asset.icon-unknown',
      state: 'unknown',
    },
    {
      name: 'icon HTML content type',
      handler: fakeResponse({ headers: { 'content-type': 'text/html' }, body: '<html></html>' }),
      exitCode: 1,
      code: 'asset.icon-invalid',
      state: 'unavailable',
    },
    {
      name: 'icon invalid bytes',
      handler: fakeResponse({ headers: { 'content-type': 'image/png' }, body: 'not a png' }),
      exitCode: 1,
      code: 'asset.icon-invalid',
      state: 'unavailable',
    },
    {
      name: 'icon network failure',
      handler: errorWithCode('ECONNREFUSED'),
      exitCode: 3,
      code: 'asset.icon-unknown',
      state: 'unknown',
    },
    {
      name: 'icon timeout',
      handler: errorWithCode('timeout'),
      exitCode: 3,
      code: 'asset.icon-unknown',
      state: 'unknown',
    },
  ];
  for (const testCase of cases) {
    const fake = makeFakeFetch({ [`GET ${ICON_URL}`]: testCase.handler });
    const result = await runCheck(root, fake);
    assert.equal(result.state, 'listed', testCase.name);
    assert.equal(result.exitCode, testCase.exitCode, testCase.name);
    assert.equal(result.ok, false, testCase.name);
    assert.ok(issueCodes(result).includes(testCase.code), `${testCase.name}: ${issueCodes(result)}`);
    assert.equal(result.assets.icon.state, testCase.state, testCase.name);
  }
});

test('remote tarball: HEAD reachability, unsupported HEAD GET fallback, and failures are classified', async (t) => {
  const root = makeFixture(t);
  const gzipBody = gzipSync(Buffer.from('fake tarball contents'));
  const cases = [
    {
      name: 'HEAD 404',
      handlers: { [`HEAD ${TARBALL_URL}`]: fakeResponse({ status: 404 }) },
      exitCode: 1,
      code: 'asset.tarball-unreachable',
      state: 'unavailable',
    },
    {
      name: 'HEAD 500',
      handlers: { [`HEAD ${TARBALL_URL}`]: fakeResponse({ status: 500 }) },
      exitCode: 3,
      code: 'asset.tarball-unknown',
      state: 'unknown',
    },
    {
      name: 'HEAD network failure',
      handlers: { [`HEAD ${TARBALL_URL}`]: errorWithCode('ECONNREFUSED') },
      exitCode: 3,
      code: 'asset.tarball-unknown',
      state: 'unknown',
    },
    {
      name: 'HEAD HTML response',
      handlers: {
        [`HEAD ${TARBALL_URL}`]: fakeResponse({
          headers: { 'content-type': 'text/html; charset=utf-8' },
        }),
      },
      exitCode: 1,
      code: 'asset.tarball-not-asset',
      state: 'unavailable',
    },
    {
      name: 'HEAD zero length',
      handlers: {
        [`HEAD ${TARBALL_URL}`]: fakeResponse({
          headers: { 'content-type': 'application/octet-stream', 'content-length': '0' },
        }),
      },
      exitCode: 1,
      code: 'asset.tarball-empty',
      state: 'unavailable',
    },
    {
      name: 'HEAD 405 then GET 200',
      handlers: {
        [`HEAD ${TARBALL_URL}`]: fakeResponse({ status: 405 }),
        [`GET ${TARBALL_URL}`]: fakeResponse({
          headers: { 'content-type': 'application/octet-stream' },
          body: gzipBody,
        }),
      },
      exitCode: 0,
      state: 'ok',
      expectFallbackGet: true,
    },
    {
      name: 'HEAD 501 then GET 404',
      handlers: {
        [`HEAD ${TARBALL_URL}`]: fakeResponse({ status: 501 }),
        [`GET ${TARBALL_URL}`]: fakeResponse({ status: 404 }),
      },
      exitCode: 1,
      code: 'asset.tarball-unreachable',
      state: 'unavailable',
    },
    {
      name: 'HEAD 405 then GET timeout',
      handlers: {
        [`HEAD ${TARBALL_URL}`]: fakeResponse({ status: 405 }),
        [`GET ${TARBALL_URL}`]: errorWithCode('timeout'),
      },
      exitCode: 3,
      code: 'asset.tarball-unknown',
      state: 'unknown',
    },
    {
      name: 'HEAD 405 then GET empty',
      handlers: {
        [`HEAD ${TARBALL_URL}`]: fakeResponse({ status: 405 }),
        [`GET ${TARBALL_URL}`]: fakeResponse({
          headers: { 'content-type': 'application/octet-stream' },
          body: Buffer.alloc(0),
        }),
      },
      exitCode: 1,
      code: 'asset.tarball-empty',
      state: 'unavailable',
    },
    {
      name: 'HEAD 200 redirected to a signed asset CDN URL',
      handlers: {
        [`HEAD ${TARBALL_URL}`]: fakeResponse({
          headers: { 'content-type': 'application/octet-stream', 'content-length': '758501' },
          finalUrl: 'https://release-assets.githubusercontent.com/github-production-release-asset/123?token=signed-secret',
        }),
      },
      exitCode: 0,
      state: 'ok',
      assertNoSignedUrl: 'signed-secret',
    },
  ];
  for (const testCase of cases) {
    const fake = makeFakeFetch(testCase.handlers);
    const result = await runCheck(root, fake);
    assert.equal(result.state, 'listed', testCase.name);
    assert.equal(result.exitCode, testCase.exitCode, testCase.name);
    assert.equal(result.assets.tarball.state, testCase.state, testCase.name);
    if (testCase.exitCode !== 0) {
      assert.equal(result.ok, false, testCase.name);
      assert.ok(issueCodes(result).includes(testCase.code), `${testCase.name}: ${issueCodes(result)}`);
    } else {
      assert.equal(result.ok, true, testCase.name);
    }
    if (testCase.expectFallbackGet) {
      assert.equal(fake.calls.filter((call) => call.url === TARBALL_URL).map((call) => call.method).join(','), 'HEAD,GET');
    }
    if (testCase.assertNoSignedUrl) {
      const serialized = JSON.stringify(result);
      assert.equal(serialized.includes(testCase.assertNoSignedUrl), false);
      assert.equal(serialized.includes('release-assets.githubusercontent.com'), false);
    }
  }
});

// ---------------------------------------------------------------------------
// Safety, bounds, and pure helpers.
// ---------------------------------------------------------------------------

test('requests carry no credentials and error text never leaks secrets or URLs', async (t) => {
  const root = makeFixture(t);
  const secret = 'market-secret-token-123456';
  const fake = makeFakeFetch();
  const good = await runCheck(root, fake);
  assert.equal(good.exitCode, 0);
  for (const call of fake.calls) {
    assert.equal('headers' in call.options, false);
    assert.equal('authorization' in call.options, false);
    assert.equal('token' in call.options, false);
  }
  const serializedGood = JSON.stringify(good);
  assert.equal(serializedGood.includes(secret), false);
  assert.equal(/https?:\/\//.test(serializedGood), false);

  for (const handler of [
    errorWithCode('ECONNREFUSED', `failed https://user:${secret}@catalog.example.test/x?token=${secret} Authorization: Bearer ${secret}`),
    fakeResponse({ status: 500, body: `error ${secret} https://user:${secret}@catalog.example.test` }),
  ]) {
    const failing = makeFakeFetch({ [`GET ${CATALOG_URL}`]: handler });
    const result = await runCheck(root, failing);
    assert.equal(result.exitCode, 3);
    const serialized = JSON.stringify(result);
    assert.equal(serialized.includes(secret), false);
    assert.equal(serialized.includes('catalog.example.test'), false);
    assert.equal(/https?:\/\//i.test(serialized), false);
  }
});

test('boundedFetch enforces response size and timeout against a loopback server', async (t) => {
  const server = http.createServer((request, response) => {
    if (request.url === '/ok') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('{"ok":true}');
      return;
    }
    if (request.url === '/large') {
      response.writeHead(200, { 'content-type': 'text/plain' });
      response.end('x'.repeat(4096));
      return;
    }
    if (request.url === '/stream') {
      response.writeHead(200, { 'content-type': 'text/plain' });
      const timer = setInterval(() => {
        if (response.destroyed || response.writableEnded) {
          clearInterval(timer);
          return;
        }
        response.write('x'.repeat(64));
      }, 5);
      response.on('close', () => clearInterval(timer));
      return;
    }
    if (request.url === '/slow') {
      const timer = setTimeout(() => {
        if (!response.destroyed) {
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end('{"late":true}');
        }
      }, 500);
      response.on('close', () => clearTimeout(timer));
      return;
    }
    response.writeHead(404);
    response.end('missing');
  });
  await new Promise((resolvePromise) => server.listen(0, '127.0.0.1', resolvePromise));
  t.after(() => new Promise((resolvePromise) => {
    server.closeAllConnections?.();
    server.close(() => resolvePromise());
  }));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  const ok = await boundedFetch(`${base}/ok`, { method: 'GET', maxBytes: 1024, timeoutMs: 2000 });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.toString('utf8'), '{"ok":true}');

  await assert.rejects(
    boundedFetch(`${base}/large`, { method: 'GET', maxBytes: 100, timeoutMs: 2000 }),
    (error) => error.code === 'too-large' && /limit/.test(error.message),
  );
  await assert.rejects(
    boundedFetch(`${base}/stream`, { method: 'GET', maxBytes: 128, timeoutMs: 2000 }),
    (error) => error.code === 'too-large',
  );

  const started = Date.now();
  await assert.rejects(
    boundedFetch(`${base}/slow`, { method: 'GET', maxBytes: 1024, timeoutMs: 80 }),
    (error) => error.code === 'timeout',
  );
  assert.ok(Date.now() - started < 2000, 'timeout bound was not respected');
});

test('checkMarket uses the bounded default fetch: oversize catalog and slow catalog are unknown exit 3', async (t) => {
  const root = makeFixture(t);
  const server = http.createServer((request, response) => {
    if (request.url === '/big') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(catalogText(Array.from({ length: 20 }, () => catalogEntry())));
      return;
    }
    if (request.url === '/slow') {
      const timer = setTimeout(() => {
        if (!response.destroyed) {
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(catalogText([catalogEntry()]));
        }
      }, 500);
      response.on('close', () => clearTimeout(timer));
      return;
    }
    response.writeHead(404);
    response.end('missing');
  });
  await new Promise((resolvePromise) => server.listen(0, '127.0.0.1', resolvePromise));
  t.after(() => new Promise((resolvePromise) => {
    server.closeAllConnections?.();
    server.close(() => resolvePromise());
  }));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  const big = await checkMarket({
    root,
    catalogUrl: `${base}/big`,
    maxCatalogBytes: 200,
    timeoutMs: 2000,
  });
  assert.equal(big.state, 'unknown');
  assert.equal(big.exitCode, 3);
  assert.deepEqual(issueCodes(big), ['catalog.fetch-failed']);

  const started = Date.now();
  const slow = await checkMarket({
    root,
    catalogUrl: `${base}/slow`,
    timeoutMs: 80,
  });
  assert.equal(slow.state, 'unknown');
  assert.equal(slow.exitCode, 3);
  assert.deepEqual(issueCodes(slow), ['catalog.fetch-failed']);
  assert.ok(Date.now() - started < 2000, 'catalog timeout bound was not respected');
});

test('pure helpers: catalog shapes, repository normalization, tarball forms, and raster probing', () => {
  assert.equal(parseCatalog('[]').ok, true);
  assert.equal(parseCatalog('{"plugins":[]}').ok, true);
  assert.equal(parseCatalog('{"plugins":{}}').ok, false);
  assert.equal(parseCatalog('{').ok, false);

  const repo = canonicalGithubRepo('https://github.com/WooYang2018/DSH-Boost-Teamwork.git');
  assert.equal(repo.slug, 'wooyang2018/dsh-boost-teamwork');
  assert.equal(canonicalGithubRepo('https://github.com/wooyang2018/dsh-boost-teamwork/tree/main'), null);
  assert.equal(canonicalGithubRepo('https://user:pass@github.com/wooyang2018/dsh-boost-teamwork'), null);

  for (const value of [
    'git+https://github.com/wooyang2018/dsh-boost-teamwork.git',
    'https://github.com/wooyang2018/dsh-boost-teamwork',
    'git@github.com:wooyang2018/dsh-boost-teamwork.git',
    'ssh://git@github.com/wooyang2018/dsh-boost-teamwork.git',
    'github:wooyang2018/dsh-boost-teamwork',
    { url: 'git://github.com/wooyang2018/dsh-boost-teamwork.git' },
  ]) {
    assert.equal(normalizeRepositorySlug(value), 'wooyang2018/dsh-boost-teamwork', JSON.stringify(value));
  }
  assert.equal(normalizeRepositorySlug('https://gitlab.com/wooyang2018/dsh-boost-teamwork'), null);
  assert.equal(normalizeRepositorySlug(null), null);

  assert.deepEqual(classifyTarballUrl(TARBALL_URL, '0.1.1'), { form: 'stable', tag: null });
  assert.deepEqual(
    classifyTarballUrl('https://github.com/wooyang2018/dsh-boost-teamwork/releases/download/v0.1.1/dsh-boost-teamwork.tgz', '0.1.1'),
    { form: 'versioned', tag: 'v0.1.1' },
  );
  assert.equal(classifyTarballUrl('https://github.com/wooyang2018/dsh-boost-teamwork/releases/download/v0.1.0/dsh-boost-teamwork.tgz', '0.1.1'), null);
  assert.equal(classifyTarballUrl('https://raw.githubusercontent.com/wooyang2018/dsh-boost-teamwork/main/dsh-boost-teamwork.tgz', '0.1.1'), null);

  const raster = probeRaster(ICON_BYTES);
  assert.equal(raster?.format, 'png');
  assert.ok(raster.width > 0 && raster.height > 0);
  assert.equal(probeRaster(Buffer.from('not an image')), null);
  assert.equal(probeRaster(Buffer.alloc(0)), null);

  const gif = Buffer.alloc(11);
  gif.write('GIF89a', 0, 'latin1');
  gif.writeUInt16LE(3, 6);
  gif.writeUInt16LE(5, 8);
  gif[10] = 0x3b;
  assert.deepEqual(probeRaster(gif), { format: 'gif', width: 3, height: 5 });

  const jpeg = Buffer.alloc(23);
  jpeg[0] = 0xff;
  jpeg[1] = 0xd8;
  jpeg[2] = 0xff;
  jpeg[3] = 0xc0;
  jpeg.writeUInt16BE(17, 4);
  jpeg[6] = 8;
  jpeg.writeUInt16BE(16, 7);
  jpeg.writeUInt16BE(24, 9);
  jpeg[21] = 0xff;
  jpeg[22] = 0xd9;
  assert.deepEqual(probeRaster(jpeg), { format: 'jpeg', width: 24, height: 16 });

  const webp = Buffer.alloc(30);
  webp.write('RIFF', 0, 'latin1');
  webp.writeUInt32LE(22, 4);
  webp.write('WEBP', 8, 'latin1');
  webp.write('VP8X', 12, 'latin1');
  webp.writeUInt32LE(10, 16);
  webp[24] = 1;
  webp[27] = 2;
  assert.deepEqual(probeRaster(webp), { format: 'webp', width: 2, height: 3 });

  assert.equal(probeRaster(webp.subarray(0, 20)), null);
});

// ---------------------------------------------------------------------------
// CLI.
// ---------------------------------------------------------------------------

test('CLI: JSON and human output, pass-through flags, and default version from package.json', async (t) => {
  const root = makeFixture(t, { version: '0.2.0' });
  const fake = makeFakeFetch({}, { version: '0.2.0' });
  const json = await invokeMain(['--json', '--root', root], { fetch: fake.fetch, timeoutMs: 2000 });
  assert.equal(json.exitCode, 0);
  assert.equal(json.stderr, '');
  const parsed = JSON.parse(json.stdout);
  assert.equal(parsed.state, 'listed');
  assert.equal(parsed.version, '0.2.0');
  assert.equal(parsed.ok, true);

  const human = await invokeMain(['--root', root], { fetch: fake.fetch, timeoutMs: 2000 });
  assert.equal(human.exitCode, 0);
  assert.equal(human.stderr, '');
  assert.match(human.stdout, /check-market: listed dsh-boost-teamwork@0\.2\.0/);
  assert.match(human.stdout, /readiness: ok/);

  const missingFake = makeFakeFetch({
    [`GET ${CATALOG_URL}`]: fakeResponse({
      headers: { 'content-type': 'application/json' },
      body: catalogText([]),
    }),
  });
  const missing = await invokeMain(['--root', root], { fetch: missingFake.fetch, timeoutMs: 2000 });
  assert.equal(missing.exitCode, 1);
  assert.match(missing.stdout, /check-market: missing/);
  assert.match(missing.stderr, /check-market: missing:/);

  const unknownFake = makeFakeFetch({ [`GET ${CATALOG_URL}`]: errorWithCode('ECONNREFUSED') });
  const unknown = await invokeMain(['--json', '--root', root], { fetch: unknownFake.fetch, timeoutMs: 2000 });
  assert.equal(unknown.exitCode, 3);
  assert.equal(unknown.stderr, '');
  assert.equal(JSON.parse(unknown.stdout).state, 'unknown');

  const customUrl = 'http://catalog.example.test/plugins.json';
  const overrideFake = makeFakeFetch({
    [`GET ${customUrl}`]: fakeResponse({
      headers: { 'content-type': 'application/json' },
      body: catalogText([catalogEntry({ version: '0.2.0' })]),
    }),
  }, { version: '0.2.0' });
  const override = await invokeMain(
    ['--json', '--root', root, '--version', '0.2.0', '--url', customUrl, '--timeout-ms', '1234'],
    { fetch: overrideFake.fetch },
  );
  assert.equal(override.exitCode, 0);
  assert.equal(overrideFake.calls[0].url, customUrl);
  assert.equal(overrideFake.calls[0].options.timeoutMs, 1234);
  for (const call of overrideFake.calls) assert.equal(call.options.timeoutMs, 1234);
});

test('CLI: unknown arguments and invalid values exit 2 with usage', async () => {
  const cases = [
    ['--bogus'],
    ['--version', 'not-semver'],
    ['--url', 'ftp://example.test/catalog.json'],
    ['--url', 'https://user:pass@example.test/catalog.json'],
    ['--timeout-ms', '0'],
    ['--timeout-ms', 'abc'],
    ['--json', '--json'],
    ['--version'],
  ];
  for (const argv of cases) {
    const result = await invokeMain(argv);
    assert.equal(result.exitCode, 2, argv.join(' '));
    assert.match(result.stderr, /Usage: node tools\/release\/check-market\.mjs/, argv.join(' '));
    assert.equal(result.stderr.includes('user:pass'), false, argv.join(' '));
  }
  const help = spawnSync(process.execPath, [MARKET_CLI, '--help'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: 10_000,
  });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /Usage: node tools\/release\/check-market\.mjs/);
  assert.match(help.stdout, /Exit codes/);
});

test('CLI: unreadable local manifest exits 2 and --json still emits a structured result', async (t) => {
  const empty = tempDir(t);
  const fake = makeFakeFetch();
  const result = await invokeMain(['--json', '--root', empty], { fetch: fake.fetch });
  assert.equal(result.exitCode, 2);
  assert.equal(result.stderr, '');
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.ok, false);
  assert.equal(parsed.exitCode, 2);
  assert.ok(issueCodes(parsed).includes('local.manifest-unreadable'));
  assert.equal(fake.calls.length, 0);
});
