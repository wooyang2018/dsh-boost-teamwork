#!/usr/bin/env node
// Candidate release preflight: version/tag/host drift, documented version
// references, dist-tag policy, CHANGELOG top section, market assets, clean git
// state (detached HEAD supported), HEAD contained in origin/main, absent local
// and remote tag, exact registry version absence, SemVer monotonicity above
// every published version, docs, tests, and a fresh pack verified by
// tools/pack/verify-pack.mjs. Never bumps a version, commits, publishes, tags,
// or treats an unavailable tool/network query as absence or success.
//
// Exit codes:
//   0 pass (all required checks passed; --skip-tests skips docs/tests explicitly)
//   1 product/contract failure (version, references, dist-tag, changelog,
//     market assets, dirty tree, tag/version already used, non-monotonic
//     version, not on origin/main, docs, tests, or tarball verification)
//   2 invocation/environment failure (git/npm/pnpm/tests/docs could not be run
//     or a registry/tag query could not be determined)
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { extname, isAbsolute, join, relative, resolve } from 'node:path';
import { inflateSync } from 'node:zlib';
import { checkDocumentation } from '../lib/docs.mjs';
import { isMain } from '../lib/entry.mjs';
import { PackError, packFresh } from '../lib/pack.mjs';
import { repoRoot } from '../lib/paths.mjs';
import { sha256Hex } from '../lib/tar.mjs';
import { verifyTarball } from '../pack/verify-pack.mjs';
import { redactSecrets, truncateText } from './diagnostics.mjs';
import { stripNpmTokenEnv } from './npm.mjs';
import { lookupRegistryVersion, lookupRegistryVersions } from './registry.mjs';
import { extractReleaseSection } from './release-notes.mjs';
import { compareSemver, parseSemver, resolveDistTag } from './semver.mjs';
import { DOCUMENTED_VERSION_FILES, checkVersionIdentity, checkVersionReferences } from './version.mjs';

export const CHECK_ORDER = Object.freeze([
  'version.package',
  'version.tag',
  'version.host',
  'version.references',
  'release.dist-tag',
  'changelog.top',
  'market.icon',
  'market.screenshots',
  'git.head',
  'git.clean',
  'git.origin-main',
  'tag.local',
  'tag.remote',
  'registry.exact',
  'registry.monotonic',
  'docs.gate',
  'tests.unit',
  'pack.fresh',
  'pack.verify',
]);

export const USAGE = [
  'Usage: node tools/release/preflight.mjs [options]',
  '  --tag <vX.Y.Z>       optional release tag; must match package.json version',
  '  --version <X.Y.Z>    optional plain release version; must match package.json version',
  '  --dist-tag <tag>     npm dist-tag; stable defaults to "latest"; prereleases require an explicit non-latest tag',
  '  --skip-tests         skip the docs gate and unit test suite (only for a publish job that already ran them);',
  '                       version, references, changelog, market assets, git, tag, registry, fresh pack, and',
  '                       tarball verification still run',
  '  --root <dir>         repository root (default: this checkout)',
  '  --json               print one JSON result object to stdout',
  '  --help, -h           show this help',
  '',
  'Checks: version identity and documented version references, dist-tag policy,',
  'CHANGELOG top release section, market icon and screenshots, clean git tree,',
  'HEAD contained in origin/main, absent local/remote tag, absent exact registry',
  'version, candidate higher than every published version, docs gate, tests, and',
  'fresh pack verification.',
  '',
  'Exit codes: 0 pass; 1 product/contract failure (version, references, dist-tag,',
  'changelog, market assets, dirty tree, tag/version already used, non-monotonic',
  'version, not on origin/main, docs, tests, or tarball verification);',
  '2 invocation/environment failure (unreadable/unavailable git, npm, pnpm, docs,',
  'tests, or registry/tag state that could not be determined).',
].join('\n');

class CliUsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CliUsageError';
  }
}

const VALUE_FLAGS = new Set(['tag', 'version', 'dist-tag', 'root']);

function parseCli(argv) {
  const options = { json: false, help: false, skipTests: false };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === '--help' || token === '-h') {
      options.help = true;
      continue;
    }
    if (!token.startsWith('--')) throw new CliUsageError(`unknown argument: ${token}`);
    const equals = token.indexOf('=');
    const name = equals === -1 ? token.slice(2) : token.slice(2, equals);
    if (name === 'json' || name === 'skip-tests') {
      if (equals !== -1) throw new CliUsageError(`--${name} does not take a value`);
      if (options[name === 'json' ? 'json' : 'skipTests']) throw new CliUsageError(`--${name} may only be given once`);
      if (name === 'json') options.json = true;
      else options.skipTests = true;
      continue;
    }
    if (!VALUE_FLAGS.has(name)) throw new CliUsageError(`unknown argument: ${token}`);
    let value;
    if (equals !== -1) {
      value = token.slice(equals + 1);
    } else {
      value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) throw new CliUsageError(`--${name} requires a value`);
      index += 1;
    }
    if (value === '') throw new CliUsageError(`--${name} requires a value`);
    const key = name === 'dist-tag' ? 'distTag' : name;
    if (options[key] !== undefined) throw new CliUsageError(`--${name} may only be given once`);
    options[key] = value;
  }
  return options;
}

function defaultRunGit(args, { cwd, timeoutMs = 30_000 } = {}) {
  const run = spawnSync('git', args, {
    cwd,
    env: stripNpmTokenEnv(process.env),
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: timeoutMs,
    maxBuffer: 4 * 1024 * 1024,
  });
  return {
    status: run.status ?? null,
    stdout: typeof run.stdout === 'string' ? run.stdout : '',
    stderr: typeof run.stderr === 'string' ? run.stderr : '',
    error: run.error ? { code: run.error.code ?? 'spawn-failed', message: run.error.message } : null,
    timedOut: run.error?.code === 'ETIMEDOUT',
  };
}

