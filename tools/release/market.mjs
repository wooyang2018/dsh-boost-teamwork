// Read-only dsh-market (awesome-dsh-plugin) listing and readiness checks.
//
// The checker never writes external state. It reads the public catalog with
// bounded HTTP, validates the local market assets, and (only when the catalog
// lists the repository) checks the advertised icon, release tarball, and npm
// latest mapping. Network/auth/timeout/malformed failures are always unknown;
// they never prove the entry is absent.
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { repoRoot } from '../lib/paths.mjs';
import { redactSecrets, truncateText } from './diagnostics.mjs';
import { isValidVersion, tagForVersion } from './semver.mjs';

export const DEFAULT_CATALOG_URL = 'https://awesome-dsh-plugin.com/plugins.json';
export const DEFAULT_TIMEOUT_MS = 30_000;
export const DEFAULT_MAX_CATALOG_BYTES = 64 * 1024 * 1024;
export const DEFAULT_MAX_ASSET_BYTES = 4 * 1024 * 1024;
export const DEFAULT_MAX_TARBALL_BYTES = 16 * 1024 * 1024;
export const DEFAULT_MAX_NPM_BYTES = 2 * 1024 * 1024;
export const DEFAULT_MAX_REDIRECTS = 5;
const MAX_LOCAL_ASSET_BYTES = 8 * 1024 * 1024;

export const EXPECTED_REPO = Object.freeze({
  owner: 'wooyang2018',
  repo: 'dsh-boost-teamwork',
  fullName: 'wooyang2018/dsh-boost-teamwork',
  url: 'https://github.com/wooyang2018/dsh-boost-teamwork',
  catalogName: 'dsh-boost-teamwork',
  packageName: 'dsh-boost-teamwork',
  category: 'workflow',
  icon: 'https://raw.githubusercontent.com/wooyang2018/dsh-boost-teamwork/main/icon-180.png',
  tarball: 'https://github.com/wooyang2018/dsh-boost-teamwork/releases/latest/download/dsh-boost-teamwork.tgz',
});

export const MARKET_EXIT_CODES = Object.freeze({
  listed: 0,
  violation: 1,
  invocation: 2,
  unknown: 3,
});

export class BoundedFetchError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'BoundedFetchError';
    this.code = code;
  }
}

function fetchError(code, message) {
  return new BoundedFetchError(code, redactSecrets(message));
}

function safeErrorCode(error) {
  const code = error?.code;
  return typeof code === 'string' && /^[A-Za-z0-9_-]+$/.test(code) ? code : 'network-error';
}

/**
 * Fetch one URL with an elapsed-time bound, a response-byte bound, a redirect
 * limit, and no caller-supplied credentials. Resolves
 * { status, headers, body, bytes, finalUrl } for every HTTP status. Rejects
 * with BoundedFetchError whose message never includes the URL or headers.
 */
export function boundedFetch(urlString, options = {}) {
  const method = String(options.method ?? 'GET').toUpperCase();
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_ASSET_BYTES;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const accept = typeof options.accept === 'string' && options.accept !== '' ? options.accept : '*/*';

  if (method !== 'GET' && method !== 'HEAD') {
    return Promise.reject(fetchError('invalid-method', 'fetch method must be GET or HEAD'));
  }
  if (!Number.isInteger(maxBytes) || maxBytes <= 0) {
    return Promise.reject(fetchError('invalid-options', 'maxBytes must be a positive integer'));
  }
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return Promise.reject(fetchError('invalid-options', 'timeoutMs must be a positive number'));
  }
  if (!Number.isInteger(maxRedirects) || maxRedirects < 0) {
    return Promise.reject(fetchError('invalid-options', 'maxRedirects must be a non-negative integer'));
  }

  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false;
    let currentRequest = null;
    let timer = null;

    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (error) rejectPromise(error);
      else resolvePromise(value);
    };

    const fail = (code, message) => {
      if (settled) return;
      const error = fetchError(code, message);
      if (currentRequest !== null) {
        const request = currentRequest;
        currentRequest = null;
        request.destroy();
      }
      finish(error);
    };

    const start = (target, redirectsLeft) => {
      if (settled) return;
      let parsed;
      try {
        parsed = new URL(target);
      } catch {
        fail('invalid-url', 'fetch target is not a valid URL');
        return;
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        fail('invalid-url', 'fetch target must use http or https');
        return;
      }
      const requestFn = parsed.protocol === 'https:' ? httpsRequest : httpRequest;
      // No credentials are attached. Only a fixed user-agent and accept header
      // are sent, and error messages never echo either header.
      const request = requestFn(parsed, {
        method,
        headers: {
          accept,
          'user-agent': 'boost-teamwork-market-check',
        },
      }, (response) => {
        const status = response.statusCode ?? 0;
        if (status >= 300 && status < 400 && typeof response.headers.location === 'string') {
          response.resume();
          if (redirectsLeft <= 0) {
            fail('too-many-redirects', 'fetch exceeded the redirect limit');
            return;
          }
          let next;
          try {
            next = new URL(response.headers.location, parsed).href;
          } catch {
            fail('invalid-redirect', 'fetch redirect location is invalid');
            return;
          }
          currentRequest = null;
          start(next, redirectsLeft - 1);
          return;
        }
        const headers = {};
        for (const [key, value] of Object.entries(response.headers)) {
          if (typeof value === 'string') headers[key.toLowerCase()] = value;
          else if (Array.isArray(value)) headers[key.toLowerCase()] = value.join(', ');
        }
        if (method === 'HEAD') {
          response.resume();
          currentRequest = null;
          finish(null, { status, headers, body: Buffer.alloc(0), bytes: 0, finalUrl: parsed.href });
          return;
        }
        const declaredLength = Number(response.headers['content-length']);
        if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
          response.resume();
          fail('too-large', `fetch response exceeds the ${maxBytes}-byte limit`);
          return;
        }
        const chunks = [];
        let total = 0;
        let tooLarge = false;
        response.on('data', (chunk) => {
          if (settled || tooLarge) return;
          total += chunk.length;
          if (total > maxBytes) {
            tooLarge = true;
            fail('too-large', `fetch response exceeds the ${maxBytes}-byte limit`);
            response.destroy();
            return;
          }
          chunks.push(chunk);
        });
        response.on('end', () => {
          if (settled) return;
          currentRequest = null;
          finish(null, {
            status,
            headers,
            body: Buffer.concat(chunks),
            bytes: total,
            finalUrl: parsed.href,
          });
        });
        response.on('error', (error) => {
          if (settled) return;
          fail('network-error', `fetch response failed (${safeErrorCode(error)})`);
        });
        response.on('aborted', () => {
          if (settled) return;
          fail('network-error', 'fetch response was aborted');
        });
      });
      currentRequest = request;
      request.on('error', (error) => {
        if (settled) return;
        const code = safeErrorCode(error);
        fail(code === 'ENOTFOUND' ? 'dns-error' : 'network-error', `fetch request failed (${code})`);
      });
      request.end();
    };

    timer = setTimeout(() => {
      fail('timeout', `fetch exceeded the ${timeoutMs} ms timeout`);
    }, timeoutMs);
    start(urlString, maxRedirects);
  });
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function safeToken(value, max = 80) {
  return truncateText(redactSecrets(String(value)).replace(/\s+/g, ' ').trim(), max);
}

