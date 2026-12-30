// Real-browser driver for acceptance scenarios, built on playwright-core.
//
// The driver launches an already-installed Chrome, Chromium, or Edge executable
// and never downloads browsers, never creates a persistent browser profile, and
// never logs navigation URLs, headers, cookies, request bodies, console text,
// or page HTML. Launch, navigation, waiting, and close are all bounded in time.
// Diagnostics are allow-listed counts only, so they cannot carry credentials.
// Scenarios should drive the returned Playwright Page directly for everything
// else; this module intentionally stays a thin layer rather than an action
// language.

import { accessSync, constants as fsConstants, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { posix, win32 } from 'node:path';
import process from 'node:process';
import { chromium } from 'playwright-core';
import { redactText } from '../lib/redact.mjs';

/** Environment variable naming an explicit browser executable to use. */
export const BROWSER_ENV_VAR = 'BT_BROWSER';

/** Stable error codes exposed by this driver. */
export const BROWSER_ERROR_CODES = Object.freeze({
  ENVIRONMENT_INVALID: 'environment-invalid',
  NAVIGATION_FAILED: 'navigation-failed',
});

export const DEFAULT_LAUNCH_TIMEOUT_MS = 30000;
export const DEFAULT_NAVIGATION_TIMEOUT_MS = 15000;
export const DEFAULT_WAIT_TIMEOUT_MS = 10000;
export const DEFAULT_CLOSE_TIMEOUT_MS = 5000;

// Playwright's own Chromium switches already disable background networking,
// component updates, sync, component background pages, extensions, first-run
// and default-browser checks, breakpad, and the password store/keychain.
// These extra switches only add to those defaults; they never override
// Playwright's `--disable-features` list.
export const DEFAULT_BROWSER_ARGS = Object.freeze([
  '--no-pings',
  '--disable-domain-reliability',
  '--disable-client-side-phishing-detection',
]);

/**
 * Typed environment failure (missing browser, unusable executable, failed
 * launch or context creation). `code` is always `environment-invalid`.
 */
export class BrowserEnvironmentError extends Error {
  constructor(message) {
    super(message);
    this.name = 'BrowserEnvironmentError';
    this.code = BROWSER_ERROR_CODES.ENVIRONMENT_INVALID;
  }
}

/**
 * Navigation failure. The message never contains the navigation URL's query
 * string, fragment, credentials, or opaque schemes such as `data:` payloads.
 * `code` is always `navigation-failed`.
 */
export class BrowserNavigationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'BrowserNavigationError';
    this.code = BROWSER_ERROR_CODES.NAVIGATION_FAILED;
  }
}

function getEnv(env, name) {
  if (env === null || env === undefined) return undefined;
  const direct = env[name];
  if (direct !== undefined) return direct;
  const lower = name.toLowerCase();
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === lower) return env[key];
  }
  return undefined;
}