function tailOf(stdout, stderr) {
  const chatter = `${stderr}\n${stdout}`.trim();
  const redacted = redactSecrets(chatter);
  return redacted.length <= 700 ? redacted : `...${redacted.slice(-697)}`;
}

async function defaultRunTests(root) {
  let files;
  try {
    const directory = join(root, 'tests');
    files = readdirSync(directory)
      .filter((name) => name.endsWith('.test.mjs'))
      .sort()
      .map((name) => join(directory, name));
  } catch (error) {
    return { ok: false, status: 'error', message: `unable to list tests/: ${error?.message ?? String(error)}` };
  }
  if (files.length === 0) {
    return { ok: false, status: 'error', message: 'no tests/*.test.mjs files found; cannot verify the test suite' };
  }
  // Keep release verification bounded under load: the browser fixtures and
  // real-DSH integration share a machine, and timeouts here are not product
  // assertions. Every test file still runs; only cross-file concurrency is capped.
  const run = spawnSync(process.execPath, ['--test', '--test-concurrency=2', ...files], {
    cwd: root,
    // Inherit CI as provided by the caller; do not force CI=true locally,
    // which changes behavior for timing-sensitive tests.
    env: { ...stripNpmTokenEnv(process.env), NO_COLOR: '1' },
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: 900_000,
    maxBuffer: 32 * 1024 * 1024,
  });
  if (run.error) {
    return { ok: false, status: 'error', message: `unable to run test suite: ${run.error.message}` };
  }
  if (run.status !== 0) {
    const tail = tailOf(run.stdout, run.stderr);
    return { ok: false, status: 'fail', message: `test suite exited with status ${run.status}${tail === '' ? '' : `: ${tail}`}` };
  }
  return { ok: true, status: 'pass', message: `test suite passed (${files.length} test files)` };
}

function summarizeViolations(violations) {
  const list = Array.isArray(violations) ? violations : [];
  const sample = list.slice(0, 4).map((violation) => {
    const where = violation?.path === null || violation?.path === undefined ? '(archive)' : violation.path;
    return `${violation?.code ?? 'violation'} ${where}: ${violation?.message ?? ''}`;
  }).join('; ');
  return `${list.length} violation(s)${sample === '' ? '' : `: ${sample}`}`;
}

function isPackEnvironmentFailure(error) {
  return error instanceof PackError
    ? error.code === 'pnpm-not-found' || error.code === 'pnpm-spawn-failed'
    : error?.code === 'ETIMEDOUT';
}

// ---------------------------------------------------------------------------
// Market assets: icon and screenshots.json
// ---------------------------------------------------------------------------

const RASTER_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) === 1 ? (0xedb88320 ^ (value >>> 1)) : (value >>> 1);
    }
    table[index] = value >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let value = 0xffffffff;
  for (const byte of buffer) value = CRC_TABLE[(value ^ byte) & 0xff] ^ (value >>> 8);
  return (value ^ 0xffffffff) >>> 0;
}

// Validate the PNG chunk structure, CRCs, and compressed image stream. This
// rejects header-only or corrupted files while staying dependency-free.
function decodePng(buffer) {
  if (buffer.length < 8 || !buffer.subarray(0, 8).equals(PNG_SIGNATURE)) {
    return { ok: false, code: 'invalid-image', message: 'missing PNG signature' };
  }
  let offset = 8;
  let width = 0;
  let height = 0;
  let sawIhdr = false;
  let sawIend = false;
  const idatChunks = [];
  while (offset + 12 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.subarray(offset + 4, offset + 8).toString('latin1');
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > buffer.length) {
      return { ok: false, code: 'invalid-image', message: `PNG chunk ${type} is truncated` };
    }
    const expectedCrc = buffer.readUInt32BE(dataEnd);
    const actualCrc = crc32(buffer.subarray(offset + 4, dataEnd));
    if (expectedCrc !== actualCrc) {
      return { ok: false, code: 'invalid-image', message: `PNG chunk ${type} failed its CRC check` };
    }
    if (!sawIhdr) {
      if (type !== 'IHDR' || length !== 13) {
        return { ok: false, code: 'invalid-image', message: 'PNG does not start with an IHDR chunk' };
      }
      width = buffer.readUInt32BE(dataStart);
      height = buffer.readUInt32BE(dataStart + 4);
      sawIhdr = true;
      if (width <= 0 || height <= 0) {
        return { ok: false, code: 'invalid-image', message: 'PNG IHDR has zero dimensions' };
      }
    } else if (type === 'IHDR') {
      return { ok: false, code: 'invalid-image', message: 'PNG has multiple IHDR chunks' };
    } else if (type === 'IDAT') {
      idatChunks.push(buffer.subarray(dataStart, dataEnd));
    } else if (type === 'IEND') {
      sawIend = true;
      offset = dataEnd + 4;
      break;
    }
    offset = dataEnd + 4;
  }
  if (!sawIhdr || !sawIend) {
    return { ok: false, code: 'invalid-image', message: 'PNG is missing required IHDR or IEND chunks' };
  }
  if (idatChunks.length === 0) {
    return { ok: false, code: 'invalid-image', message: 'PNG has no image data' };
  }
  try {
    const raw = inflateSync(Buffer.concat(idatChunks), { maxOutputLength: 256 * 1024 * 1024 });
    if (raw.length === 0) {
      return { ok: false, code: 'invalid-image', message: 'PNG image data is empty' };
    }
  } catch {
    return { ok: false, code: 'invalid-image', message: 'PNG image data could not be decompressed' };
  }
  return { ok: true, format: 'png', width, height };
}

/**
 * Decode enough of PNG, JPEG, GIF, or WebP bytes to accept only real raster
 * images with positive dimensions. Returns { ok, format, width, height } or
 * { ok: false, code, message }. Buffer-only and dependency-free.
 */
