// Tests for the acceptance real-browser driver.
//
// Real launches use the installed Chrome, Chromium, or Edge discovered on this
// machine; no browser is downloaded. Test fixtures write only inside OS temp
// directories created with mkdtempSync and clean them up afterward. The local
// HTTP fixture server binds to 127.0.0.1 on an ephemeral port.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomInt } from 'node:crypto';
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BROWSER_ENV_VAR,
  BrowserEnvironmentError,
  BrowserNavigationError,
  resolveBrowserExecutable,
  launchBrowser,
  openBrowserPage,
  waitForVisible,
  waitForVisibleText,
} from '../tools/acceptance/drivers/browser.mjs';

const FIXTURE_HTML = [
  '<!doctype html>',
  '<html lang="en">',
  '<head>',
  '<meta charset="utf-8">',
  '<title>Boost Browser Fixture</title>',
  '<style>#box { width: 120px; height: 40px; background: rgb(10, 20, 30); }</style>',
  '</head>',
  '<body>',
  '<h1 id="heading">Hello Acceptance</h1>',
  '<div id="box">box</div>',
  '<p id="status">ready</p>',
  '</body>',
  '</html>',
].join('\n');

const NO_BROWSER_SKIP = 'No installed Chrome, Chromium, or Edge browser was discovered on this machine';

const tempRoots = [];
let fixtureServer;
let fixtureOrigin;
let fixturePort;

// Port 0 can land on a Chromium-blocked port, which makes a healthy fixture
// unreachable. Keep the health check's listener in the browser-safe range.
async function listenOnSafePort(server) {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const port = 30000 + randomInt(0, 15000);
    try {
      await new Promise((resolve, reject) => {
        const onError = error => reject(error);
        server.once('error', onError);
        server.listen(port, '127.0.0.1', () => {
          server.off('error', onError);
          resolve();
        });
      });
      return;
    } catch (error) {
      if (error?.code !== 'EADDRINUSE') throw error;
    }
  }
  throw new Error('Could not bind the browser fixture to a safe loopback port.');
}

