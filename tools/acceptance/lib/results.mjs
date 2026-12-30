// Dependency-free result classification for the acceptance core.
// Pure module: no file-system, network, process or console access.

/** Allowed final/check statuses, in severity order from least to most severe. */
export const RESULT_STATUSES = Object.freeze(['pass', 'fail', 'environment-invalid', 'inconclusive']);

/**
 * Process exit codes shared by the runner and the verdict document.
 * `environment-invalid` is a setup problem (the scenario did not run);
 * `inconclusive` means the run completed without proving or disproving the claim.
 */
export const EXIT_CODES = Object.freeze({
  pass: 0,
  fail: 1,
  'environment-invalid': 2,
  inconclusive: 3,
});

/** Required fields of a tally object. Status names are used verbatim as keys. */
export const TALLY_KEYS = Object.freeze(['total', 'pass', 'fail', 'environment-invalid', 'inconclusive']);

const MAX_JSON_DEPTH = 100;

/** Structured validation failure, carrying machine-readable issues. */
export class AcceptanceValidationError extends Error {
  constructor(message, issues = []) {
    super(message);
    this.name = 'AcceptanceValidationError';
    this.issues = issues;
  }
}

function issue(code, path, message) {
  return { code, path, message };
}

/** Whether a value is a plain JSON-style object (Object.prototype or null prototype). */
export function isPlainObject(value) {
  if (value === null || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** Whether a value is one of the four acceptance result statuses. */
export function isResultStatus(value) {
  return typeof value === 'string' && RESULT_STATUSES.includes(value);
}

/**
 * Exit code for a result status.
 * @param {string} status
 * @returns {number}
 * @throws {RangeError} for an unknown status.
 */
export function exitCodeFor(status) {
  if (!isResultStatus(status)) throw new RangeError('Unknown acceptance result status');
  return EXIT_CODES[status];
}

function isJsonSafeInner(value, depth, ancestors) {
  if (depth > MAX_JSON_DEPTH) return false;
  if (value === null) return true;
  const kind = typeof value;
  if (kind === 'boolean' || kind === 'string') return true;
  if (kind === 'number') return Number.isFinite(value);
  if (kind !== 'object') return false;
  if (ancestors.has(value)) return false;
  if (Array.isArray(value)) {
    ancestors.add(value);
    try {
      for (let index = 0; index < value.length; index += 1) {
        if (!Object.hasOwn(value, index)) return false;
        if (!isJsonSafeInner(value[index], depth + 1, ancestors)) return false;
      }
      return true;
    } finally {
      ancestors.delete(value);
    }
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  ancestors.add(value);
  try {
    for (const key of Object.keys(value)) {
      if (!isJsonSafeInner(value[key], depth + 1, ancestors)) return false;
    }
    return true;
  } finally {
    ancestors.delete(value);
  }
}

/**
 * Whether a value survives `JSON.stringify` without loss: null, booleans, strings,
 * finite numbers, dense arrays and plain objects, with no cycles, `undefined`,
 * functions, symbols, bigints or class instances (Date, Map, Buffer, ...).
 * Shared (non-cyclic) references are allowed. Total and never throws.
 */
export function isJsonSafe(value) {
  try {
    return isJsonSafeInner(value, 0, new Set());
  } catch {
    return false;
  }
}

/** A zeroed tally object. */
export function emptyTally() {
  return { total: 0, pass: 0, fail: 0, 'environment-invalid': 0, inconclusive: 0 };
}

/**
 * Count checks by status.
 * @param {readonly object[]} checks Checks whose status has already been validated.
 * @returns {{total: number, pass: number, fail: number, 'environment-invalid': number, inconclusive: number}}
 * @throws {TypeError} when `checks` is not an array or a check has an unknown status.
 */
export function tallyChecks(checks) {
  if (!Array.isArray(checks)) throw new TypeError('checks must be an array');
  const tally = emptyTally();
  for (const check of checks) {
    if (!isPlainObject(check) || !isResultStatus(check.status)) {
      throw new TypeError('check has an invalid status');
    }
    tally[check.status] += 1;
    tally.total += 1;
  }
  return tally;
}

/**
 * Validate one recorded check.
 *
 * A check is `{ id, status, expected, actual, evidence, title?, threw?, error?, durationMs? }`.
 * - `id` is a non-empty, whitespace-free stable identifier, unique within a verdict.
 * - `expected` and `actual` are required own properties holding JSON-safe values.
 * - `evidence` is an array of citation strings (their syntax and existence are
 *   validated by evidence/verdict modules).
 * - A `pass` check must cite at least one evidence artifact.
 * - A check with `threw: true` records an unexpected thrown scenario. It must have
 *   `status: 'fail'` and a non-empty, already-redacted `error` string. It can never pass.
 *
 * @returns {Array<{code: string, path: string, message: string}>}
 */
export function validateCheck(check, path = 'check') {
  const issues = [];
  if (!isPlainObject(check)) {
    issues.push(issue('CHECK_NOT_OBJECT', path, 'check must be a plain object'));
    return issues;
  }
  if (typeof check.id !== 'string' || check.id.length === 0) {
    issues.push(issue('CHECK_ID_INVALID', `${path}.id`, 'check id must be a non-empty string'));
  } else if (check.id !== check.id.trim() || /\s/.test(check.id)) {
    issues.push(issue('CHECK_ID_INVALID', `${path}.id`, 'check id must be stable and must not contain whitespace'));
  }
  if (!isResultStatus(check.status)) {
    issues.push(issue('CHECK_STATUS_INVALID', `${path}.status`, 'check status must be pass, fail, environment-invalid or inconclusive'));
  }
  for (const field of ['expected', 'actual']) {
    const fieldPath = `${path}.${field}`;
    if (!Object.hasOwn(check, field)) {
      issues.push(issue(`CHECK_${field.toUpperCase()}_MISSING`, fieldPath, `check must record ${field}`));
    } else if (!isJsonSafe(check[field])) {
      issues.push(issue(`CHECK_${field.toUpperCase()}_NOT_JSON_SAFE`, fieldPath, `check ${field} must be JSON-safe`));
    }
  }
  if (!Array.isArray(check.evidence)) {
    issues.push(issue('CHECK_EVIDENCE_NOT_ARRAY', `${path}.evidence`, 'check evidence must be an array of citations'));
  } else {
    for (let index = 0; index < check.evidence.length; index += 1) {
      const citation = check.evidence[index];
      if (typeof citation !== 'string' || citation.length === 0) {
        issues.push(issue('CHECK_EVIDENCE_INVALID', `${path}.evidence[${index}]`, 'evidence citations must be non-empty strings'));
      }
    }
    if (check.status === 'pass' && check.evidence.length === 0) {
      issues.push(issue('CHECK_PASS_WITHOUT_EVIDENCE', `${path}.evidence`, 'a pass check must cite at least one evidence artifact'));
    }
  }
  if (check.threw !== undefined && typeof check.threw !== 'boolean') {
    issues.push(issue('CHECK_THREW_INVALID', `${path}.threw`, 'check threw flag must be a boolean'));
  }
  if (check.threw === true) {
    if (check.status !== 'fail') {
      issues.push(issue('CHECK_THROWN_MUST_FAIL', `${path}.status`, 'a check that records a thrown scenario must have status fail'));
    }
    if (typeof check.error !== 'string' || check.error.trim().length === 0) {
      issues.push(issue('CHECK_THROWN_ERROR_MISSING', `${path}.error`, 'a thrown check must record a non-empty redacted error string'));
    }
  } else if (check.error !== undefined && check.error !== null) {
    issues.push(issue('CHECK_ERROR_WITHOUT_THREW', `${path}.error`, 'check error is only allowed when threw is true'));
  }
  if (check.title !== undefined && (typeof check.title !== 'string' || check.title.trim().length === 0)) {
    issues.push(issue('CHECK_TITLE_INVALID', `${path}.title`, 'check title must be a non-empty string when present'));
  }
  if (check.durationMs !== undefined) {
    if (typeof check.durationMs !== 'number' || !Number.isFinite(check.durationMs) || check.durationMs < 0) {
      issues.push(issue('CHECK_DURATION_INVALID', `${path}.durationMs`, 'check durationMs must be a non-negative finite number when present'));
    }
  }
  return issues;
}

/**
 * Validate a list of checks, including unique ids.
 * @returns {Array<{code: string, path: string, message: string}>}
 */
export function validateChecks(checks, path = 'checks') {
  const issues = [];
  if (!Array.isArray(checks)) {
    issues.push(issue('CHECKS_NOT_ARRAY', path, 'checks must be an array'));
    return issues;
  }
  const seen = new Set();
  checks.forEach((check, index) => {
    const checkPath = `${path}[${index}]`;
    issues.push(...validateCheck(check, checkPath));
    if (isPlainObject(check) && typeof check.id === 'string' && check.id.length > 0) {
      if (seen.has(check.id)) {
        issues.push(issue('CHECK_ID_DUPLICATE', `${checkPath}.id`, 'check ids must be unique within a verdict'));
      } else {
        seen.add(check.id);
      }
    }
  });
  return issues;
}

/**
 * Derive the final verdict from explicit checks and the environment status.
 *
 * Precedence: fail > environment-invalid > inconclusive > pass.
 * - Any fail check (or any check with `threw: true`) yields `fail`.
 * - An invalid environment yields `environment-invalid` unless a check already failed;
 *   environment setup is recorded explicitly by the runner, not inferred here.
 * - Otherwise any inconclusive check, or an empty checks list, yields `inconclusive`.
 * - `pass` requires at least one check and every check passing.
 *
 * The derivation is fail-closed but does not validate the full check schema; call
 * `validateChecks` (or `validateVerdict`) for the complete contract.
 *
 * @param {readonly object[]} checks
 * @param {{environmentInvalid?: boolean}} [options]
 * @returns {'pass' | 'fail' | 'environment-invalid' | 'inconclusive'}
 * @throws {TypeError} when `checks` is not an array or a check has an unknown status.
 */
export function deriveFinalVerdict(checks, options = {}) {
  if (!Array.isArray(checks)) throw new TypeError('checks must be an array');
  const { environmentInvalid = false } = options;
  if (typeof environmentInvalid !== 'boolean') throw new TypeError('environmentInvalid must be a boolean');
  let allPass = checks.length > 0;
  let hasFail = false;
  let hasEnvironmentInvalid = environmentInvalid;
  let hasInconclusive = false;
  for (const check of checks) {
    if (!isPlainObject(check) || !isResultStatus(check.status)) {
      throw new TypeError('check has an invalid status');
    }
    if (check.threw === true) {
      hasFail = true;
      allPass = false;
      continue;
    }
    if (check.status === 'pass') continue;
    allPass = false;
    if (check.status === 'fail') hasFail = true;
    else if (check.status === 'environment-invalid') hasEnvironmentInvalid = true;
    else hasInconclusive = true;
  }
  if (hasFail) return 'fail';
  if (hasEnvironmentInvalid) return 'environment-invalid';
  if (hasInconclusive || !allPass) return 'inconclusive';
  return 'pass';
}

/**
 * Validate a tally against the checks it claims to summarize.
 * Reports missing, invalid, unknown and mismatched fields without throwing.
 *
 * @param {readonly object[]} checks
 * @param {unknown} tally
 * @returns {Array<{code: string, path: string, message: string}>}
 */
export function validateTally(checks, tally, path = 'tally') {
  const issues = [];
  if (!Array.isArray(checks)) {
    issues.push(issue('TALLY_CHECKS_NOT_ARRAY', path, 'checks must be an array to validate a tally'));
    return issues;
  }
  if (!isPlainObject(tally)) {
    issues.push(issue('TALLY_NOT_OBJECT', path, 'tally must be a plain object'));
    return issues;
  }
  const expected = emptyTally();
  let comparable = true;
  for (const check of checks) {
    if (isPlainObject(check) && isResultStatus(check.status)) {
      expected[check.status] += 1;
      expected.total += 1;
    } else {
      comparable = false;
    }
  }
  let statusCounts = 0;
  let hasAllStatusCounts = true;
  for (const key of TALLY_KEYS) {
    const keyPath = `${path}.${key}`;
    if (!Object.hasOwn(tally, key)) {
      issues.push(issue('TALLY_FIELD_MISSING', keyPath, 'tally field is required'));
      if (key !== 'total') hasAllStatusCounts = false;
      continue;
    }
    const value = tally[key];
    if (!Number.isSafeInteger(value) || value < 0) {
      issues.push(issue('TALLY_FIELD_INVALID', keyPath, 'tally field must be a non-negative integer'));
      if (key !== 'total') hasAllStatusCounts = false;
      continue;
    }
    if (key !== 'total') statusCounts += value;
    if (comparable && value !== expected[key]) {
      issues.push(issue('TALLY_MISMATCH', keyPath, `tally does not match checks (expected ${expected[key]})`));
    }
  }
  for (const key of Object.keys(tally)) {
    if (!TALLY_KEYS.includes(key)) {
      issues.push(issue('TALLY_UNKNOWN_FIELD', `${path}.${key}`, 'tally contains an unknown field'));
    }
  }
  if (hasAllStatusCounts && Number.isSafeInteger(tally.total) && tally.total !== statusCounts) {
    issues.push(issue('TALLY_TOTAL_MISMATCH', `${path}.total`, `tally total must equal the sum of status counts (${statusCounts})`));
  }
  return issues;
}

/**
 * Throw `AcceptanceValidationError` when the tally is inconsistent with the checks.
 * @returns the tally when it is consistent.
 */
export function assertTallyConsistent(checks, tally) {
  const issues = validateTally(checks, tally);
  if (issues.length > 0) {
    throw new AcceptanceValidationError('Acceptance tally is inconsistent with checks', issues);
  }
  return tally;
}