export function inspectRasterImage(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 8) {
    return { ok: false, code: 'invalid-image', message: 'file is empty or too short to be a raster image' };
  }
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(PNG_SIGNATURE)) return decodePng(buffer);
  if (buffer.length >= 10 && (buffer.subarray(0, 6).toString('latin1') === 'GIF87a' || buffer.subarray(0, 6).toString('latin1') === 'GIF89a')) {
    const width = buffer.readUInt16LE(6);
    const height = buffer.readUInt16LE(8);
    if (width > 0 && height > 0) return { ok: true, format: 'gif', width, height };
    return { ok: false, code: 'invalid-image', message: 'GIF header has zero dimensions' };
  }
  if (buffer.length >= 4 && buffer[0] === 0xff && buffer[1] === 0xd8) {
    let offset = 2;
    while (offset + 4 <= buffer.length) {
      if (buffer[offset] !== 0xff) {
        offset += 1;
        continue;
      }
      let marker = buffer[offset + 1];
      while (marker === 0xff && offset + 2 < buffer.length) {
        offset += 1;
        marker = buffer[offset + 1];
      }
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        offset += 2;
        continue;
      }
      if (marker === 0xd9 || marker === 0xda) break;
      if (offset + 4 > buffer.length) break;
      const length = buffer.readUInt16BE(offset + 2);
      if (length < 2) break;
      const isSof = (marker >= 0xc0 && marker <= 0xc3)
        || (marker >= 0xc5 && marker <= 0xc7)
        || (marker >= 0xc9 && marker <= 0xcb)
        || (marker >= 0xcd && marker <= 0xcf);
      if (isSof) {
        if (offset + 9 > buffer.length) break;
        const height = buffer.readUInt16BE(offset + 5);
        const width = buffer.readUInt16BE(offset + 7);
        if (width > 0 && height > 0) return { ok: true, format: 'jpeg', width, height };
        return { ok: false, code: 'invalid-image', message: 'JPEG frame header has zero dimensions' };
      }
      offset += 2 + length;
    }
    return { ok: false, code: 'invalid-image', message: 'JPEG has no readable start-of-frame dimensions' };
  }
  if (
    buffer.length >= 30
    && buffer.subarray(0, 4).toString('latin1') === 'RIFF'
    && buffer.subarray(8, 12).toString('latin1') === 'WEBP'
  ) {
    const chunk = buffer.subarray(12, 16).toString('latin1');
    if (chunk === 'VP8 ' && buffer[23] === 0x9d && buffer[24] === 0x01 && buffer[25] === 0x2a) {
      const width = buffer.readUInt16LE(26) & 0x3fff;
      const height = buffer.readUInt16LE(28) & 0x3fff;
      if (width > 0 && height > 0) return { ok: true, format: 'webp', width, height };
    } else if (chunk === 'VP8L' && buffer[20] === 0x2f) {
      const b0 = buffer[21];
      const b1 = buffer[22];
      const b2 = buffer[23];
      const b3 = buffer[24];
      const width = 1 + (((b1 & 0x3f) << 8) | b0);
      const height = 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6));
      if (width > 0 && height > 0) return { ok: true, format: 'webp', width, height };
    } else if (chunk === 'VP8X') {
      const width = 1 + buffer.readUIntLE(24, 3);
      const height = 1 + buffer.readUIntLE(27, 3);
      if (width > 0 && height > 0) return { ok: true, format: 'webp', width, height };
    }
    return { ok: false, code: 'invalid-image', message: 'WebP has no readable dimensions' };
  }
  return { ok: false, code: 'invalid-image', message: 'file is not a supported PNG, JPEG, GIF, or WebP image' };
}

function imageFailure(code, message) {
  return { ok: false, code, message };
}

/**
 * Validate market assets under root: a decodable icon-180.png and a
 * screenshots.json listing 1-8 decodable raster files that stay inside the
 * repository. `readFile`, `readBuffer`, and `statFile` may be injected.
 */
