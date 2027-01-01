// Strict SemVer, release-tag, and npm dist-tag rules for release checks.
// Pure functions only: callers decide how to read files or run commands.

// Official SemVer 2.0.0 grammar. Build metadata is accepted; prerelease numeric
// identifiers must not have leading zeroes.
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
const DIST_TAG_RE = /^[A-Za-z][A-Za-z0-9._-]*$/;

/** Parse a strict SemVer string, or return null when it is not valid. */
export function parseSemver(value) {
  if (typeof value !== 'string') return null;
  const match = SEMVER_RE.exec(value);
  if (match === null) return null;
  const prerelease = match[4] === undefined ? [] : match[4].split('.');
  return {
    raw: value,
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease,
    build: match[5] === undefined ? [] : match[5].split('.'),
    isPrerelease: prerelease.length > 0,
  };
}

/** Validate a plain release version such as "0.1.0" or "0.2.0-rc.1". */
export function isValidVersion(value) {
  return parseSemver(value) !== null;
}

const NUMERIC_IDENTIFIER = /^\d+$/;

function comparableSemver(value) {
  if (typeof value === 'string') return parseSemver(value);
  if (
    value !== null && typeof value === 'object'
    && Number.isInteger(value.major) && Number.isInteger(value.minor) && Number.isInteger(value.patch)
    && Array.isArray(value.prerelease)
  ) {
    return value;
  }
  return null;
}

function comparePrerelease(left, right) {
  if (left.length === 0 && right.length === 0) return 0;
  if (left.length === 0) return 1;
  if (right.length === 0) return -1;
  const shared = Math.min(left.length, right.length);
  for (let index = 0; index < shared; index += 1) {
    const a = left[index];
    const b = right[index];
    if (a === b) continue;
    const aNumeric = NUMERIC_IDENTIFIER.test(a);
    const bNumeric = NUMERIC_IDENTIFIER.test(b);
    if (aNumeric && bNumeric) {
      const difference = Number(a) - Number(b);
      if (difference !== 0) return difference < 0 ? -1 : 1;
      continue;
    }
    if (aNumeric !== bNumeric) return aNumeric ? -1 : 1;
    return a < b ? -1 : 1;
  }
  if (left.length === right.length) return 0;
  return left.length < right.length ? -1 : 1;
}

/**
 * Compare two SemVer versions by precedence, returning -1, 0, or 1, or null
 * when either input is not valid. Build metadata never participates in
 * ordering; prerelease identifiers follow SemVer 2.0.0 numeric/alphanumeric
 * rules. Accepts version strings or objects returned by parseSemver.
 */
export function compareSemver(left, right) {
  const a = comparableSemver(left);
  const b = comparableSemver(right);
  if (a === null || b === null) return null;
  if (a.major !== b.major) return a.major < b.major ? -1 : 1;
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1;
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1;
  return comparePrerelease(a.prerelease, b.prerelease);
}

/** The tag that corresponds to a package version. */
export function tagForVersion(version) {
  return `v${version}`;
}

/**
 * Parse an explicitly supplied release tag. Tags must be "v" followed by a
 * valid SemVer version; a bare version is not a tag.
 */
export function parseReleaseTag(tag) {
  if (typeof tag !== 'string' || !tag.startsWith('v')) return null;
  const version = tag.slice(1);
  const parsed = parseSemver(version);
  if (parsed === null) return null;
  return { tag, version, parsed };
}

/** Validate the syntax of an npm dist-tag value. */
export function isValidDistTag(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 128) return false;
  if (!DIST_TAG_RE.test(value)) return false;
  // npm rejects tags that can be interpreted as a SemVer version or range.
  if (parseReleaseTag(value) !== null) return false;
  if (parseSemver(value) !== null) return false;
  return true;
}

function distTagFailure(code, message) {
  return { label: 'release.dist-tag', code, message };
}

/**
 * Resolve and enforce the npm dist-tag policy:
 * - stable versions use "latest" (the default when --dist-tag is omitted);
 * - prerelease versions require an explicit dist-tag that is not "latest".
 * Returns { ok, distTag, failures: [{ label, code, message }] }.
 */
export function resolveDistTag({ version, distTag } = {}) {
  const parsed = parseSemver(version);
  if (parsed === null) {
    return {
      ok: false,
      distTag: null,
      failures: [distTagFailure('version-invalid', `cannot choose a dist-tag for invalid version ${JSON.stringify(version)}`)],
    };
  }
  const supplied = distTag !== undefined && distTag !== null && distTag !== '';
  if (!parsed.isPrerelease) {
    if (supplied && distTag !== 'latest') {
      return {
        ok: false,
        distTag: null,
        failures: [distTagFailure('stable-requires-latest', `stable release ${version} must use dist-tag "latest"; got ${JSON.stringify(distTag)}`)],
      };
    }
    return { ok: true, distTag: 'latest', failures: [] };
  }
  if (!supplied) {
    return {
      ok: false,
      distTag: null,
      failures: [distTagFailure('dist-tag-required', `prerelease ${version} requires an explicit dist-tag other than "latest"`)],
    };
  }
  if (!isValidDistTag(distTag)) {
    return {
      ok: false,
      distTag: null,
      failures: [distTagFailure('dist-tag-invalid', `invalid dist-tag ${JSON.stringify(distTag)} for prerelease ${version}`)],
    };
  }
  if (distTag.toLowerCase() === 'latest') {
    return {
      ok: false,
      distTag: null,
      failures: [distTagFailure('prerelease-forbids-latest', `prerelease ${version} must not use dist-tag "latest"`)],
    };
  }
  return { ok: true, distTag, failures: [] };
}