function defaultIsExecutableFile(filePath) {
  if (typeof filePath !== 'string' || filePath.length === 0) return false;
  try {
    if (!statSync(filePath).isFile()) return false;
    // Windows has no executable permission bits; statSync above is enough.
    if (process.platform !== 'win32') accessSync(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function windowsInstallCandidates(env) {
  const roots = ['PROGRAMFILES', 'PROGRAMFILES(X86)', 'LOCALAPPDATA'];
  const products = [
    ['Google', 'Chrome', 'Application', 'chrome.exe'],
    ['Chromium', 'Application', 'chrome.exe'],
    ['Microsoft', 'Edge', 'Application', 'msedge.exe'],
  ];
  const candidates = [];
  for (const product of products) {
    for (const rootName of roots) {
      const root = getEnv(env, rootName);
      if (typeof root !== 'string' || root.trim() === '') continue;
      candidates.push(win32.join(root, ...product));
    }
  }
  return candidates;
}

function macInstallCandidates(env) {
  const home = getEnv(env, 'HOME');
  const bases = ['/Applications'];
  if (typeof home === 'string' && home.trim() !== '') {
    bases.push(posix.join(home, 'Applications'));
  }
  const apps = [
    ['Google Chrome.app', 'Google Chrome'],
    ['Chromium.app', 'Chromium'],
    ['Microsoft Edge.app', 'Microsoft Edge'],
  ];
  const candidates = [];
  for (const [app, binary] of apps) {
    for (const base of bases) {
      candidates.push(posix.join(base, app, 'Contents', 'MacOS', binary));
    }
  }
  return candidates;
}

const LINUX_INSTALL_CANDIDATES = Object.freeze([
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/microsoft-edge',
  '/usr/bin/microsoft-edge-stable',
  '/opt/google/chrome/chrome',
  '/opt/microsoft/msedge/msedge',
  '/snap/bin/chromium',
  '/usr/local/bin/google-chrome',
  '/usr/local/bin/chromium',
]);

function browserBinaryNames(platform) {
  if (platform === 'win32') return ['chrome.exe', 'chromium.exe', 'msedge.exe'];
  return [
    'google-chrome',
    'google-chrome-stable',
    'chromium',
    'chromium-browser',
    'microsoft-edge',
    'microsoft-edge-stable',
    'chrome',
    'msedge',
  ];
}

function pathCandidates(platform, env) {
  const pathModule = platform === 'win32' ? win32 : posix;
  const raw = getEnv(env, 'PATH');
  if (typeof raw !== 'string' || raw.length === 0) return [];
  const entries = raw
    .split(pathModule.delimiter)
    .map((entry) => {
      let value = entry.trim();
      if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
        value = value.slice(1, -1);
      }
      return value;
    })
    .filter((entry) => entry.length > 0);
  const names = browserBinaryNames(platform);
  const candidates = [];
  for (const entry of entries) {
    for (const name of names) {
      candidates.push(pathModule.join(entry, name));
    }
  }
  return candidates;
}

function installCandidates(platform, env) {
  if (platform === 'win32') return windowsInstallCandidates(env);
  if (platform === 'darwin') return macInstallCandidates(env);
  return [...LINUX_INSTALL_CANDIDATES];
}

function candidateExecutables(platform, env) {
  const seen = new Set();
  const candidates = [];
  const all = [...installCandidates(platform, env), ...pathCandidates(platform, env)];
  for (const candidate of all) {
    const key = platform === 'win32' ? candidate.toLowerCase() : candidate;
    if (seen.has(key)) continue;
    seen.add(key);
    candidates.push(candidate);
  }
  return candidates;
}

function explicitExecutableError(source, value) {
  return new BrowserEnvironmentError(
    `Browser ${source} is not an existing executable file: ${value}. Set executablePath or BT_BROWSER to an installed Google Chrome, Chromium, or Microsoft Edge executable, or unset it to use automatic discovery. The driver never downloads browsers.`,
  );
}

/**
 * Resolve an installed Chromium-based browser executable.
 *
 * Resolution order:
 * 1. `options.executablePath` (or its alias `options.executable`), validated;
 * 2. the `BT_BROWSER` environment variable, validated;
 * 3. standard Chrome/Chromium/Edge install locations for the platform;
 * 4. Chrome/Chromium/Edge binary names on `PATH`.
 *
 * An explicit path or `BT_BROWSER` value is never silently skipped when it is
 * invalid: that fails closed with `BrowserEnvironmentError` so a misconfigured
 * run cannot test a different browser than intended. Nothing is ever
 * downloaded. `options.env`, `options.platform`, and
 * `options.isExecutableFile` exist so tests can simulate other platforms or
 * filesystems; `options.env` is used for discovery only and is not injected
 * into the browser process.
 *
 * @param {object} [options]
 * @param {string} [options.executablePath]
 * @param {string} [options.executable]
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {NodeJS.Platform} [options.platform]
 * @param {(filePath: string) => boolean} [options.isExecutableFile]
 * @returns {string}
 */
export function resolveBrowserExecutable(options = {}) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('options must be an object');
  }
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const exists = typeof options.isExecutableFile === 'function'
    ? options.isExecutableFile
    : defaultIsExecutableFile;

  const explicit = options.executablePath ?? options.executable;
  if (explicit !== undefined && explicit !== null) {
    if (typeof explicit !== 'string' || explicit.trim() === '') {
      throw new BrowserEnvironmentError(
        `Browser executablePath must be a non-empty string. Set executablePath or ${BROWSER_ENV_VAR} to an installed Chrome, Chromium, or Edge executable. The driver never downloads browsers.`,
      );
    }
    if (!exists(explicit)) throw explicitExecutableError('executablePath', explicit);
    return explicit;
  }

  const fromEnv = getEnv(env, BROWSER_ENV_VAR);
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') {
    const envPath = fromEnv.trim();
    if (!exists(envPath)) {
      throw new BrowserEnvironmentError(
        `Browser executable from ${BROWSER_ENV_VAR} does not exist or is not an executable file: ${envPath}. Point ${BROWSER_ENV_VAR} at an installed Chrome, Chromium, or Edge executable, or unset it to use automatic discovery. The driver never downloads browsers.`,
      );
    }
    return envPath;
  }

  const candidates = candidateExecutables(platform, env);
  for (const candidate of candidates) {
    if (exists(candidate)) return candidate;
  }
  throw new BrowserEnvironmentError(
    `No installed Chrome, Chromium, or Edge browser was found for platform "${platform}" (checked ${candidates.length} standard locations and PATH entries). Install one of those browsers, or set ${BROWSER_ENV_VAR} or executablePath to the full path of an installed browser executable. The driver never downloads browsers.`,
  );
}