export function checkMarketAssets(options = {}) {
  const root = resolve(options.root ?? repoRoot);
  const readFile = options.readFile ?? ((filePath) => readFileSync(filePath, 'utf8'));
  const readBuffer = options.readBuffer ?? ((filePath) => readFileSync(filePath));
  const statFile = options.statFile ?? ((filePath) => statSync(filePath));

  let icon;
  try {
    const iconPath = join(root, 'icon-180.png');
    const stats = statFile(iconPath);
    if (stats === null || typeof stats !== 'object' || typeof stats.isFile !== 'function' || !stats.isFile()) {
      icon = imageFailure('icon-missing', 'icon-180.png is not a regular file');
    } else {
      const buffer = readBuffer(iconPath);
      if (!Buffer.isBuffer(buffer)) {
        icon = imageFailure('icon-invalid', 'icon-180.png could not be read as bytes');
      } else {
        const raster = inspectRasterImage(buffer);
        if (!raster.ok) icon = imageFailure('icon-invalid', `icon-180.png is not a decodable raster image: ${raster.message}`);
        else if (raster.format !== 'png') icon = imageFailure('icon-invalid', `icon-180.png must be a PNG image; found ${raster.format}`);
        else icon = { ok: true, code: 'ok', message: `icon-180.png is a ${raster.width}x${raster.height} PNG image`, width: raster.width, height: raster.height };
      }
    }
  } catch (error) {
    icon = imageFailure('icon-missing', `icon-180.png is missing or unreadable: ${error?.message ?? String(error)}`);
  }

  let screenshots;
  let raw;
  try {
    raw = readFile(join(root, 'screenshots.json'));
  } catch (error) {
    raw = null;
    screenshots = imageFailure('screenshots-unreadable', `unable to read screenshots.json: ${error?.message ?? String(error)}`);
  }
  if (raw !== null) {
    let parsed;
    let parseError = null;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      parseError = error?.message ?? String(error);
    }
    if (parseError !== null) {
      screenshots = imageFailure('screenshots-invalid', `screenshots.json is not valid JSON: ${parseError}`);
    } else if (!Array.isArray(parsed)) {
      screenshots = imageFailure('screenshots-invalid', 'screenshots.json must contain a JSON array of relative paths');
    } else if (parsed.length < 1) {
      screenshots = imageFailure('screenshots-empty', 'screenshots.json must list at least one screenshot');
    } else if (parsed.length > 8) {
      screenshots = imageFailure('screenshots-too-many', `screenshots.json must list at most 8 screenshots; found ${parsed.length}`);
    } else {
      const entries = [];
      const failures = [];
      for (let index = 0; index < parsed.length; index += 1) {
        const entry = parsed[index];
        const prefix = `screenshots.json entry ${index}`;
        if (typeof entry !== 'string' || entry.trim() === '') {
          failures.push({ code: 'screenshot-invalid-path', message: `${prefix} must be a non-empty relative path` });
          continue;
        }
        if (isAbsolute(entry) || /^[A-Za-z]:[\\/]/.test(entry) || entry.startsWith('\\\\') || entry.includes('\0')) {
          failures.push({ code: 'screenshot-escape', message: `${prefix} (${entry}) must be a relative path inside the repository` });
          continue;
        }
        const fullPath = resolve(root, entry);
        const relativePath = relative(root, fullPath);
        if (relativePath === '' || relativePath.startsWith('..') || isAbsolute(relativePath)) {
          failures.push({ code: 'screenshot-escape', message: `${prefix} (${entry}) escapes the repository root` });
          continue;
        }
        let stats;
        try {
          stats = statFile(fullPath);
        } catch (error) {
          failures.push({ code: 'screenshot-missing', message: `${prefix} (${entry}) is missing or unreadable: ${error?.message ?? String(error)}` });
          continue;
        }
        if (stats === null || typeof stats !== 'object' || typeof stats.isFile !== 'function' || !stats.isFile()) {
          failures.push({ code: 'screenshot-missing', message: `${prefix} (${entry}) is not a regular file` });
          continue;
        }
        const extension = extname(fullPath).toLowerCase();
        if (!RASTER_EXTENSIONS.has(extension)) {
          failures.push({ code: 'screenshot-not-raster', message: `${prefix} (${entry}) must use a raster image extension (${[...RASTER_EXTENSIONS].join(', ')})` });
          continue;
        }
        let buffer;
        try {
          buffer = readBuffer(fullPath);
        } catch (error) {
          failures.push({ code: 'screenshot-unreadable', message: `${prefix} (${entry}) could not be read: ${error?.message ?? String(error)}` });
          continue;
        }
        const raster = inspectRasterImage(buffer);
        if (!raster.ok) {
          failures.push({ code: 'screenshot-invalid', message: `${prefix} (${entry}) is not a decodable raster image: ${raster.message}` });
          continue;
        }
        entries.push({
          path: entry,
          format: raster.format,
          width: raster.width,
          height: raster.height,
          bytes: Buffer.isBuffer(buffer) ? buffer.length : null,
        });
      }
      if (failures.length > 0) {
        screenshots = {
          ok: false,
          code: failures[0].code,
          message: failures.map((entry) => entry.message).join('; '),
          failures,
          entries,
        };
      } else {
        screenshots = {
          ok: true,
          code: 'ok',
          message: `screenshots.json lists ${entries.length} valid raster screenshot(s)`,
          entries,
        };
      }
    }
  }

  return { ok: icon.ok && screenshots.ok, icon, screenshots };
}

/**
 * Run the complete preflight. All external steps are injectable for tests:
 * { root, version, tag, distTag, skipTests, mode, skipPack, secrets, env,
 *   readFile, readBuffer, statFile, runGit, npmRunner, npmExecutable, registry,
 *   viewTimeoutMs, checkDocs, runTests, pack, verifyTarball }.
 *
 * mode "candidate" (default) runs the full first-publish gate. mode
 * "existing" runs only local checks for resuming an already published version
 * (candidate-only checks are reported as skip). skipPack omits pack.fresh and
 * pack.verify for a caller that performs its own single pack/compare.
 */