function headerValue(headers, name) {
  if (headers === null || typeof headers !== 'object') return null;
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== wanted) continue;
    if (Array.isArray(value)) return value.length === 0 ? null : String(value[0]);
    if (value === undefined || value === null) return null;
    return String(value);
  }
  return null;
}

function normalizeFetchResponse(response) {
  if (response === null || typeof response !== 'object') {
    return { ok: false, code: 'invalid-response', message: 'fetch returned no response object' };
  }
  const { status } = response;
  if (!Number.isInteger(status)) {
    return { ok: false, code: 'invalid-response', message: 'fetch response has no integer status' };
  }
  let body;
  if (Buffer.isBuffer(response.body)) body = response.body;
  else if (typeof response.body === 'string') body = Buffer.from(response.body, 'utf8');
  else if (response.body instanceof Uint8Array) body = Buffer.from(response.body);
  else if (response.body === undefined || response.body === null) body = Buffer.alloc(0);
  else return { ok: false, code: 'invalid-response', message: 'fetch response body is not bytes or text' };
  return {
    ok: true,
    status,
    headers: response.headers !== null && typeof response.headers === 'object' ? response.headers : {},
    body,
    finalUrl: typeof response.finalUrl === 'string' ? response.finalUrl : null,
  };
}

function fetchFailureCode(error) {
  return typeof error?.code === 'string' && /^[a-z0-9-]+$/i.test(error.code) ? error.code : 'network-error';
}

function isDefinitiveHttpFailure(status) {
  if (status === 400 || status === 404 || status === 410 || status === 451) return true;
  return status >= 400 && status < 500 && status !== 401 && status !== 403 && status !== 408 && status !== 429;
}

/** Parse a catalog body (array of entries or { plugins: [...] }). */
export function parseCatalog(input) {
  let text;
  if (Buffer.isBuffer(input)) text = input.toString('utf8');
  else if (typeof input === 'string') text = input;
  else return { ok: false, code: 'catalog.malformed', message: 'catalog body is not text' };
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, code: 'catalog.malformed-json', message: 'catalog response is not valid JSON' };
  }
  let entries;
  if (Array.isArray(parsed)) entries = parsed;
  else if (isPlainObject(parsed) && Array.isArray(parsed.plugins)) entries = parsed.plugins;
  else {
    return {
      ok: false,
      code: 'catalog.malformed',
      message: 'catalog must be an array of entries or an object with a "plugins" array',
    };
  }
  return { ok: true, entries };
}

/** Canonical GitHub repository slug for a plain repository URL. */
export function canonicalGithubRepo(value) {
  if (typeof value !== 'string' || value.trim() === '') return null;
  let parsed;
  try {
    parsed = new URL(value.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  if (parsed.username !== '' || parsed.password !== '') return null;
  const host = parsed.hostname.toLowerCase();
  if (host !== 'github.com' && host !== 'www.github.com') return null;
  const parts = parsed.pathname.split('/').filter((part) => part !== '');
  if (parts.length !== 2) return null;
  let owner;
  let repo;
  try {
    owner = decodeURIComponent(parts[0]).toLowerCase();
    repo = decodeURIComponent(parts[1]).toLowerCase().replace(/\.git$/, '');
  } catch {
    return null;
  }
  if (owner === '' || repo === '') return null;
  return {
    owner,
    repo,
    slug: `${owner}/${repo}`,
    url: `https://github.com/${owner}/${repo}`,
  };
}

/** Normalize package.json repository (string or { url }) to a GitHub slug. */
export function normalizeRepositorySlug(repository) {
  let raw = null;
  if (typeof repository === 'string') raw = repository;
  else if (isPlainObject(repository) && typeof repository.url === 'string') raw = repository.url;
  if (raw === null) return null;
  let value = raw.trim();
  if (value === '') return null;
  if (/^github:/i.test(value)) {
    const tail = value.slice('github:'.length).replace(/^\/+/, '').replace(/\.git$/i, '');
    const parts = tail.split('/').filter((part) => part !== '');
    if (parts.length !== 2) return null;
    return `${parts[0].toLowerCase()}/${parts[1].toLowerCase()}`;
  }
  if (/^git@github\.com:/i.test(value)) {
    const tail = value.replace(/^git@github\.com:/i, '').replace(/\.git$/i, '').replace(/\/+$/, '');
    const parts = tail.split('/').filter((part) => part !== '');
    if (parts.length !== 2) return null;
    return `${parts[0].toLowerCase()}/${parts[1].toLowerCase()}`;
  }
  if (value.startsWith('git+')) value = value.slice(4);
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:' && parsed.protocol !== 'ssh:' && parsed.protocol !== 'git:') {
      return null;
    }
    if (parsed.hostname.toLowerCase() !== 'github.com') return null;
    const parts = parsed.pathname.split('/').filter((part) => part !== '');
    if (parts.length !== 2) return null;
    const repo = parts[1].toLowerCase().replace(/\.git$/, '');
    if (parts[0] === '' || repo === '') return null;
    return `${parts[0].toLowerCase()}/${repo}`;
  } catch {
    return null;
  }
}

function hasNonEmptyDescription(description) {
  if (typeof description === 'string') return description.trim() !== '';
  if (isPlainObject(description)) {
    return Object.values(description).some((value) => typeof value === 'string' && value.trim() !== '');
  }
  return false;
}

function isExpectedIconUrl(value) {
  if (typeof value !== 'string') return false;
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;
  if (parsed.username !== '' || parsed.password !== '') return false;
  if (parsed.hostname.toLowerCase() !== 'raw.githubusercontent.com') return false;
  const expectedPath = `/${EXPECTED_REPO.fullName}/main/icon-180.png`;
  return parsed.pathname.toLowerCase() === expectedPath.toLowerCase();
}