function makeTempDir(prefix = 'boost-browser-test-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

function writeFakeExecutable(dir, name, contents = 'not a real browser\n') {
  const file = join(dir, name);
  writeFileSync(file, contents);
  if (process.platform !== 'win32') chmodSync(file, 0o755);
  return file;
}

function captureError(operation) {
  try {
    operation();
  } catch (error) {
    return error;
  }
  assert.fail('Expected the operation to throw');
}

function installedBrowserAvailable() {
  try {
    resolveBrowserExecutable();
    return true;
  } catch (error) {
    if (error instanceof BrowserEnvironmentError) return false;
    throw error;
  }
}

before(async () => {
  fixtureServer = createServer((request, response) => {
    const requestUrl = new URL(request.url, 'http://127.0.0.1');
    if (requestUrl.pathname === '/missing') {
      response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      response.end('missing');
      return;
    }
    if (requestUrl.pathname === '/reset') {
      request.socket.destroy();
      return;
    }
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(FIXTURE_HTML);
  });
  await listenOnSafePort(fixtureServer);
  const address = fixtureServer.address();
  fixturePort = address.port;
  fixtureOrigin = `http://127.0.0.1:${fixturePort}`;
});

after(async () => {
  if (fixtureServer) {
    await new Promise((resolve) => {
      fixtureServer.close(() => resolve());
      fixtureServer.closeAllConnections?.();
    });
  }
  for (const dir of tempRoots) rmSync(dir, { recursive: true, force: true });
});

test('resolveBrowserExecutable accepts an explicit existing executable file', () => {
  const dir = makeTempDir();
  const name = process.platform === 'win32' ? 'fixture-chrome.exe' : 'fixture-chrome';
  const fake = writeFakeExecutable(dir, name, '#!/bin/sh\nexit 1\n');
  assert.equal(
    resolveBrowserExecutable({ executablePath: fake, env: {}, platform: process.platform }),
    fake,
  );
  assert.equal(
    resolveBrowserExecutable({ executable: fake, env: {}, platform: process.platform }),
    fake,
  );
  // executablePath wins over the executable alias.
  assert.equal(
    resolveBrowserExecutable({
      executablePath: fake,
      executable: join(dir, 'ignored-browser'),
      env: {},
      platform: process.platform,
    }),
    fake,
  );
});

test('an invalid explicit executable fails closed with environment-invalid', () => {
  const dir = makeTempDir();
  const missing = join(dir, 'missing-browser');
  const error = captureError(() => resolveBrowserExecutable({
    executablePath: missing,
    env: { PATH: dir },
    platform: 'linux',
    // Would make every discovered fallback candidate valid if fallthrough happened.
    isExecutableFile: (candidate) => candidate !== missing,
  }));
  assert.ok(error instanceof BrowserEnvironmentError);
  assert.equal(error.code, 'environment-invalid');
  assert.match(error.message, /not an existing executable file/i);
  assert.match(error.message, /BT_BROWSER/);
  assert.match(error.message, /never downloads browsers/i);

  // A directory is not an executable file, checked with the real filesystem.
  const directoryError = captureError(() => resolveBrowserExecutable({ executablePath: dir, env: {} }));
  assert.ok(directoryError instanceof BrowserEnvironmentError);
  assert.equal(directoryError.code, 'environment-invalid');

  // A whitespace-only explicit path is rejected rather than ignored.
  const emptyError = captureError(() => resolveBrowserExecutable({ executablePath: '   ' }));
  assert.ok(emptyError instanceof BrowserEnvironmentError);
  assert.equal(emptyError.code, 'environment-invalid');
});

test('a non-executable file is rejected on POSIX', (t) => {
  if (process.platform === 'win32') {
    t.skip('Windows does not use POSIX execute permission bits');
    return;
  }
  const dir = makeTempDir();
  const file = join(dir, 'fixture-chrome');
  writeFileSync(file, 'not executable\n');
  chmodSync(file, 0o644);
  const error = captureError(() => resolveBrowserExecutable({ executablePath: file, env: {} }));
  assert.ok(error instanceof BrowserEnvironmentError);
  assert.equal(error.code, 'environment-invalid');
});

test('BT_BROWSER selects the executable and invalid values fail closed', () => {
  const dir = makeTempDir();
  const name = process.platform === 'win32' ? 'env-browser.exe' : 'env-browser';
  const fake = writeFakeExecutable(dir, name);
  assert.equal(
    resolveBrowserExecutable({
      env: { [BROWSER_ENV_VAR]: ` ${fake} `, PATH: '' },
      platform: process.platform,
    }),
    fake,
  );

  const missingFromEnv = join(dir, 'missing-from-env');
  const error = captureError(() => resolveBrowserExecutable({
    env: { [BROWSER_ENV_VAR]: missingFromEnv, PATH: dir },
    platform: 'linux',
    // Would make every discovered candidate valid if env failure fell through.
    isExecutableFile: (candidate) => candidate !== missingFromEnv,
  }));
  assert.ok(error instanceof BrowserEnvironmentError);
  assert.equal(error.code, 'environment-invalid');
  assert.match(error.message, /BT_BROWSER does not exist or is not an executable file/i);
  assert.match(error.message, /never downloads browsers/i);
});

test('empty BT_BROWSER is ignored and discovery proceeds', () => {
  const resolved = resolveBrowserExecutable({
    env: { [BROWSER_ENV_VAR]: '   ', PATH: '/fixture/bin' },
    platform: 'linux',
    isExecutableFile: (candidate) => candidate === '/fixture/bin/chromium',
  });
  assert.equal(resolved, '/fixture/bin/chromium');
});

test('discovers Windows Chrome and Edge from standard locations and PATH', () => {
  const chrome = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
  const edge = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
  const baseEnv = {
    ProgramFiles: 'C:\\Program Files',
    'ProgramFiles(x86)': 'C:\\Program Files (x86)',
    LOCALAPPDATA: 'C:\\Users\\fixture\\AppData\\Local',
    PATH: 'C:\\fixture\\bin;C:\\fixture\\other',
  };
  assert.equal(
    resolveBrowserExecutable({
      platform: 'win32',
      env: baseEnv,
      isExecutableFile: (candidate) => candidate === chrome,
    }),
    chrome,
  );
  assert.equal(
    resolveBrowserExecutable({
      platform: 'win32',
      env: baseEnv,
      isExecutableFile: (candidate) => candidate === edge,
    }),
    edge,
  );
  const pathChrome = 'C:\\fixture\\bin\\chrome.exe';
  assert.equal(
    resolveBrowserExecutable({
      platform: 'win32',
      env: { PATH: 'C:\\fixture\\bin' },
      isExecutableFile: (candidate) => candidate === pathChrome,
    }),
    pathChrome,
  );
});

test('discovers Linux and macOS standard locations and PATH candidates', () => {
  const linuxPath = '/opt/fixture/bin/chromium';
  assert.equal(
    resolveBrowserExecutable({
      platform: 'linux',
      env: { PATH: '/opt/fixture/bin:/usr/local/bin' },
      isExecutableFile: (candidate) => candidate === linuxPath,
    }),
    linuxPath,
  );
  assert.equal(
    resolveBrowserExecutable({
      platform: 'linux',
      env: { PATH: '' },
      isExecutableFile: (candidate) => candidate === '/usr/bin/google-chrome',
    }),
    '/usr/bin/google-chrome',
  );
  const macChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  assert.equal(
    resolveBrowserExecutable({
      platform: 'darwin',
      env: { HOME: '/Users/fixture', PATH: '' },
      isExecutableFile: (candidate) => candidate === macChrome,
    }),
    macChrome,
  );
  const macUserEdge = '/Users/fixture/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge';
  assert.equal(
    resolveBrowserExecutable({
      platform: 'darwin',
      env: { HOME: '/Users/fixture', PATH: '' },
      isExecutableFile: (candidate) => candidate === macUserEdge,
    }),
    macUserEdge,
  );
});

test('missing browser yields a typed environment-invalid error', () => {
  const error = captureError(() => resolveBrowserExecutable({
    platform: 'linux',
    env: { PATH: '/definitely/missing/bin' },
    isExecutableFile: () => false,
  }));
  assert.ok(error instanceof BrowserEnvironmentError);
  assert.equal(error.code, 'environment-invalid');
  assert.match(error.message, /No installed Chrome, Chromium, or Edge browser was found/i);
  assert.match(error.message, /BT_BROWSER/);
  assert.match(error.message, /never downloads browsers/i);
});

test('discovers the installed browser on the current machine', (t) => {
  if (!installedBrowserAvailable()) {
    t.skip(NO_BROWSER_SKIP);
    return;
  }
  const resolved = resolveBrowserExecutable();
  assert.equal(typeof resolved, 'string');
  assert.ok(statSync(resolved).isFile());
});

test('launchBrowser opens a fresh page and closes idempotently', async (t) => {
  if (!installedBrowserAvailable()) {
    t.skip(NO_BROWSER_SKIP);
    return;
  }
  const session = await launchBrowser();
  try {
    assert.ok(session.browser.isConnected());
    assert.equal(typeof session.context.newPage, 'function');
    const page = await session.openPage();
    assert.equal(page.url(), 'about:blank');
    await page.setContent('<title>Direct Session</title><p id="direct">Direct text</p>');
    assert.equal(await page.title(), 'Direct Session');

    const byText = await waitForVisibleText(page, 'Direct text', { timeoutMs: 5000 });
    assert.equal(await byText.textContent(), 'Direct text');
    const byLocator = await waitForVisible(page, page.locator('#direct'), { timeoutMs: 5000 });
    assert.equal(await byLocator.textContent(), 'Direct text');

    // The returned Playwright Page is directly usable.
    await page.evaluate(() => {
      window.__answer = 42;
    });
    assert.equal(await page.evaluate(() => window.__answer), 42);

    // Wait helpers are bounded when the target never appears; no sleeps.
    const startedAt = Date.now();
    await assert.rejects(
      () => waitForVisibleText(page, 'Never appears in this fixture', { timeoutMs: 300 }),
      (error) => error instanceof Error && /Timeout/i.test(`${error.name} ${error.message}`),
    );
    assert.ok(Date.now() - startedAt < 5000);
    assert.throws(() => waitForVisible(page, '#direct', { timeoutMs: 0 }), TypeError);
  } finally {
    await session.close();
  }
  assert.equal(session.browser.isConnected(), false);
  await Promise.all([session.close(), session.close(), session.close()]);
  assert.equal(session.browser.isConnected(), false);
});

test('openBrowserPage renders the local fixture, takes a screenshot, and keeps diagnostics clean', async (t) => {
  if (!installedBrowserAvailable()) {
    t.skip(NO_BROWSER_SKIP);
    return;
  }
  const secretToken = 'FIXTURE_BROWSER_SECRET_TOKEN_abc123';
  const opened = await openBrowserPage({
    url: `${fixtureOrigin}/?token=${secretToken}`,
    // The full suite launches several browsers and Git worktrees in parallel.
    // Keep the fixture deterministic while allowing a loaded runner to load it.
    timeoutMs: 60_000,
  });
  try {
    assert.equal(await opened.page.title(), 'Boost Browser Fixture');
    const heading = await waitForVisibleText(opened.page, 'Hello Acceptance', { timeoutMs: 5000 });
    assert.equal(await heading.textContent(), 'Hello Acceptance');

    const box = await waitForVisible(opened.page, '#box', { timeoutMs: 5000 });
    const rect = await box.boundingBox();
    assert.ok(rect, 'expected a bounding box for the fixture element');
    assert.equal(Math.round(rect.width), 120);
    assert.equal(Math.round(rect.height), 40);

    const shotDir = makeTempDir('boost-browser-shot-');
    const shotPath = join(shotDir, 'fixture.png');
    await opened.page.screenshot({ path: shotPath });
    const png = readFileSync(shotPath);
    assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    assert.ok(png.length > 500);

    const diagnostics = opened.diagnostics();
    assert.deepEqual(diagnostics.console, { errors: 0, warnings: 0 });
    assert.equal(diagnostics.pageErrors, 0);
    assert.equal(diagnostics.failedRequests, 0);
    assert.equal(diagnostics.httpErrors.client4xx, 0);
    assert.equal(diagnostics.httpErrors.server5xx, 0);
    assert.equal(diagnostics.pages, 1);
    assert.ok(!JSON.stringify(diagnostics).includes(secretToken));
    assert.ok(!JSON.stringify(diagnostics).includes('127.0.0.1'));
  } finally {
    await opened.close();
  }
  assert.equal(opened.browser.isConnected(), false);
  await opened.close();
  assert.equal(opened.browser.isConnected(), false);
});

test('diagnostics expose only safe aggregate counts', async (t) => {
  if (!installedBrowserAvailable()) {
    t.skip(NO_BROWSER_SKIP);
    return;
  }
  const secretToken = 'DIAGNOSTIC_URL_SECRET_TOKEN_987';
  const consoleSecret = 'CONSOLE_SECRET_ALPHA';
  const warningSecret = 'WARNING_SECRET_BETA';
  const pageErrorSecret = 'PAGEERROR_SECRET_GAMMA';
  const opened = await openBrowserPage({
    url: `${fixtureOrigin}/?token=${secretToken}`,
    timeoutMs: 60_000,
  });
  try {
    const page = opened.page;

    // A 404 response counts as a client HTTP error.
    const missingResponse = page.waitForResponse((response) => new URL(response.url()).pathname === '/missing');
    await page.evaluate(() => fetch('/missing').catch(() => {}));
    await missingResponse;

    // A destroyed loopback socket counts as a failed request.
    const failedRequest = page.waitForEvent('requestfailed');
    await page.evaluate(() => fetch('/reset').catch(() => {}));
    await failedRequest;

    const before = opened.diagnostics();
    assert.ok(before.httpErrors.client4xx >= 1);
    assert.equal(before.httpErrors.server5xx, 0);
    assert.ok(before.failedRequests >= 1);
    assert.equal(before.failedRequestCategories.network, before.failedRequests);
    assert.equal(
      before.failedRequestCategories.aborted
        + before.failedRequestCategories.network
        + before.failedRequestCategories.other,
      before.failedRequests,
    );

    const consoleErrorEvent = page.waitForEvent('console', (message) => message.type() === 'error');
    await page.evaluate((text) => console.error(text), consoleSecret);
    await consoleErrorEvent;
    const consoleWarningEvent = page.waitForEvent('console', (message) => message.type() === 'warning');
    await page.evaluate((text) => console.warn(text), warningSecret);
    await consoleWarningEvent;

    const pageErrorEvent = page.waitForEvent('pageerror');
    await page.evaluate((text) => {
      setTimeout(() => {
        throw new Error(text);
      }, 0);
    }, pageErrorSecret);
    await pageErrorEvent;

    const diagnostics = opened.diagnostics();
    assert.equal(diagnostics.console.errors, before.console.errors + 1);
    assert.equal(diagnostics.console.warnings, before.console.warnings + 1);
    assert.equal(diagnostics.pageErrors, before.pageErrors + 1);
    assert.equal(diagnostics.httpErrors.client4xx, before.httpErrors.client4xx);
    assert.equal(diagnostics.failedRequests, before.failedRequests);

    const serialized = JSON.stringify(diagnostics);
    for (const secret of [
      secretToken,
      consoleSecret,
      warningSecret,
      pageErrorSecret,
      '127.0.0.1',
      '/missing',
      '/reset',
      'token=',
    ]) {
      assert.ok(!serialized.includes(secret), `diagnostics must not contain ${secret}`);
    }
    assert.deepEqual(
      Object.keys(diagnostics).sort(),
      ['console', 'failedRequestCategories', 'failedRequests', 'httpErrors', 'pageErrors', 'pages'].sort(),
    );

    // The returned object is a copy; mutating it cannot corrupt the counters.
    diagnostics.console.errors = 999;
    diagnostics.failedRequestCategories.network = 999;
    assert.equal(opened.diagnostics().console.errors, before.console.errors + 1);
    assert.equal(opened.diagnostics().failedRequestCategories.network, before.failedRequests);
  } finally {
    await opened.close();
  }
});

test('launch failures propagate as environment-invalid', async () => {
  const dir = makeTempDir();
  const fakeName = process.platform === 'win32' ? 'not-a-browser.exe' : 'not-a-browser';
  const fake = writeFakeExecutable(dir, fakeName);

  await assert.rejects(
    () => launchBrowser({ executablePath: fake, launchTimeoutMs: 5000 }),
    (error) => {
      assert.ok(
        error instanceof BrowserEnvironmentError,
        `expected BrowserEnvironmentError, got ${error?.name}: ${error?.message}`,
      );
      assert.equal(error.code, 'environment-invalid');
      assert.match(error.message, /Failed to launch the browser/i);
      assert.match(error.message, /BT_BROWSER/);
      assert.match(error.message, /never downloads browsers/i);
      return true;
    },
  );

  await assert.rejects(
    () => launchBrowser({ executablePath: join(dir, 'missing-browser') }),
    (error) => {
      assert.ok(error instanceof BrowserEnvironmentError);
      assert.equal(error.code, 'environment-invalid');
      assert.match(error.message, /not an existing executable file/i);
      return true;
    },
  );
});

test('navigation failure is a redacted diagnostic, not a leaked URL', async (t) => {
  if (!installedBrowserAvailable()) {
    t.skip(NO_BROWSER_SKIP);
    return;
  }
  // Reserve and release a loopback port so the connection is refused.
  const probe = createServer();
  await new Promise((resolve, reject) => {
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', resolve);
  });
  const unusedPort = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));

  const secret = 'NAVIGATION_SECRET_TOKEN_5f8e2c';
  const url = `http://127.0.0.1:${unusedPort}/some/path?token=${secret}#fragment-${secret}`;
  const startedAt = Date.now();
  await assert.rejects(
    () => openBrowserPage({ url, timeoutMs: 5000 }),
    (error) => {
      assert.ok(
        error instanceof BrowserNavigationError,
        `expected BrowserNavigationError, got ${error?.name}: ${error?.message}`,
      );
      assert.equal(error.code, 'navigation-failed');
      assert.match(
        error.message,
        new RegExp(`^Navigation to http://127\\.0\\.0\\.1:${unusedPort}/some/path failed:`),
      );
      assert.ok(!error.message.includes(secret), 'query/fragment secret must not appear');
      assert.ok(!error.message.includes('?'), 'query string must not appear');
      assert.ok(!error.message.includes('#'), 'fragment must not appear');
      return true;
    },
  );
  assert.ok(Date.now() - startedAt < 15000);

  // Non-HTTP schemes are redacted to their scheme as well.
  const otherSecret = 'OTHER_SCHEME_SECRET_TOKEN_a1b2c3';
  const otherUrl = `ftp://127.0.0.1:${unusedPort}/resource?token=${otherSecret}#fragment-${otherSecret}`;
  await assert.rejects(
    () => openBrowserPage({ url: otherUrl, timeoutMs: 5000 }),
    (error) => {
      assert.ok(error instanceof BrowserNavigationError);
      assert.equal(error.code, 'navigation-failed');
      assert.ok(!error.message.includes(otherSecret));
      assert.ok(!error.message.includes('?'));
      assert.ok(!error.message.includes('#'));
      return true;
    },
  );
});

test('each launch gets a fresh ephemeral context', async (t) => {
  if (!installedBrowserAvailable()) {
    t.skip(NO_BROWSER_SKIP);
    return;
  }
  const first = await openBrowserPage({ url: `${fixtureOrigin}/`, timeoutMs: 60_000 });
  try {
    await first.page.evaluate(() => localStorage.setItem('boost-browser-test-key', 'persisted'));
    assert.equal(
      await first.page.evaluate(() => localStorage.getItem('boost-browser-test-key')),
      'persisted',
    );
  } finally {
    await first.close();
  }

  const second = await openBrowserPage({ url: `${fixtureOrigin}/`, timeoutMs: 60_000 });
  try {
    assert.equal(
      await second.page.evaluate(() => localStorage.getItem('boost-browser-test-key')),
      null,
    );
  } finally {
    await second.close();
  }
});