export async function runPreflight(options = {}) {
  const root = resolve(options.root ?? repoRoot);
  const secrets = options.secrets ?? [];
  const mode = options.mode === 'existing' ? 'existing' : 'candidate';
  const skipPack = options.skipPack === true;
  const checks = [];
  const addCheck = (label, status, message, extra = {}) => {
    checks.push({
      label,
      status,
      message: truncateText(redactSecrets(message, secrets), 1000),
      ...extra,
    });
  };
  const skipMissing = (reason) => {
    for (const label of CHECK_ORDER) {
      if (!checks.some((check) => check.label === label)) addCheck(label, 'skip', reason);
    }
  };

  const readFile = options.readFile ?? ((filePath) => readFileSync(filePath, 'utf8'));
  let manifest = null;
  let manifestError = null;
  try {
    manifest = JSON.parse(readFile(join(root, 'package.json')));
  } catch (error) {
    manifestError = redactSecrets(error?.message ?? String(error), secrets);
  }
  let hostSource = null;
  let hostError = null;
  try {
    hostSource = readFile(join(root, 'src', 'host', 'index.js'));
  } catch (error) {
    hostError = redactSecrets(error?.message ?? String(error), secrets);
  }

  const identity = checkVersionIdentity({
    manifest,
    manifestError,
    hostSource,
    hostError,
    expectedVersion: options.version,
    tag: options.tag,
  });
  const release = {
    version: identity.version,
    tag: identity.tag,
    expectedTag: identity.expectedTag,
    distTag: null,
    channel: null,
    prerelease: null,
  };
  const git = { commit: null, clean: null };
  let packEvidence = null;
  let verifiedTarball = null;
  let tarballSha256 = null;

  const finalize = (exitCode) => {
    const failures = checks
      .filter((check) => check.status === 'fail' || check.status === 'error')
      .map((check) => ({
        label: check.label,
        status: check.status,
        code: check.code ?? null,
        message: check.message,
      }));
    return {
      schemaVersion: 1,
      ok: exitCode === 0,
      exitCode,
      mode,
      package: identity.packageName ?? manifest?.name ?? null,
      release,
      git,
      checks,
      failures,
      tarball: packEvidence === null
        ? null
        : {
          path: packEvidence.tarball,
          sha256: tarballSha256,
          files: Array.isArray(verifiedTarball?.files) ? verifiedTarball.files.length : null,
          totalBytes: verifiedTarball?.totalBytes ?? null,
        },
    };
  };

  for (const label of ['version.package', 'version.tag', 'version.host']) {
    const failures = identity.failures.filter((failure) => failure.label === label);
    if (failures.length > 0) {
      addCheck(label, 'fail', failures.map((failure) => failure.message).join('; '), { code: failures[0].code });
    } else if (label === 'version.package') {
      addCheck(label, 'pass', `package ${identity.packageName}@${identity.version}`);
    } else if (label === 'version.tag') {
      addCheck(label, 'pass', identity.tag === null
        ? `no tag supplied; expected ${identity.expectedTag}`
        : `tag ${identity.tag} matches package version`);
    } else {
      addCheck(label, 'pass', `src/host/index.js VERSION matches ${identity.version}`);
    }
  }
  if (!identity.ok) {
    skipMissing('not run because the local version contract failed');
    return finalize(1);
  }

  const parsedVersion = parseSemver(identity.version);
  release.prerelease = parsedVersion.isPrerelease;
  release.channel = parsedVersion.isPrerelease ? 'prerelease' : 'stable';
  const effectiveTag = identity.tag ?? identity.expectedTag;

  // Documented version references.
  const referenceFiles = DOCUMENTED_VERSION_FILES.map((filePath) => {
    try {
      return { path: filePath, source: readFile(join(root, ...filePath.split('/'))) };
    } catch (error) {
      return { path: filePath, error: redactSecrets(error?.message ?? String(error), secrets) };
    }
  });
  const references = checkVersionReferences({
    packageName: identity.packageName,
    version: identity.version,
    files: referenceFiles,
  });
  if (!references.ok) {
    addCheck('version.references', 'fail', references.failures.map((failure) => failure.message).join('; '), {
      code: references.failures[0]?.code ?? 'version-reference-mismatch',
      references: references.references.length,
    });
  } else {
    addCheck(
      'version.references',
      'pass',
      `documented version references match ${identity.version} (${references.references.length} reference(s) in ${referenceFiles.length} files)`,
      { references: references.references.length },
    );
  }

  // Dist-tag policy.
  const distTagResult = resolveDistTag({ version: identity.version, distTag: options.distTag });
  if (!distTagResult.ok) {
    addCheck('release.dist-tag', 'fail', distTagResult.failures.map((failure) => failure.message).join('; '), {
      code: distTagResult.failures[0]?.code ?? 'dist-tag-invalid',
    });
  } else {
    release.distTag = distTagResult.distTag;
    addCheck('release.dist-tag', 'pass', `dist-tag "${distTagResult.distTag}" for ${release.channel} ${identity.version}`, {
      distTag: distTagResult.distTag,
      channel: release.channel,
    });
  }

  // CHANGELOG top release section, shared with the release workflow.
  let changelog;
  try {
    changelog = extractReleaseSection(readFile(join(root, 'CHANGELOG.md')), identity.version);
  } catch (error) {
    changelog = {
      ok: false,
      code: 'changelog-unreadable',
      message: `unable to read CHANGELOG.md: ${error?.message ?? String(error)}`,
    };
  }
  if (!changelog.ok) {
    addCheck('changelog.top', 'fail', changelog.message, { code: changelog.code });
  } else {
    addCheck('changelog.top', 'pass', `CHANGELOG.md top release section "## ${identity.version}" found (${changelog.body.length} characters)`);
  }

  // Market assets.
  let market;
  try {
    market = checkMarketAssets({
      root,
      readFile,
      readBuffer: options.readBuffer,
      statFile: options.statFile,
    });
  } catch (error) {
    market = {
      ok: false,
      icon: imageFailure('icon-invalid', `unable to inspect market assets: ${error?.message ?? String(error)}`),
      screenshots: imageFailure('screenshots-invalid', `unable to inspect market screenshots: ${error?.message ?? String(error)}`),
    };
  }
  if (market.icon.ok) addCheck('market.icon', 'pass', market.icon.message);
  else addCheck('market.icon', 'fail', market.icon.message, { code: market.icon.code });
  if (market.screenshots.ok) addCheck('market.screenshots', 'pass', market.screenshots.message, { entries: market.screenshots.entries?.length ?? null });
  else addCheck('market.screenshots', 'fail', market.screenshots.message, { code: market.screenshots.code });

  const staticFailures = checks.filter((check) => check.status === 'fail' || check.status === 'error');
  if (staticFailures.length > 0) {
    skipMissing('not run because local release contract checks failed');
    return finalize(1);
  }

  const runGit = options.runGit ?? defaultRunGit;
  const callGit = async (args) => {
    try {
      const run = await runGit(args, { cwd: root });
      if (run === null || typeof run !== 'object') {
        return { status: null, stdout: '', stderr: '', error: { code: 'no-result', message: 'git runner returned no result' } };
      }
      return run;
    } catch (error) {
      return { status: null, stdout: '', stderr: '', error: { code: 'git-runner-error', message: error?.message ?? String(error) } };
    }
  };

  const headRun = await callGit(['rev-parse', '--verify', 'HEAD']);
  let gitEnvironmentFailure = false;
  if (headRun.error || headRun.timedOut) {
    addCheck('git.head', 'error', `unable to run git: ${headRun.error?.message ?? 'git failed'}`, { code: headRun.error?.code ?? 'git-unavailable' });
    gitEnvironmentFailure = true;
  } else if (headRun.status !== 0) {
    const detail = truncateText(redactSecrets(String(headRun.stderr ?? '').trim(), secrets), 300);
    addCheck('git.head', 'error', `unable to determine git HEAD (git exited ${headRun.status ?? 'null'}${detail === '' ? '' : `: ${detail}`})`, { code: 'git-head-unavailable' });
    gitEnvironmentFailure = true;
  } else {
    const commit = String(headRun.stdout ?? '').trim();
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(commit)) {
      addCheck('git.head', 'error', 'git rev-parse HEAD returned an unexpected commit id', { code: 'git-head-invalid' });
      gitEnvironmentFailure = true;
    } else {
      git.commit = commit;
      addCheck('git.head', 'pass', `HEAD ${commit}`);
    }
  }

  const statusRun = await callGit(['status', '--porcelain=v1', '--untracked-files=all']);
  let dirtyFailure = false;
  if (statusRun.error || statusRun.timedOut) {
    addCheck('git.clean', 'error', `unable to check git status: ${statusRun.error?.message ?? 'git failed'}`, { code: statusRun.error?.code ?? 'git-unavailable' });
    gitEnvironmentFailure = true;
  } else if (statusRun.status !== 0) {
    const detail = truncateText(redactSecrets(String(statusRun.stderr ?? '').trim(), secrets), 300);
    addCheck('git.clean', 'error', `unable to check git status (git exited ${statusRun.status ?? 'null'}${detail === '' ? '' : `: ${detail}`})`, { code: 'git-status-unavailable' });
    gitEnvironmentFailure = true;
  } else {
    const dirty = String(statusRun.stdout ?? '').trim();
    if (dirty !== '') {
      const entries = dirty.split(/\r?\n/).filter((line) => line.trim() !== '');
      git.clean = false;
      dirtyFailure = true;
      addCheck(
        'git.clean',
        'fail',
        `worktree is dirty; refusing to pack uncommitted files (${entries.length} entries: ${truncateText(redactSecrets(entries.slice(0, 3).join(' | '), secrets), 300)})`,
        { code: 'worktree-dirty', entries: entries.length },
      );
    } else {
      git.clean = true;
      addCheck('git.clean', 'pass', 'worktree is clean');
    }
  }
  if (gitEnvironmentFailure) {
    skipMissing('not run because git state could not be determined');
    return finalize(2);
  }
  if (dirtyFailure) {
    skipMissing('not run because the worktree is dirty');
    return finalize(1);
  }

  if (mode === 'existing') {
    addCheck('git.origin-main', 'skip', 'candidate-only check skipped when resuming an already published version');
    addCheck('tag.local', 'skip', 'candidate-only check skipped when resuming an already published version');
    addCheck('tag.remote', 'skip', 'candidate-only check skipped when resuming an already published version');
  } else {
    let candidateGitEnvironmentFailure = false;
    let candidateGitProductFailure = false;

    // HEAD must already be contained in origin/main history.
    const fetchRun = await callGit(['fetch', '--no-tags', 'origin', 'main']);
    if (fetchRun.error || fetchRun.timedOut) {
      addCheck('git.origin-main', 'error', `unable to fetch origin main: ${fetchRun.error?.message ?? 'git failed'}`, { code: fetchRun.error?.code ?? 'git-unavailable' });
      candidateGitEnvironmentFailure = true;
    } else if (fetchRun.status !== 0) {
      const detail = truncateText(redactSecrets(String(fetchRun.stderr ?? '').trim(), secrets), 300);
      addCheck('git.origin-main', 'error', `unable to fetch origin main (git exited ${fetchRun.status ?? 'null'}${detail === '' ? '' : `: ${detail}`})`, { code: 'git-fetch-failed' });
      candidateGitEnvironmentFailure = true;
    } else {
      const ancestorRun = await callGit(['merge-base', '--is-ancestor', 'HEAD', 'FETCH_HEAD']);
      if (ancestorRun.error || ancestorRun.timedOut) {
        addCheck('git.origin-main', 'error', `unable to check origin/main ancestry: ${ancestorRun.error?.message ?? 'git failed'}`, { code: ancestorRun.error?.code ?? 'git-unavailable' });
        candidateGitEnvironmentFailure = true;
      } else if (ancestorRun.status === 0) {
        addCheck('git.origin-main', 'pass', `HEAD ${git.commit} is contained in origin/main history`);
      } else if (ancestorRun.status === 1) {
        addCheck('git.origin-main', 'fail', `HEAD ${git.commit} is not contained in origin/main history; push the release commit to main first`, { code: 'not-on-origin-main' });
        candidateGitProductFailure = true;
      } else {
        addCheck('git.origin-main', 'error', `unable to check origin/main ancestry (git exited ${ancestorRun.status ?? 'null'})`, { code: 'git-merge-base-failed' });
        candidateGitEnvironmentFailure = true;
      }
    }

    const localTagRun = await callGit(['rev-parse', '--verify', '--quiet', `refs/tags/${effectiveTag}`]);
    if (localTagRun.error || localTagRun.timedOut) {
      addCheck('tag.local', 'error', `unable to check local tag ${effectiveTag}: ${localTagRun.error?.message ?? 'git failed'}`, { code: localTagRun.error?.code ?? 'git-unavailable' });
      candidateGitEnvironmentFailure = true;
    } else if (localTagRun.status === 0) {
      addCheck('tag.local', 'fail', `local tag ${effectiveTag} already exists; refusing to reuse or move it`, { code: 'tag-exists' });
      candidateGitProductFailure = true;
    } else if (localTagRun.status === 1) {
      addCheck('tag.local', 'pass', `local tag ${effectiveTag} does not exist`);
    } else {
      addCheck('tag.local', 'error', `unable to determine local tag ${effectiveTag} state (git exited ${localTagRun.status ?? 'null'})`, { code: 'git-tag-query-failed' });
      candidateGitEnvironmentFailure = true;
    }

    const remoteTagRun = await callGit(['ls-remote', '--tags', 'origin', `refs/tags/${effectiveTag}`]);
    if (remoteTagRun.error || remoteTagRun.timedOut) {
      addCheck('tag.remote', 'error', `unable to list remote tags: ${remoteTagRun.error?.message ?? 'git failed'}`, { code: remoteTagRun.error?.code ?? 'git-unavailable' });
      candidateGitEnvironmentFailure = true;
    } else if (remoteTagRun.status !== 0) {
      const detail = truncateText(redactSecrets(String(remoteTagRun.stderr ?? '').trim(), secrets), 300);
      addCheck('tag.remote', 'error', `unable to list remote tags (git exited ${remoteTagRun.status ?? 'null'}${detail === '' ? '' : `: ${detail}`})`, { code: 'git-ls-remote-failed' });
      candidateGitEnvironmentFailure = true;
    } else if (String(remoteTagRun.stdout ?? '').trim() === '') {
      addCheck('tag.remote', 'pass', `remote tag ${effectiveTag} does not exist`);
    } else {
      addCheck('tag.remote', 'fail', `remote tag ${effectiveTag} already exists on origin; refusing to reuse or move it`, { code: 'tag-exists-remote' });
      candidateGitProductFailure = true;
    }

    if (candidateGitEnvironmentFailure) {
      skipMissing('not run because candidate git checks could not be completed');
      return finalize(2);
    }
    if (candidateGitProductFailure) {
      skipMissing('not run because candidate git checks failed');
      return finalize(1);
    }
  }

  if (mode === 'existing') {
    addCheck('registry.exact', 'skip', 'candidate-only check skipped when resuming an already published version');
    addCheck('registry.monotonic', 'skip', 'candidate-only check skipped when resuming an already published version');
  } else {
    const lookup = await lookupRegistryVersion({
      packageName: identity.packageName,
      version: identity.version,
      secrets,
      npmRunner: options.npmRunner,
      npmExecutable: options.npmExecutable,
      registry: options.registry,
      viewTimeoutMs: options.viewTimeoutMs,
      cwd: root,
      env: options.env,
    });
    if (lookup.presence === 'unknown') {
      addCheck('registry.exact', 'error', `unable to determine exact registry state: ${lookup.message}`, { code: lookup.code });
      skipMissing('not run because the exact registry version state is unknown');
      return finalize(2);
    }
    if (lookup.presence === 'present') {
      addCheck('registry.exact', 'fail', `registry already contains ${identity.packageName}@${identity.version}; published versions are immutable`, { code: 'version-exists' });
      skipMissing('not run because the candidate version already exists in the registry');
      return finalize(1);
    }
    addCheck('registry.exact', 'pass', `registry reports ${identity.packageName}@${identity.version} as absent (confirmed 404)`);

    const versionsLookup = await lookupRegistryVersions({
      packageName: identity.packageName,
      secrets,
      npmRunner: options.npmRunner,
      npmExecutable: options.npmExecutable,
      registry: options.registry,
      viewTimeoutMs: options.viewTimeoutMs,
      cwd: root,
      env: options.env,
    });
    if (versionsLookup.presence === 'unknown') {
      addCheck('registry.monotonic', 'error', `unable to list published versions: ${versionsLookup.message}`, { code: versionsLookup.code });
      skipMissing('not run because published registry versions could not be determined');
      return finalize(2);
    }
    const publishedVersions = Array.isArray(versionsLookup.versions) ? versionsLookup.versions : [];
    const invalidVersion = publishedVersions.find((value) => parseSemver(value) === null);
    if (invalidVersion !== undefined) {
      addCheck('registry.monotonic', 'error', `registry version list contains an invalid version: ${JSON.stringify(truncateText(invalidVersion, 80))}`, { code: 'registry-version-invalid' });
      skipMissing('not run because the published version list cannot be interpreted');
      return finalize(2);
    }
    const blocking = publishedVersions.filter((value) => {
      const order = compareSemver(identity.version, value);
      return order === null || order <= 0;
    });
    if (blocking.length > 0) {
      const sorted = [...blocking].sort((left, right) => compareSemver(left, right) ?? 0);
      addCheck(
        'registry.monotonic',
        'fail',
        `candidate ${identity.version} must be higher than every published version; registry already has ${sorted.join(', ')}; refusing a downgrade or duplicate`,
        { code: 'version-not-monotonic', blocking: sorted },
      );
      skipMissing('not run because the candidate version is not higher than all published versions');
      return finalize(1);
    }
    const highest = publishedVersions.length === 0
      ? null
      : [...publishedVersions].sort((left, right) => compareSemver(left, right) ?? 0).at(-1);
    addCheck(
      'registry.monotonic',
      'pass',
      publishedVersions.length === 0
        ? `registry has no published versions of ${identity.packageName}; ${identity.version} is eligible`
        : `candidate ${identity.version} is higher than all ${publishedVersions.length} published version(s) (highest ${highest})`,
      { publishedVersions: publishedVersions.length, highest },
    );
  }

  if (options.skipTests === true) {
    addCheck('docs.gate', 'skip', 'skipped by --skip-tests (publish job already ran the documentation gate)');
    addCheck('tests.unit', 'skip', 'skipped by --skip-tests (publish job already ran the test suite)');
  } else {
    let docsStatus = 'pass';
    try {
      const runDocs = options.checkDocs ?? ((rootPath) => checkDocumentation(rootPath));
      const docs = await runDocs(root);
      if (docs === null || typeof docs !== 'object' || !Array.isArray(docs.errors)) {
        docsStatus = 'error';
        addCheck('docs.gate', 'error', 'documentation gate returned an unexpected result');
      } else if (docs.errors.length > 0) {
        docsStatus = 'fail';
        addCheck(
          'docs.gate',
          'fail',
          `documentation gate reported ${docs.errors.length} error(s): ${truncateText(redactSecrets(docs.errors.slice(0, 3).join(' | '), secrets), 600)}`,
          { code: 'docs-failed', errors: docs.errors.length },
        );
      } else {
        addCheck('docs.gate', 'pass', `documentation gate passed (${docs.pageCount} pages, ${docs.linkCount} local links)`);
      }
    } catch (error) {
      docsStatus = 'error';
      addCheck('docs.gate', 'error', `unable to run documentation gate: ${error?.message ?? String(error)}`, { code: 'docs-unavailable' });
    }
    if (docsStatus !== 'pass') {
      skipMissing('not run because the documentation gate did not pass');
      return finalize(docsStatus === 'error' ? 2 : 1);
    }

    let testsResult = null;
    try {
      const runTests = options.runTests ?? ((rootPath) => defaultRunTests(rootPath));
      const result = await runTests(root);
      if (result === null || typeof result !== 'object' || typeof result.ok !== 'boolean') {
        throw new Error('test runner returned an unexpected result');
      }
      testsResult = result;
    } catch (error) {
      addCheck('tests.unit', 'error', `unable to run test suite: ${error?.message ?? String(error)}`, { code: 'tests-unavailable' });
    }
    if (testsResult === null) {
      skipMissing('not run because the test suite could not run');
      return finalize(2);
    }
    if (!testsResult.ok) {
      const environment = testsResult.status === 'error';
      addCheck('tests.unit', environment ? 'error' : 'fail', testsResult.message ?? 'test suite did not pass', {
        code: environment ? 'tests-unavailable' : 'tests-failed',
      });
      skipMissing(environment ? 'not run because the test suite could not run' : 'not run because the test suite failed');
      return finalize(environment ? 2 : 1);
    }
    addCheck('tests.unit', 'pass', testsResult.message ?? 'test suite passed');
  }

  if (skipPack) {
    addCheck('pack.fresh', 'skip', 'fresh pack skipped: caller performs its own single pack and content comparison');
    addCheck('pack.verify', 'skip', 'fresh pack skipped: caller performs its own single pack and content comparison');
    return finalize(0);
  }

  let localPack;
  try {
    const pack = options.pack ?? ((packOptions) => packFresh(packOptions));
    localPack = await pack({ root });
  } catch (error) {
    const environment = isPackEnvironmentFailure(error);
    addCheck('pack.fresh', environment ? 'error' : 'fail', `fresh pack failed: ${error?.message ?? String(error)}`, {
      code: error?.code ?? 'pack-failed',
    });
    addCheck('pack.verify', 'skip', 'not run because fresh packing failed');
    return finalize(environment ? 2 : 1);
  }
  if (localPack === null || typeof localPack !== 'object' || typeof localPack.tarball !== 'string') {
    addCheck('pack.fresh', 'error', 'fresh pack returned no tarball path', { code: 'unexpected-pack-output' });
    addCheck('pack.verify', 'skip', 'not run because fresh packing failed');
    return finalize(2);
  }
  packEvidence = localPack;
  try {
    tarballSha256 = sha256Hex(readFileSync(localPack.tarball));
  } catch {
    tarballSha256 = null;
  }
  addCheck('pack.fresh', 'pass', `fresh tarball created: ${localPack.tarball}`, { tarball: localPack.tarball });

  try {
    const verify = options.verifyTarball ?? ((tarball, verifyOptions) => verifyTarball(tarball, verifyOptions));
    verifiedTarball = await verify(localPack.tarball, { root });
  } catch (error) {
    addCheck('pack.verify', 'error', `unable to verify fresh tarball: ${error?.message ?? String(error)}`, { code: 'verify-unavailable' });
    return finalize(2);
  }
  if (verifiedTarball === null || typeof verifiedTarball !== 'object' || typeof verifiedTarball.ok !== 'boolean' || !Array.isArray(verifiedTarball.files)) {
    addCheck('pack.verify', 'error', 'tarball verifier returned an unexpected result', { code: 'verify-invalid-result' });
    return finalize(2);
  }
  if (!verifiedTarball.ok) {
    addCheck('pack.verify', 'fail', `fresh tarball violates package rules: ${summarizeViolations(verifiedTarball.violations)}`, {
      code: 'pack-verify-failed',
      violations: Array.isArray(verifiedTarball.violations) ? verifiedTarball.violations.length : null,
    });
    return finalize(1);
  }
  addCheck(
    'pack.verify',
    'pass',
    `fresh tarball verified: ${verifiedTarball.files.length} files, ${verifiedTarball.totalBytes} bytes, ${Array.isArray(verifiedTarball.declarations) ? verifiedTarball.declarations.length : 0} declarations`,
  );
  return finalize(0);
}