/**
 * Classify an advertised release tarball URL against the stable alias and the
 * versioned asset form for the requested version. Returns
 * { form: 'stable'|'versioned', tag } or null.
 */
export function classifyTarballUrl(value, version) {
  if (typeof value !== 'string') return null;
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:') return null;
  if (parsed.username !== '' || parsed.password !== '') return null;
  const host = parsed.hostname.toLowerCase();
  if (host !== 'github.com' && host !== 'www.github.com') return null;
  const stablePath = `/${EXPECTED_REPO.fullName}/releases/latest/download/${EXPECTED_REPO.packageName}.tgz`;
  if (parsed.pathname.toLowerCase() === stablePath.toLowerCase()) {
    return { form: 'stable', tag: null };
  }
  const prefix = `/${EXPECTED_REPO.fullName}/releases/download/`;
  const path = parsed.pathname;
  if (path.toLowerCase().startsWith(prefix.toLowerCase())) {
    const tail = path.slice(prefix.length);
    if (tail.toLowerCase().endsWith(`/${EXPECTED_REPO.packageName}.tgz`)) {
      const tag = tail.slice(0, tail.length - `/${EXPECTED_REPO.packageName}.tgz`.length);
      if (tag === tagForVersion(version) || tag === version) return { form: 'versioned', tag };
    }
  }
  return null;
}

function parseGithubReleaseAssetUrl(value) {
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  const host = parsed.hostname.toLowerCase();
  if (host !== 'github.com' && host !== 'www.github.com') return null;
  const parts = parsed.pathname.split('/').filter((part) => part !== '');
  if (parts.length !== 6) return null;
  if (parts[0].toLowerCase() !== EXPECTED_REPO.owner || parts[1].toLowerCase() !== EXPECTED_REPO.repo) return null;
  if (parts[2] !== 'releases' || parts[3] !== 'download') return null;
  if (parts[5].toLowerCase() !== `${EXPECTED_REPO.packageName}.tgz`) return null;
  let tag;
  try {
    tag = decodeURIComponent(parts[4]);
  } catch {
    return null;
  }
  if (tag === '' || tag.length > 200) return null;
  return { tag };
}

// ---------------------------------------------------------------------------
// Local raster probing (header-level validation, no image dependency).
// ---------------------------------------------------------------------------

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function probePng(buffer) {
  if (buffer.length < 33) return null;
  if (!buffer.subarray(0, 8).equals(PNG_SIGNATURE)) return null;
  if (buffer.readUInt32BE(8) !== 13) return null;
  if (buffer.toString('latin1', 12, 16) !== 'IHDR') return null;
  const width = buffer.readUInt32BE(16);
  const height = buffer.readUInt32BE(20);
  if (width <= 0 || height <= 0) return null;
  if (![1, 2, 4, 8, 16].includes(buffer[24])) return null;
  if (![0, 2, 3, 4, 6].includes(buffer[25])) return null;
  if (buffer[26] !== 0 || buffer[27] !== 0) return null;
  if (buffer[28] !== 0 && buffer[28] !== 1) return null;
  if (buffer.readUInt32BE(buffer.length - 12) !== 0) return null;
  if (buffer.toString('latin1', buffer.length - 8, buffer.length - 4) !== 'IEND') return null;
  return { format: 'png', width, height };
}

function probeJpeg(buffer) {
  if (buffer.length < 6 || buffer[0] !== 0xff || buffer[1] !== 0xd8) return null;
  if (buffer[buffer.length - 2] !== 0xff || buffer[buffer.length - 1] !== 0xd9) return null;
  let offset = 2;
  while (offset + 3 < buffer.length) {
    if (buffer[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    let marker = buffer[offset + 1];
    while (marker === 0xff && offset + 2 < buffer.length) {
      offset += 1;
      marker = buffer[offset + 1];
    }
    offset += 2;
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (marker === 0xd9 || marker === 0xda) break;
    if (offset + 2 > buffer.length) break;
    const length = buffer.readUInt16BE(offset);
    if (length < 2 || offset + length > buffer.length) return null;
    const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isSof) {
      if (length < 7) return null;
      const height = buffer.readUInt16BE(offset + 3);
      const width = buffer.readUInt16BE(offset + 5);
      if (width <= 0 || height <= 0) return null;
      return { format: 'jpeg', width, height };
    }
    offset += length;
  }
  return null;
}

function probeGif(buffer) {
  if (buffer.length < 10) return null;
  const header = buffer.toString('latin1', 0, 6);
  if (header !== 'GIF87a' && header !== 'GIF89a') return null;
  if (buffer[buffer.length - 1] !== 0x3b) return null;
  const width = buffer.readUInt16LE(6);
  const height = buffer.readUInt16LE(8);
  if (width <= 0 || height <= 0) return null;
  return { format: 'gif', width, height };
}

function probeWebp(buffer) {
  if (buffer.length < 16) return null;
  if (buffer.toString('latin1', 0, 4) !== 'RIFF') return null;
  if (buffer.readUInt32LE(4) + 8 > buffer.length) return null;
  if (buffer.toString('latin1', 8, 12) !== 'WEBP') return null;
  const chunk = buffer.toString('latin1', 12, 16);
  if (chunk === 'VP8X') {
    if (buffer.length < 30 || buffer.readUInt32LE(16) < 10) return null;
    const width = 1 + (buffer[24] | (buffer[25] << 8) | (buffer[26] << 16));
    const height = 1 + (buffer[27] | (buffer[28] << 8) | (buffer[29] << 16));
    if (width <= 0 || height <= 0) return null;
    return { format: 'webp', width, height };
  }
  if (chunk === 'VP8 ') {
    if (buffer.length < 30) return null;
    if (buffer[23] !== 0x9d || buffer[24] !== 0x01 || buffer[25] !== 0x2a) return null;
    const width = buffer.readUInt16LE(26) & 0x3fff;
    const height = buffer.readUInt16LE(28) & 0x3fff;
    if (width <= 0 || height <= 0) return null;
    return { format: 'webp', width, height };
  }
  if (chunk === 'VP8L') {
    if (buffer.length < 25 || buffer[20] !== 0x2f) return null;
    const bits = buffer.readUInt32LE(21);
    const width = (bits & 0x3fff) + 1;
    const height = ((bits >> 14) & 0x3fff) + 1;
    if (width <= 0 || height <= 0) return null;
    return { format: 'webp', width, height };
  }
  return null;
}

/** Return { format, width, height } for a supported raster header, or null. */
export function probeRaster(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) return null;
  return probePng(buffer) ?? probeJpeg(buffer) ?? probeGif(buffer) ?? probeWebp(buffer);
}