function normalizeTimeout(value, fallback, name) {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 1) {
    throw new TypeError(`${name} must be a positive finite number of milliseconds`);
  }
  return Math.floor(value);
}

function normalizeArgs(args) {
  if (args === undefined) return [];
  if (!Array.isArray(args)) throw new TypeError('args must be an array of strings');
  return args.map((arg) => {
    if (typeof arg !== 'string' || arg.length === 0) {
      throw new TypeError('args must contain only non-empty strings');
    }
    return arg;
  });
}

function normalizeContextOptions(options) {
  const contextOptions = {};
  const { locale, viewport } = options;
  if (locale !== undefined) {
    if (typeof locale !== 'string' || locale.trim() === '') {
      throw new TypeError('locale must be a non-empty string');
    }
    // Only set when the caller asks; never force a persistent locale.
    contextOptions.locale = locale;
  }
  if (viewport !== undefined) {
    if (viewport === null) {
      contextOptions.viewport = null;
    } else {
      if (typeof viewport !== 'object' || Array.isArray(viewport)) {
        throw new TypeError('viewport must be { width, height } or null');
      }
      const { width, height } = viewport;
      if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
        throw new TypeError('viewport width and height must be positive integers');
      }
      contextOptions.viewport = { width, height };
    }
  }
  return contextOptions;
}

function safeDecode(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function safeNavigationTarget(urlString) {
  try {
    const parsed = new URL(urlString);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      // Origin + pathname only: no credentials, query string, or fragment.
      return `${parsed.origin}${parsed.pathname}`;
    }
    return `${parsed.protocol}[redacted]`;
  } catch {
    return '[invalid-url]';
  }
}

