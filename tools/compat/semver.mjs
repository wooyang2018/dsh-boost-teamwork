// Bounded SemVer comparison for `engines.dsh`.
// Supports only comparison comparators (`>=`, `<=`, `>`, `<`, `=` or a bare
// version) joined by whitespace. Any other range syntax throws RangeSyntaxError
// so the compatibility check fails closed instead of guessing.

export class SemVerError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SemVerError';
  }
}

export class RangeSyntaxError extends SemVerError {
  constructor(message) {
    super(message);
    this.name = 'RangeSyntaxError';
  }
}

const IDENTIFIER = /^[0-9A-Za-z-]+$/;
const NUMERIC = /^(?:0|[1-9][0-9]*)$/;
const VERSION = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/;

/**
 * Parse a complete SemVer 2.0.0 version (build metadata is accepted and ignored in comparisons).
 * @param {string} text Version text.
 * @returns {{ major: number, minor: number, patch: number, prerelease: Array<number | string>, build: string[] }}
 */
export function parseVersion(text) {
  if (typeof text !== 'string') throw new SemVerError(`version must be a string, received ${typeof text}`);
  const match = VERSION.exec(text.trim());
  if (!match) throw new SemVerError(`invalid semantic version: ${JSON.stringify(text)}`);
  const prerelease = [];
  if (match[4] !== undefined) {
    for (const identifier of match[4].split('.')) {
      if (!IDENTIFIER.test(identifier)) throw new SemVerError(`invalid prerelease identifier in ${JSON.stringify(text)}`);
      if (/^[0-9]+$/.test(identifier)) {
        if (!NUMERIC.test(identifier)) throw new SemVerError(`numeric prerelease identifier has a leading zero: ${JSON.stringify(text)}`);
        prerelease.push(Number(identifier));
      } else {
        prerelease.push(identifier);
      }
    }
  }
  const build = match[5] === undefined ? [] : match[5].split('.');
  if (build.some((identifier) => !IDENTIFIER.test(identifier))) {
    throw new SemVerError(`invalid build metadata in ${JSON.stringify(text)}`);
  }
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease,
    build,
  };
}

function compareIdentifiers(left, right) {
  const leftNumeric = typeof left === 'number';
  const rightNumeric = typeof right === 'number';
  if (leftNumeric && rightNumeric) return left === right ? 0 : left < right ? -1 : 1;
  if (leftNumeric) return -1;
  if (rightNumeric) return 1;
  return left === right ? 0 : left < right ? -1 : 1;
}

/**
 * Compare two parsed versions by SemVer precedence.
 * @param {ReturnType<typeof parseVersion>} left
 * @param {ReturnType<typeof parseVersion>} right
 * @returns {-1 | 0 | 1}
 */
export function compareParsed(left, right) {
  for (const key of ['major', 'minor', 'patch']) {
    if (left[key] !== right[key]) return left[key] < right[key] ? -1 : 1;
  }
  const leftPre = left.prerelease;
  const rightPre = right.prerelease;
  if (leftPre.length === 0 && rightPre.length === 0) return 0;
  if (leftPre.length === 0) return 1;
  if (rightPre.length === 0) return -1;
  const length = Math.max(leftPre.length, rightPre.length);
  for (let index = 0; index < length; index += 1) {
    if (index >= leftPre.length) return -1;
    if (index >= rightPre.length) return 1;
    const order = compareIdentifiers(leftPre[index], rightPre[index]);
    if (order !== 0) return order;
  }
  return 0;
}

/** Compare two version strings by SemVer precedence. */
export function compareVersions(left, right) {
  return compareParsed(parseVersion(left), parseVersion(right));
}

const COMPARATOR = /^(>=|<=|>|<|=)?(.+)$/;

/**
 * Parse the bounded range grammar. Throws RangeSyntaxError for everything else.
 * @param {string} range
 * @returns {Array<{ op: string, version: ReturnType<typeof parseVersion>, text: string }>}
 */
export function parseRange(range) {
  if (typeof range !== 'string') throw new RangeSyntaxError('range must be a string');
  const trimmed = range.trim();
  if (trimmed === '') throw new RangeSyntaxError('range must not be empty');
  const comparators = [];
  for (const token of trimmed.split(/\s+/)) {
    const match = COMPARATOR.exec(token);
    if (!match) throw new RangeSyntaxError(`unsupported range syntax token ${JSON.stringify(token)} in ${JSON.stringify(range)}`);
    const op = match[1] ?? '=';
    let version;
    try {
      version = parseVersion(match[2]);
    } catch (error) {
      throw new RangeSyntaxError(`unsupported range comparator ${JSON.stringify(token)} in ${JSON.stringify(range)}: ${error.message}`);
    }
    comparators.push({ op, version, text: token });
  }
  return comparators;
}

/**
 * Evaluate a bounded range against a version. Prereleases compare by SemVer precedence;
 * when includePrerelease is false the default "same tuple opt-in" rule applies.
 * @param {string} version
 * @param {string} range
 * @param {{ includePrerelease?: boolean }} [options]
 */
export function rangeSatisfies(version, range, options = {}) {
  const includePrerelease = options.includePrerelease !== false;
  const parsedVersion = parseVersion(version);
  const comparators = parseRange(range);
  if (!includePrerelease && parsedVersion.prerelease.length > 0) {
    const optedIn = comparators.some(({ version: candidate }) => candidate.prerelease.length > 0
      && candidate.major === parsedVersion.major
      && candidate.minor === parsedVersion.minor
      && candidate.patch === parsedVersion.patch);
    if (!optedIn) return false;
  }
  return comparators.every(({ op, version: bound }) => {
    const order = compareParsed(parsedVersion, bound);
    if (op === '>=') return order >= 0;
    if (op === '<=') return order <= 0;
    if (op === '>') return order > 0;
    if (op === '<') return order < 0;
    return order === 0;
  });
}