export function formatResult(result) {
  const lines = result.checks.map((check) => `[${check.status.toUpperCase()}] ${check.label}: ${check.message}`);
  const failed = result.checks.filter((check) => check.status === 'fail').length;
  const errored = result.checks.filter((check) => check.status === 'error').length;
  const skipped = result.checks.filter((check) => check.status === 'skip').length;
  lines.push(
    `preflight: ${result.ok ? 'pass' : 'fail'} (${result.package ?? '(unknown package)'}@${result.release?.version ?? '(unknown version)'}, dist-tag ${result.release?.distTag ?? '(none)'}; ${failed} failed, ${errored} environment, ${skipped} skipped; exit ${result.exitCode})`,
  );
  return `${lines.join('\n')}\n`;
}

/**
 * Run the CLI. dependencies is injected by tests (git/docs/tests/pack/verify/
 * npm runner seams). Candidate mode is always used here; publish calls
 * runPreflight with mode "existing" directly for resume checks.
 */
export async function main(
  argv = process.argv.slice(2),
  io = { stdout: process.stdout, stderr: process.stderr },
  dependencies = {},
) {
  let options;
  try {
    options = parseCli(argv);
  } catch (error) {
    io.stderr.write(`preflight: ${error.message}\n${USAGE}\n`);
    return 2;
  }
  if (options.help) {
    io.stdout.write(`${USAGE}\n`);
    return 0;
  }
  try {
    const root = options.root === undefined ? repoRoot : resolve(options.root);
    const request = { ...dependencies, root };
    if (options.version !== undefined) request.version = options.version;
    if (options.tag !== undefined) request.tag = options.tag;
    if (options.distTag !== undefined) request.distTag = options.distTag;
    if (options.skipTests) request.skipTests = true;
    const result = await runPreflight(request);
    if (options.json) {
      io.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      io.stdout.write(formatResult(result));
    }
    return result.exitCode;
  } catch (error) {
    io.stderr.write(`preflight: ${redactSecrets(error?.message ?? String(error))}\n`);
    return 2;
  }
}

if (isMain(import.meta.url)) {
  process.exitCode = await main();
}