function sanitizeUrlLike(text) {
  return text
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi, (match) => safeNavigationTarget(match))
    .replace(/\bdata:[^\s"'<>]+/gi, 'data:[redacted]');
}

function navigationSecrets(target) {
  try {
    const parsed = new URL(target);
    const values = [];
    if (parsed.username) values.push(safeDecode(parsed.username));
    if (parsed.password) values.push(safeDecode(parsed.password));
    for (const value of parsed.searchParams.values()) values.push(value);
    if (parsed.hash.length > 1) values.push(parsed.hash.slice(1));
    if (parsed.protocol === 'data:' && parsed.pathname.length > 0) values.push(parsed.pathname);
    return values.filter((value) => typeof value === 'string' && value.length >= 8);
  } catch {
    return [];
  }
}

function sanitizeErrorText(error, knownSecrets = [], limit = 300) {
  const raw = error && typeof error.message === 'string' ? error.message : String(error ?? '');
  const firstLine = raw.split(/\r?\n/, 1)[0].replace(/\s+/g, ' ').trim();
  const sanitized = redactText(sanitizeUrlLike(firstLine), { knownSecrets }).slice(0, limit);
  return sanitized || 'unknown error';
}

function normalizeNavigationUrl(url) {
  if (url instanceof URL) return url.href;
  if (typeof url !== 'string' || url.trim() === '') {
    throw new TypeError('url must be a non-empty string or URL');
  }
  return url;
}

function describeNavigationFailure(target, error) {
  const safeTarget = safeNavigationTarget(target);
  const secrets = navigationSecrets(target);
  let detail = sanitizeUrlLike(
    (error && typeof error.message === 'string' ? error.message : String(error ?? ''))
      .split(/\r?\n/, 1)[0]
      .trim(),
  );
  if (target.length >= 8) detail = detail.split(target).join(safeTarget);
  detail = redactText(detail, { knownSecrets: secrets }).replace(/\s+/g, ' ').trim().slice(0, 300);
  return `Navigation to ${safeTarget} failed: ${detail || 'unknown navigation error'}.`;
}

async function gotoPage(page, target, timeoutMs) {
  try {
    await page.goto(target, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
  } catch (error) {
    throw new BrowserNavigationError(describeNavigationFailure(target, error));
  }
}

function categorizeRequestFailure(errorText) {
  if (/ERR_ABORTED/i.test(errorText)) return 'aborted';
  if (/ERR_(?:BLOCKED|FAILED|CONNECTION|NAME|INTERNET|TIMED_OUT|EMPTY_RESPONSE|SOCKET|RESET|PROXY|CERT|TOO_MANY_REDIRECTS)/i.test(errorText)) {
    return 'network';
  }
  return 'other';
}

// Resolve after `operation` settles or after `timeoutMs`, whichever is first.
// Used only for best-effort close so a wedged browser cannot hang a run.
function settleWithin(operation, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    let timer;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    timer = setTimeout(finish, timeoutMs);
    Promise.resolve()
      .then(operation)
      .catch(() => {})
      .finally(finish);
  });
}

/**
 * Launch an installed browser with a fresh ephemeral context.
 *
 * `options.executablePath` / `options.executable` / `BT_BROWSER` select the
 * binary (see `resolveBrowserExecutable`); otherwise standard discovery is
 * used. `headless` defaults to `true`. `args` are appended to
 * `DEFAULT_BROWSER_ARGS` plus Playwright's own safe defaults. `locale` and
 * `viewport` are applied to the new context only when provided. A persistent
 * profile is never used, and Playwright is always given an explicit
 * `executablePath`, so it cannot trigger a browser download.
 *
 * The returned session exposes `browser`, `context`, `openPage`, `diagnostics`,
 * and an idempotent, time-bounded `close`.
 *
 * @param {object} [options]
 * @returns {Promise<{browser: import('playwright-core').Browser, context: import('playwright-core').BrowserContext, openPage: (options?: {url?: string | URL, timeoutMs?: number}) => Promise<import('playwright-core').Page>, diagnostics: () => object, close: () => Promise<void>}>}
 */