// ---------------------------------------------------------------------------
// Local package root validation.
// ---------------------------------------------------------------------------

function readManifest(root) {
  let text;
  try {
    text = readFileSync(join(root, 'package.json'), 'utf8');
  } catch (error) {
    const code = typeof error?.code === 'string' ? error.code : 'read-failed';
    return { ok: false, code: 'local.manifest-unreadable', message: `unable to read package.json (${code})` };
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, code: 'local.manifest-invalid', message: 'package.json is not valid JSON' };
  }
  if (!isPlainObject(parsed)) {
    return { ok: false, code: 'local.manifest-invalid', message: 'package.json must contain a JSON object' };
  }
  return { ok: true, manifest: parsed };
}

function isInsideRoot(root, target) {
  const rel = relative(root, target);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function resolveContainedFile(root, rootReal, relativePath) {
  if (typeof relativePath !== 'string' || relativePath.trim() === '' || isAbsolute(relativePath)) {
    return { ok: false, code: 'escape' };
  }
  const candidate = resolve(root, relativePath);
  if (!isInsideRoot(root, candidate)) return { ok: false, code: 'escape' };
  let real;
  try {
    real = realpathSync(candidate);
  } catch (error) {
    return { ok: false, code: error?.code === 'ENOENT' ? 'missing' : 'unreadable' };
  }
  if (!isInsideRoot(rootReal, real)) return { ok: false, code: 'escape' };
  let stat;
  try {
    stat = statSync(real);
  } catch {
    return { ok: false, code: 'unreadable' };
  }
  if (!stat.isFile()) return { ok: false, code: 'not-file' };
  return { ok: true, path: real, size: stat.size };
}

function readLocalAsset(path, size) {
  if (size > MAX_LOCAL_ASSET_BYTES) return { ok: false, code: 'too-large' };
  try {
    return { ok: true, buffer: readFileSync(path) };
  } catch {
    return { ok: false, code: 'unreadable' };
  }
}

function runLocalChecks(root, manifest, issues) {
  const checks = [];
  const rootReal = realpathSync(root);
  const record = (id, ok, code, message) => {
    checks.push({ id, ok });
    if (!ok) issues.push(issue(code, message, { kind: 'readiness', check: id }));
  };

  record(
    'local.name',
    manifest.name === EXPECTED_REPO.packageName,
    'local.name-mismatch',
    `package.json name must be "${EXPECTED_REPO.packageName}"`,
  );
  record(
    'local.version',
    isValidVersion(manifest.version),
    'local.version-invalid',
    'package.json version must be a valid SemVer version',
  );
  record(
    'local.repository',
    normalizeRepositorySlug(manifest.repository) === EXPECTED_REPO.fullName.toLowerCase(),
    'local.repository-mismatch',
    `package.json repository.url must map to GitHub repository ${EXPECTED_REPO.fullName}`,
  );

  const patchValue = manifest?.dsh?.bundle?.patch;
  let patchEntries = [];
  if (typeof patchValue === 'string' && patchValue.trim() !== '') patchEntries = [patchValue];
  else if (Array.isArray(patchValue) && patchValue.length > 0) patchEntries = patchValue;
  let bundleOk = patchEntries.length > 0
    && patchEntries.every((entry) => typeof entry === 'string' && entry.trim() !== '');
  if (bundleOk) {
    for (const entry of patchEntries) {
      if (!resolveContainedFile(root, rootReal, entry).ok) {
        bundleOk = false;
        break;
      }
    }
  }
  record(
    'local.bundle-patch',
    bundleOk,
    'local.bundle-patch-missing',
    'package.json must declare dsh.bundle.patch referencing existing file(s) inside the package root',
  );

  const icon = resolveContainedFile(root, rootReal, 'icon-180.png');
  if (!icon.ok) {
    record('local.icon', false, 'local.icon-missing', 'icon-180.png must exist as a file inside the package root');
  } else {
    const read = readLocalAsset(icon.path, icon.size);
    record(
      'local.icon',
      read.ok && probeRaster(read.buffer) !== null,
      'local.icon-invalid',
      'icon-180.png must be a decodable PNG, JPEG, GIF, or WebP raster image',
    );
  }

  let screenshotsOk = true;
  const screenshotIssue = (code, message) => {
    screenshotsOk = false;
    issues.push(issue(code, message, { kind: 'readiness', check: 'local.screenshots' }));
  };
  let screenshotsText;
  try {
    screenshotsText = readFileSync(join(root, 'screenshots.json'), 'utf8');
  } catch (error) {
    const code = typeof error?.code === 'string' ? error.code : 'read-failed';
    screenshotIssue('local.screenshots-missing', `screenshots.json must exist and be readable (${code})`);
    screenshotsText = null;
  }
  if (screenshotsText !== null) {
    let list;
    try {
      list = JSON.parse(screenshotsText);
    } catch {
      list = null;
    }
    if (!Array.isArray(list)) {
      screenshotIssue('local.screenshots-invalid', 'screenshots.json must contain a JSON array of relative image paths');
    } else {
      if (list.length < 1 || list.length > 8) {
        screenshotIssue('local.screenshots-count', 'screenshots.json must list between 1 and 8 screenshot images');
      }
      for (let index = 0; index < list.length; index += 1) {
        const label = `screenshots.json entry ${index + 1}`;
        const relativePath = list[index];
        if (typeof relativePath !== 'string' || relativePath.trim() === '') {
          screenshotIssue('local.screenshots-invalid', `${label} must be a non-empty relative path string`);
          continue;
        }
        const contained = resolveContainedFile(root, rootReal, relativePath);
        if (!contained.ok) {
          if (contained.code === 'escape') {
            screenshotIssue('local.screenshots-escape', `${label} must stay inside the package root`);
          } else if (contained.code === 'missing') {
            screenshotIssue('local.screenshot-missing', `${label} does not exist`);
          } else {
            screenshotIssue('local.screenshot-invalid', `${label} is not a readable regular file`);
          }
          continue;
        }
        const read = readLocalAsset(contained.path, contained.size);
        if (!read.ok) {
          screenshotIssue('local.screenshot-invalid', `${label} could not be read as a bounded local asset`);
          continue;
        }
        if (probeRaster(read.buffer) === null) {
          screenshotIssue('local.screenshot-invalid', `${label} is not a decodable PNG, JPEG, GIF, or WebP raster image`);
        }
      }
    }
  }
  checks.push({ id: 'local.screenshots', ok: screenshotsOk });
  return { ok: checks.every((check) => check.ok), checks };
}

// ---------------------------------------------------------------------------
// Catalog entry and remote verification.
// ---------------------------------------------------------------------------

function issue(code, message, { kind = 'readiness', check = 'catalog' } = {}) {
  return {
    code,
    kind,
    check,
    message: truncateText(redactSecrets(String(message)), 500),
  };
}

function validateEntry(entry, version, issues, warnings) {
  const fields = {};
  const fail = (name, code, message, kind = 'readiness') => {
    fields[name] = 'mismatch';
    issues.push(issue(code, message, { kind, check: `catalog.${name}` }));
  };
  const pass = (name) => {
    fields[name] = 'ok';
  };

  pass('url');

  const name = typeof entry.name === 'string' ? entry.name.trim().toLowerCase() : '';
  if (name === EXPECTED_REPO.fullName || name === EXPECTED_REPO.catalogName) pass('name');
  else {
    fail(
      'name',
      'catalog.name-mismatch',
      `catalog entry name must be "${EXPECTED_REPO.fullName}" or its catalog form "${EXPECTED_REPO.catalogName}"`,
    );
  }

  if (entry.owner === undefined || entry.owner === null) {
    fields.owner = 'not-present';
  } else if (typeof entry.owner === 'string' && entry.owner.toLowerCase() === EXPECTED_REPO.owner) {
    pass('owner');
  } else {
    fail('owner', 'catalog.owner-mismatch', `catalog entry owner must be "${EXPECTED_REPO.owner}"`);
  }

  if (entry.category === EXPECTED_REPO.category) pass('category');
  else {
    fail('category', 'catalog.category-mismatch', `catalog entry category must be "${EXPECTED_REPO.category}"`);
  }

  if (hasNonEmptyDescription(entry.description)) pass('description');
  else {
    fail('description', 'catalog.description-missing', 'catalog entry description must be non-empty');
  }

  if (isExpectedIconUrl(entry.icon)) pass('icon');
  else {
    fail(
      'icon',
      'catalog.icon-mismatch',
      `catalog entry icon must be raw.githubusercontent.com/${EXPECTED_REPO.fullName}/main/icon-180.png`,
    );
  }

  const tarball = classifyTarballUrl(entry.tarball, version);
  if (tarball === null) {
    fail(
      'tarball',
      'catalog.tarball-mismatch',
      `catalog entry tarball must be the stable release asset URL or its versioned form for ${version}`,
    );
  } else {
    pass('tarball');
    if (tarball.form === 'versioned') {
      warnings.push({
        code: 'catalog.tarball-canonicalized',
        message: `catalog uses the versioned release asset URL for ${EXPECTED_REPO.packageName}.tgz instead of the stable alias`,
      });
    }
  }

  if (entry.npm === EXPECTED_REPO.packageName) pass('npm');
  else {
    fail('npm', 'catalog.npm-mismatch', `catalog entry npm must be "${EXPECTED_REPO.packageName}"`);
  }

  if (typeof entry.version !== 'string' || entry.version.trim() === '') {
    fail('version', 'catalog.version-missing', 'catalog entry version must be present', 'sync');
  } else if (entry.version !== version) {
    fields.version = 'sync-issue';
    issues.push(issue(
      'catalog.version-sync',
      `catalog entry version ${safeToken(entry.version)} differs from requested version ${version}`,
      { kind: 'sync', check: 'catalog.version' },
    ));
  } else {
    pass('version');
  }

  return { fields, tarball };
}

async function checkIconAsset({ fetchImpl, timeoutMs, maxBytes, issues }) {
  const unknown = (code, message) => {
    issues.push(issue('asset.icon-unknown', message, { kind: 'unknown', check: 'asset.icon' }));
    return { state: 'unknown', code };
  };
  let response;
  try {
    response = await fetchImpl(EXPECTED_REPO.icon, {
      method: 'GET',
      maxBytes,
      timeoutMs,
      accept: 'image/png',
    });
  } catch (error) {
    return unknown('asset.icon-unknown', `icon asset could not be verified (${fetchFailureCode(error)})`);
  }
  const normalized = normalizeFetchResponse(response);
  if (!normalized.ok) return unknown('asset.icon-unknown', 'icon asset returned an unusable response');
  const { status, headers, body } = normalized;
  if (status !== 200) {
    if (isDefinitiveHttpFailure(status)) {
      issues.push(issue('asset.icon-unreachable', `icon URL returned HTTP ${status}`, {
        kind: 'readiness',
        check: 'asset.icon',
      }));
      return { state: 'unavailable', code: 'asset.icon-unreachable' };
    }
    return unknown('asset.icon-unknown', `icon URL returned HTTP ${status}; reachability is unknown`);
  }
  if (body.length > maxBytes) {
    return unknown('asset.icon-unknown', `icon response exceeded the ${maxBytes}-byte verification bound`);
  }
  const contentType = headerValue(headers, 'content-type');
  if (contentType !== null && !/^image\//i.test(contentType.trim())) {
    issues.push(issue('asset.icon-invalid', 'icon URL did not return an image content type', {
      kind: 'readiness',
      check: 'asset.icon',
    }));
    return { state: 'unavailable', code: 'asset.icon-invalid' };
  }
  if (body.length === 0 || probeRaster(body) === null) {
    issues.push(issue('asset.icon-invalid', 'icon URL did not return a valid raster image', {
      kind: 'readiness',
      check: 'asset.icon',
    }));
    return { state: 'unavailable', code: 'asset.icon-invalid' };
  }
  return { state: 'ok', code: null };
}

async function checkTarballAsset({ fetchImpl, timeoutMs, maxBytes, version, tarball, issues }) {
  const form = tarball?.form ?? null;
  const expectedTag = tagForVersion(version);
  let targetUrl = EXPECTED_REPO.tarball;
  if (tarball?.form === 'versioned') {
    targetUrl = `https://github.com/${EXPECTED_REPO.fullName}/releases/download/${encodeURIComponent(tarball.tag)}/${EXPECTED_REPO.packageName}.tgz`;
  }
  const unknown = (message) => {
    issues.push(issue('asset.tarball-unknown', message, { kind: 'unknown', check: 'asset.tarball' }));
    return { state: 'unknown', code: 'asset.tarball-unknown', form };
  };
  const unavailable = (code, message) => {
    issues.push(issue(code, message, { kind: 'readiness', check: 'asset.tarball' }));
    return { state: 'unavailable', code, form };
  };

  let normalized;
  let usedGet = false;
  try {
    const head = await fetchImpl(targetUrl, {
      method: 'HEAD',
      maxBytes,
      timeoutMs,
      accept: 'application/octet-stream',
    });
    normalized = normalizeFetchResponse(head);
    if (!normalized.ok) return unknown('release asset returned an unusable response');
  } catch (error) {
    return unknown(`release asset could not be verified (${fetchFailureCode(error)})`);
  }

  if (normalized.status === 405 || normalized.status === 501) {
    usedGet = true;
    try {
      const fetched = await fetchImpl(targetUrl, {
        method: 'GET',
        maxBytes,
        timeoutMs,
        accept: 'application/octet-stream',
      });
      normalized = normalizeFetchResponse(fetched);
      if (!normalized.ok) return unknown('release asset returned an unusable response');
    } catch (error) {
      return unknown(`release asset could not be verified (${fetchFailureCode(error)})`);
    }
  }

  const { status, headers, body, finalUrl } = normalized;
  if (status !== 200) {
    if (isDefinitiveHttpFailure(status)) {
      return unavailable('asset.tarball-unreachable', `release asset URL returned HTTP ${status}`);
    }
    return unknown(`release asset URL returned HTTP ${status}; reachability is unknown`);
  }
  const contentType = headerValue(headers, 'content-type');
  if (contentType !== null && /text\/html/i.test(contentType)) {
    return unavailable('asset.tarball-not-asset', 'release asset URL returned an HTML page instead of an archive');
  }
  if (usedGet) {
    if (body.length > maxBytes) {
      return unknown(`release asset exceeded the ${maxBytes}-byte verification bound`);
    }
    if (body.length === 0) return unavailable('asset.tarball-empty', 'release asset download returned no bytes');
  } else {
    const contentLength = headerValue(headers, 'content-length');
    if (contentLength !== null && /^\d+$/.test(contentLength.trim()) && Number(contentLength.trim()) === 0) {
      return unavailable('asset.tarball-empty', 'release asset reports zero content length');
    }
  }

  let releaseTag = null;
  if (typeof finalUrl === 'string' && finalUrl !== '') {
    const resolved = parseGithubReleaseAssetUrl(finalUrl);
    if (resolved !== null) {
      releaseTag = resolved.tag;
      if (releaseTag !== expectedTag && releaseTag !== version) {
        issues.push(issue(
          'asset.tarball-version-mismatch',
          `release asset resolves to tag ${safeToken(releaseTag)} instead of ${expectedTag}`,
          { kind: 'sync', check: 'asset.tarball' },
        ));
        return {
          state: 'mismatch',
          code: 'asset.tarball-version-mismatch',
          form,
          releaseTag: safeToken(releaseTag),
        };
      }
    }
  }
  return {
    state: 'ok',
    code: null,
    form,
    ...(releaseTag === null ? {} : { releaseTag: safeToken(releaseTag) }),
  };
}

async function checkNpmLatest({ fetchImpl, timeoutMs, maxBytes, packageName, version, issues }) {
  const url = `https://registry.npmjs.org/${encodeURIComponent(packageName)}/latest`;
  const unknown = (message) => {
    issues.push(issue('npm.unknown', message, { kind: 'unknown', check: 'npm.latest' }));
    return { state: 'unknown', code: 'npm.unknown', latest: null };
  };
  let response;
  try {
    response = await fetchImpl(url, {
      method: 'GET',
      maxBytes,
      timeoutMs,
      accept: 'application/json',
    });
  } catch (error) {
    return unknown(`npm latest metadata could not be fetched (${fetchFailureCode(error)})`);
  }
  const normalized = normalizeFetchResponse(response);
  if (!normalized.ok) return unknown('npm registry returned an unusable response');
  const { status, body } = normalized;
  if (status === 404) {
    issues.push(issue('npm.package-missing', `npm registry has no latest metadata for ${packageName}`, {
      kind: 'readiness',
      check: 'npm.latest',
    }));
    return { state: 'unavailable', code: 'npm.package-missing', latest: null };
  }
  if (status !== 200) {
    return unknown(`npm registry returned HTTP ${status}; latest version is unknown`);
  }
  if (body.length > maxBytes) {
    return unknown(`npm response exceeded the ${maxBytes}-byte verification bound`);
  }
  let parsed;
  try {
    parsed = JSON.parse(body.toString('utf8'));
  } catch {
    return unknown('npm registry response is not valid JSON');
  }
  if (!isPlainObject(parsed) || typeof parsed.version !== 'string' || !isValidVersion(parsed.version)) {
    return unknown('npm registry response does not contain a valid latest version');
  }
  const latest = parsed.version;
  let state = 'ok';
  let code = null;
  if (parsed.name !== undefined && parsed.name !== packageName) {
    state = 'mismatch';
    code = 'npm.name-mismatch';
    issues.push(issue('npm.name-mismatch', `npm latest metadata name differs from ${packageName}`, {
      kind: 'readiness',
      check: 'npm.latest',
    }));
  }
  if (latest !== version) {
    state = 'mismatch';
    code = code ?? 'npm.latest-mismatch';
    issues.push(issue('npm.latest-mismatch', `npm latest is ${latest}, expected ${version}`, {
      kind: 'sync',
      check: 'npm.latest',
    }));
  }
  return { state, code, latest };
}

// ---------------------------------------------------------------------------
// Checker entry point.
// ---------------------------------------------------------------------------

function baseResult() {
  return {
    schemaVersion: 1,
    ok: false,
    exitCode: MARKET_EXIT_CODES.violation,
    state: 'unknown',
    package: null,
    version: null,
    catalog: { state: 'not-checked', entryCount: null, matchedEntries: 0, code: null },
    entry: { state: 'not-checked', fields: null },
    assets: {
      icon: { state: 'not-checked', code: null },
      tarball: { state: 'not-checked', code: null, form: null },
    },
    npm: { state: 'not-checked', code: null, latest: null },
    local: { ok: true, checks: [] },
    issues: [],
    warnings: [],
    message: '',
  };
}

function finalizeResult(result, { forceExitCode, fixedMessage } = {}) {
  const hasViolation = result.issues.some((item) => item.kind === 'readiness' || item.kind === 'sync');
  const hasUnknown = result.issues.some((item) => item.kind === 'unknown');
  let exitCode;
  if (forceExitCode !== undefined) exitCode = forceExitCode;
  else if (result.state === 'unknown') exitCode = MARKET_EXIT_CODES.unknown;
  else if (result.state === 'missing') exitCode = MARKET_EXIT_CODES.violation;
  else if (hasViolation) exitCode = MARKET_EXIT_CODES.violation;
  else if (hasUnknown) exitCode = MARKET_EXIT_CODES.unknown;
  else exitCode = MARKET_EXIT_CODES.listed;
  result.exitCode = exitCode;
  result.ok = exitCode === MARKET_EXIT_CODES.listed;
  if (fixedMessage !== undefined) {
    result.message = fixedMessage;
  } else if (result.ok) {
    result.message = `catalog lists ${EXPECTED_REPO.fullName}; entry, assets, and npm latest are consistent with ${result.version}`;
  } else if (result.state === 'missing') {
    result.message = `catalog was fetched successfully but has no entry for ${EXPECTED_REPO.fullName}`;
  } else if (result.state === 'unknown') {
    result.message = 'catalog state is unknown; absence cannot be inferred';
  } else if (exitCode === MARKET_EXIT_CODES.violation) {
    result.message = `catalog lists ${EXPECTED_REPO.fullName} but readiness checks failed`;
  } else {
    result.message = `catalog lists ${EXPECTED_REPO.fullName} but some verifications are unknown`;
  }
  return result;
}

function invocationFailure(code, message) {
  const result = baseResult();
  result.issues.push(issue(code, message, { kind: 'environment', check: 'invocation' }));
  result.local.ok = false;
  return finalizeResult(result, {
    forceExitCode: MARKET_EXIT_CODES.invocation,
    fixedMessage: message,
  });
}

function validateOptions(options) {
  const fetchImpl = options.fetch ?? boundedFetch;
  if (typeof fetchImpl !== 'function') {
    return { ok: false, result: invocationFailure('invocation.invalid-fetch', 'fetch must be a function') };
  }
  let catalogUrl = DEFAULT_CATALOG_URL;
  if (options.catalogUrl !== undefined) {
    if (typeof options.catalogUrl !== 'string' || options.catalogUrl.trim() === '') {
      return { ok: false, result: invocationFailure('invocation.invalid-catalog-url', 'catalog URL must be an http(s) URL') };
    }
    let parsed;
    try {
      parsed = new URL(options.catalogUrl);
    } catch {
      return { ok: false, result: invocationFailure('invocation.invalid-catalog-url', 'catalog URL must be an http(s) URL') };
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { ok: false, result: invocationFailure('invocation.invalid-catalog-url', 'catalog URL must be an http(s) URL') };
    }
    if (parsed.username !== '' || parsed.password !== '') {
      return { ok: false, result: invocationFailure('invocation.invalid-catalog-url', 'catalog URL must not embed credentials') };
    }
    catalogUrl = options.catalogUrl;
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return { ok: false, result: invocationFailure('invocation.invalid-timeout', 'timeoutMs must be a positive number') };
  }
  const numeric = [
    ['maxCatalogBytes', DEFAULT_MAX_CATALOG_BYTES],
    ['maxAssetBytes', DEFAULT_MAX_ASSET_BYTES],
    ['maxTarballBytes', DEFAULT_MAX_TARBALL_BYTES],
    ['maxNpmBytes', DEFAULT_MAX_NPM_BYTES],
  ];
  const limits = {};
  for (const [key, fallback] of numeric) {
    const value = options[key] ?? fallback;
    if (!Number.isInteger(value) || value <= 0) {
      return { ok: false, result: invocationFailure('invocation.invalid-limit', `${key} must be a positive integer`) };
    }
    limits[key] = value;
  }
  return {
    ok: true,
    fetchImpl,
    catalogUrl,
    timeoutMs,
    ...limits,
  };
}

/**
 * Check dsh-market listing and readiness. Returns a structured result with
 * state listed|missing|unknown and exitCode 0|1|2|3.
 */
export async function checkMarket(options = {}) {
  const validated = validateOptions(options);
  if (!validated.ok) return validated.result;
  const { fetchImpl, catalogUrl, timeoutMs, maxCatalogBytes, maxAssetBytes, maxTarballBytes, maxNpmBytes } = validated;
  const root = resolve(options.root ?? repoRoot);

  const manifestRead = readManifest(root);
  if (!manifestRead.ok) {
    const result = baseResult();
    result.issues.push(issue(manifestRead.code, manifestRead.message, {
      kind: 'environment',
      check: 'local.manifest',
    }));
    result.local.ok = false;
    return finalizeResult(result, {
      forceExitCode: MARKET_EXIT_CODES.invocation,
      fixedMessage: 'local package manifest could not be read',
    });
  }
  const { manifest } = manifestRead;

  const requestedVersion = options.version ?? manifest.version;
  const versionIsValid = isValidVersion(requestedVersion);
  if (!versionIsValid) {
    const result = baseResult();
    result.package = typeof manifest.name === 'string' ? manifest.name : null;
    result.issues.push(issue(
      'version-invalid',
      options.version === undefined
        ? 'package.json version must be a valid SemVer version'
        : 'requested version must be a valid SemVer version (X.Y.Z or X.Y.Z-prerelease)',
      { kind: 'environment', check: 'version' },
    ));
    result.local.ok = false;
    return finalizeResult(result, {
      forceExitCode: MARKET_EXIT_CODES.invocation,
      fixedMessage: 'requested version is not a valid SemVer version',
    });
  }

  const result = baseResult();
  result.package = typeof manifest.name === 'string' ? manifest.name : null;
  result.version = requestedVersion;

  result.local = runLocalChecks(root, manifest, result.issues);

  let response;
  try {
    response = await fetchImpl(catalogUrl, {
      method: 'GET',
      maxBytes: maxCatalogBytes,
      timeoutMs,
      accept: 'application/json',
    });
  } catch (error) {
    result.state = 'unknown';
    result.catalog = { state: 'unknown', entryCount: null, matchedEntries: 0, code: 'catalog.fetch-failed' };
    result.entry = { state: 'unknown', fields: null };
    result.issues.push(issue('catalog.fetch-failed', `catalog could not be fetched (${fetchFailureCode(error)})`, {
      kind: 'unknown',
      check: 'catalog.fetch',
    }));
    return finalizeResult(result, {
      fixedMessage: 'catalog state is unknown; the catalog fetch failed and absence cannot be inferred',
    });
  }
  const normalized = normalizeFetchResponse(response);
  if (!normalized.ok) {
    result.state = 'unknown';
    result.catalog = { state: 'unknown', entryCount: null, matchedEntries: 0, code: 'catalog.fetch-failed' };
    result.entry = { state: 'unknown', fields: null };
    result.issues.push(issue('catalog.fetch-failed', 'catalog returned an unusable response', {
      kind: 'unknown',
      check: 'catalog.fetch',
    }));
    return finalizeResult(result, {
      fixedMessage: 'catalog state is unknown; the catalog response was unusable',
    });
  }
  if (normalized.body.length > maxCatalogBytes) {
    result.state = 'unknown';
    result.catalog = { state: 'unknown', entryCount: null, matchedEntries: 0, code: 'catalog.fetch-failed' };
    result.entry = { state: 'unknown', fields: null };
    result.issues.push(issue(
      'catalog.fetch-failed',
      `catalog response exceeded the ${maxCatalogBytes}-byte verification bound`,
      { kind: 'unknown', check: 'catalog.fetch' },
    ));
    return finalizeResult(result, {
      fixedMessage: 'catalog state is unknown; the catalog response exceeded the size bound',
    });
  }
  if (normalized.status !== 200) {
    result.state = 'unknown';
    result.catalog = { state: 'unknown', entryCount: null, matchedEntries: 0, code: 'catalog.http-status' };
    result.entry = { state: 'unknown', fields: null };
    result.issues.push(issue('catalog.http-status', `catalog request returned HTTP ${normalized.status}`, {
      kind: 'unknown',
      check: 'catalog.fetch',
    }));
    return finalizeResult(result, {
      fixedMessage: `catalog state is unknown; the catalog request returned HTTP ${normalized.status}`,
    });
  }
  const parsedCatalog = parseCatalog(normalized.body);
  if (!parsedCatalog.ok) {
    result.state = 'unknown';
    result.catalog = { state: 'unknown', entryCount: null, matchedEntries: 0, code: parsedCatalog.code };
    result.entry = { state: 'unknown', fields: null };
    result.issues.push(issue(parsedCatalog.code, parsedCatalog.message, {
      kind: 'unknown',
      check: 'catalog.fetch',
    }));
    return finalizeResult(result, {
      fixedMessage: 'catalog state is unknown; the catalog format was malformed',
    });
  }

  const expectedSlug = EXPECTED_REPO.fullName.toLowerCase();
  const matches = [];
  for (const entry of parsedCatalog.entries) {
    if (!isPlainObject(entry)) continue;
    const repo = canonicalGithubRepo(entry.url);
    if (repo !== null && repo.slug === expectedSlug) matches.push(entry);
  }

  if (matches.length === 0) {
    result.state = 'missing';
    result.catalog = { state: 'missing', entryCount: parsedCatalog.entries.length, matchedEntries: 0, code: null };
    result.entry = { state: 'missing', fields: null };
    result.issues.push(issue(
      'catalog.entry-missing',
      `catalog was fetched successfully and contains no entry for ${EXPECTED_REPO.fullName}`,
      { kind: 'readiness', check: 'catalog.entry' },
    ));
    return finalizeResult(result);
  }

  result.state = 'listed';
  result.catalog = {
    state: 'listed',
    entryCount: parsedCatalog.entries.length,
    matchedEntries: matches.length,
    code: null,
  };
  result.entry = { state: 'listed', fields: null };
  if (matches.length > 1) {
    result.issues.push(issue(
      'catalog.duplicate-entry',
      `catalog contains ${matches.length} entries for ${EXPECTED_REPO.fullName}; exactly one is expected`,
      { kind: 'readiness', check: 'catalog.entry' },
    ));
  }

  const { fields, tarball } = validateEntry(matches[0], requestedVersion, result.issues, result.warnings);
  result.entry.fields = fields;

  if (fields.icon === 'ok') {
    result.assets.icon = await checkIconAsset({
      fetchImpl,
      timeoutMs,
      maxBytes: maxAssetBytes,
      issues: result.issues,
    });
  } else {
    result.assets.icon = { state: 'skipped', code: null };
  }

  if (tarball !== null) {
    result.assets.tarball = await checkTarballAsset({
      fetchImpl,
      timeoutMs,
      maxBytes: maxTarballBytes,
      version: requestedVersion,
      tarball,
      issues: result.issues,
    });
  } else {
    result.assets.tarball = { state: 'skipped', code: null, form: null };
  }

  if (fields.npm === 'ok') {
    result.npm = await checkNpmLatest({
      fetchImpl,
      timeoutMs,
      maxBytes: maxNpmBytes,
      packageName: EXPECTED_REPO.packageName,
      version: requestedVersion,
      issues: result.issues,
    });
  } else {
    result.npm = { state: 'skipped', code: null, latest: null };
  }

  return finalizeResult(result);
}

/** Human-readable one-result summary safe for terminal output. */
export function formatResult(result) {
  const lines = [
    `check-market: ${result.state} ${result.package ?? '(unknown package)'}@${result.version ?? '(unknown version)'}`,
  ];
  if (result.state === 'missing') {
    lines.push('  catalog: fetched successfully; no matching repository entry');
  } else if (result.state === 'unknown') {
    lines.push(`  catalog: unknown (${result.message})`);
  } else if (result.state === 'listed') {
    lines.push(`  catalog: entry found (${result.catalog.matchedEntries} match, ${result.catalog.entryCount} entries scanned)`);
    lines.push(`  icon asset: ${result.assets.icon.state}${result.assets.icon.code ? ` (${result.assets.icon.code})` : ''}`);
    const tarball = result.assets.tarball;
    lines.push(
      `  tarball asset: ${tarball.state}${tarball.form ? ` [${tarball.form}]` : ''}${tarball.releaseTag ? ` tag ${tarball.releaseTag}` : ''}${tarball.code ? ` (${tarball.code})` : ''}`,
    );
    lines.push(
      `  npm latest: ${result.npm.state}${result.npm.latest ? ` ${result.npm.latest}` : ''}${result.npm.code ? ` (${result.npm.code})` : ''}`,
    );
  }
  lines.push(`  local: ${result.local.ok ? 'ok' : 'not ready'}`);
  for (const warning of result.warnings) {
    lines.push(`  warning [${warning.code}]: ${warning.message}`);
  }
  if (result.issues.length > 0) {
    lines.push('  issues:');
    for (const item of result.issues) {
      lines.push(`    ${item.code} (${item.kind}): ${item.message}`);
    }
  }
  lines.push(`  readiness: ${result.ok ? 'ok' : 'not ready'}`);
  return `${lines.join('\n')}\n`;
}