export async function launchBrowser(options = {}) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('options must be an object');
  }
  const headless = options.headless === undefined ? true : options.headless;
  if (typeof headless !== 'boolean') throw new TypeError('headless must be a boolean');
  const launchTimeoutMs = normalizeTimeout(options.launchTimeoutMs, DEFAULT_LAUNCH_TIMEOUT_MS, 'launchTimeoutMs');
  const closeTimeoutMs = normalizeTimeout(options.closeTimeoutMs, DEFAULT_CLOSE_TIMEOUT_MS, 'closeTimeoutMs');
  const contextOptions = normalizeContextOptions(options);
  const extraArgs = normalizeArgs(options.args);
  const executablePath = resolveBrowserExecutable(options);
  const args = [...new Set([...DEFAULT_BROWSER_ARGS, ...extraArgs])];

  let browser;
  try {
    browser = await chromium.launch({
      executablePath,
      headless,
      args,
      timeout: launchTimeoutMs,
    });
  } catch (error) {
    throw new BrowserEnvironmentError(
      `Failed to launch the browser at ${executablePath}: ${sanitizeErrorText(error)}. Verify that the executable runs and that its required system libraries are installed, or point ${BROWSER_ENV_VAR} at another installed Chrome, Chromium, or Edge binary. The driver never downloads browsers.`,
    );
  }

  let context;
  try {
    context = await browser.newContext(contextOptions);
  } catch (error) {
    await settleWithin(() => browser.close(), closeTimeoutMs);
    throw new BrowserEnvironmentError(
      `Failed to create a fresh browser context: ${sanitizeErrorText(error)}.`,
    );
  }

  // Counters are deliberately aggregate and content-free. No listener stores
  // console text, page errors, request URLs, headers, cookies, or bodies.
  const counters = {
    consoleErrors: 0,
    consoleWarnings: 0,
    pageErrors: 0,
    failedRequests: 0,
    failedRequestCategories: { aborted: 0, network: 0, other: 0 },
    httpClientErrors: 0,
    httpServerErrors: 0,
  };
  const observedPages = new WeakSet();
  const openPages = new Set();

  const observePage = (page) => {
    if (observedPages.has(page)) return;
    observedPages.add(page);
    openPages.add(page);
    page.on('close', () => {
      openPages.delete(page);
    });
    page.on('console', (message) => {
      let type;
      try {
        type = message.type();
      } catch {
        return;
      }
      if (type === 'error') counters.consoleErrors += 1;
      else if (type === 'warning') counters.consoleWarnings += 1;
    });
    page.on('pageerror', () => {
      counters.pageErrors += 1;
    });
    page.on('requestfailed', (request) => {
      counters.failedRequests += 1;
      let errorText = '';
      try {
        const failure = typeof request.failure === 'function' ? request.failure() : null;
        if (failure && typeof failure.errorText === 'string') errorText = failure.errorText;
      } catch {
        errorText = '';
      }
      const category = categorizeRequestFailure(errorText);
      counters.failedRequestCategories[category] += 1;
    });
    page.on('response', (response) => {
      let status = 0;
      try {
        status = response.status();
      } catch {
        return;
      }
      if (status >= 500) counters.httpServerErrors += 1;
      else if (status >= 400) counters.httpClientErrors += 1;
    });
  };
  context.on('page', observePage);

  const diagnostics = () => ({
    console: { errors: counters.consoleErrors, warnings: counters.consoleWarnings },
    pageErrors: counters.pageErrors,
    failedRequests: counters.failedRequests,
    failedRequestCategories: { ...counters.failedRequestCategories },
    httpErrors: { client4xx: counters.httpClientErrors, server5xx: counters.httpServerErrors },
    pages: openPages.size,
  });

  let closePromise = null;
  const close = () => {
    if (closePromise === null) {
      closePromise = settleWithin(async () => {
        const pageCloses = [...openPages].map((page) => Promise.resolve()
          .then(() => page.close({ runBeforeUnload: false }))
          .catch(() => {}));
        // Invoke all three immediately so one wedged target cannot prevent the
        // browser process from being asked to exit.
        const contextClose = Promise.resolve().then(() => context.close()).catch(() => {});
        const browserClose = Promise.resolve().then(() => browser.close()).catch(() => {});
        await Promise.allSettled([...pageCloses, contextClose, browserClose]);
      }, closeTimeoutMs);
    }
    return closePromise;
  };

  const openPage = async (pageOptions = {}) => {
    if (pageOptions === null || typeof pageOptions !== 'object' || Array.isArray(pageOptions)) {
      throw new TypeError('page options must be an object');
    }
    let target = null;
    let timeoutMs = DEFAULT_NAVIGATION_TIMEOUT_MS;
    if (pageOptions.url !== undefined) {
      target = normalizeNavigationUrl(pageOptions.url);
      timeoutMs = normalizeTimeout(pageOptions.timeoutMs, DEFAULT_NAVIGATION_TIMEOUT_MS, 'timeoutMs');
    }
    const page = await context.newPage();
    observePage(page);
    if (target === null) return page;
    try {
      await gotoPage(page, target, timeoutMs);
    } catch (error) {
      await Promise.resolve()
        .then(() => page.close({ runBeforeUnload: false }))
        .catch(() => {});
      throw error;
    }
    return page;
  };

  return { browser, context, openPage, diagnostics, close };
}

/**
 * Launch, open a page, and navigate to `url` with `waitUntil: 'domcontentloaded'`.
 *
 * The caller may pass a tokenized DSH URL in memory. The URL is never logged
 * or persisted by this driver; diagnostics contain counts only. If launch or
 * page creation fails, `BrowserEnvironmentError` is thrown. If navigation
 * fails, the owned browser is closed before a `BrowserNavigationError` is
 * rethrown with a message that omits the URL query string and fragment.
 *
 * Any remaining options are forwarded to `launchBrowser` (for example
 * `executablePath`, `headless`, `locale`, `viewport`, `args`, `closeTimeoutMs`).
 *
 * @param {object} options
 * @param {string | URL} options.url
 * @param {number} [options.timeoutMs] Navigation timeout in milliseconds.
 * @returns {Promise<{page: import('playwright-core').Page, browser: import('playwright-core').Browser, context: import('playwright-core').BrowserContext, diagnostics: () => object, openPage: Function, close: () => Promise<void>}>}
 */
export async function openBrowserPage(options = {}) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('options must be an object');
  }
  if (options.url === undefined) throw new TypeError('openBrowserPage requires a url');
  const target = normalizeNavigationUrl(options.url);
  const timeoutMs = normalizeTimeout(options.timeoutMs, DEFAULT_NAVIGATION_TIMEOUT_MS, 'timeoutMs');
  const launchOptions = { ...options };
  delete launchOptions.url;
  delete launchOptions.timeoutMs;

  const session = await launchBrowser(launchOptions);
  let page;
  try {
    page = await session.openPage({ url: target, timeoutMs });
  } catch (error) {
    await session.close();
    if (error instanceof BrowserNavigationError) throw error;
    throw new BrowserEnvironmentError(
      `Failed to open a browser page: ${sanitizeErrorText(error)}.`,
    );
  }
  return {
    page,
    browser: session.browser,
    context: session.context,
    diagnostics: session.diagnostics,
    openPage: session.openPage,
    close: session.close,
  };
}

/**
 * Wait for a locator (or CSS selector) to be visible, bounded by `timeoutMs`.
 * No sleeps and no product-specific selectors. Returns the locator that was
 * waited on.
 *
 * @param {import('playwright-core').Page} page
 * @param {string | import('playwright-core').Locator} target
 * @param {{timeoutMs?: number}} [options]
 * @returns {Promise<import('playwright-core').Locator>}
 */
export function waitForVisible(page, target, options = {}) {
  if (options === null || typeof options !== 'object') {
    throw new TypeError('options must be an object');
  }
  const timeoutMs = normalizeTimeout(options.timeoutMs, DEFAULT_WAIT_TIMEOUT_MS, 'timeoutMs');
  let locator;
  if (typeof target === 'string') {
    if (target.trim() === '') throw new TypeError('target selector must be a non-empty string');
    locator = page.locator(target).first();
  } else if (target && typeof target.waitFor === 'function') {
    locator = typeof target.first === 'function' ? target.first() : target;
  } else {
    throw new TypeError('target must be a CSS selector string or a Playwright Locator');
  }
  return locator.waitFor({ state: 'visible', timeout: timeoutMs }).then(() => locator);
}

/**
 * Wait for visible text (or a visible element whose text matches a RegExp),
 * bounded by `timeoutMs`. No sleeps and no product-specific selectors.
 * Returns the locator that matched.
 *
 * @param {import('playwright-core').Page} page
 * @param {string | RegExp} text
 * @param {{timeoutMs?: number, exact?: boolean}} [options]
 * @returns {Promise<import('playwright-core').Locator>}
 */
export function waitForVisibleText(page, text, options = {}) {
  if (options === null || typeof options !== 'object') {
    throw new TypeError('options must be an object');
  }
  const timeoutMs = normalizeTimeout(options.timeoutMs, DEFAULT_WAIT_TIMEOUT_MS, 'timeoutMs');
  if (text instanceof RegExp) {
    // RegExp matching is supported by getByText without `exact`.
  } else if (typeof text !== 'string') {
    throw new TypeError('text must be a string or RegExp');
  } else if (text.length === 0) {
    throw new TypeError('text must not be empty');
  }
  const exact = options.exact === undefined ? false : options.exact;
  if (typeof exact !== 'boolean') throw new TypeError('exact must be a boolean');
  const locator = typeof text === 'string'
    ? page.getByText(text, { exact }).first()
    : page.getByText(text).first();
  return locator.waitFor({ state: 'visible', timeout: timeoutMs }).then(() => locator);
}
