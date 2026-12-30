// Versioned acceptance verdict schema validation.
//
// A verdict is a single plain JSON object suitable for atomic writing (write a
// temp file, then rename). `validateVerdict` returns structured issues and does
// not throw for invalid documents. When `runDir` is supplied it also verifies
// evidence bytes/hashes and `#seq=N` pointers against the run directory.
import {
  EXIT_CODES,
  deriveFinalVerdict,
  isJsonSafe,
  isPlainObject,
  isResultStatus,
  validateChecks,
  validateTally,
} from './results.mjs';
import {
  validateVerdictEvidence,
  validateVerdictEvidenceStructure,
} from './evidence.mjs';

/** Version of the verdict document schema. */
export const VERDICT_SCHEMA_VERSION = 1;
/** Allowed execution layers. */
export const VERDICT_LAYERS = Object.freeze(['deterministic', 'scripted', 'real']);
/** Allowed model kinds. */
export const MODEL_KINDS = Object.freeze(['none', 'scripted', 'real']);
/** Allowed environment statuses. */
export const ENVIRONMENT_STATUSES = Object.freeze(['valid', 'environment-invalid']);

const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const GIT_COMMIT_HEX = /^[0-9a-f]{7,64}$/;

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function isIsoTimestamp(value) {
  return typeof value === 'string' && ISO_TIMESTAMP.test(value) && Number.isFinite(Date.parse(value));
}

/**
 * Validate an acceptance verdict document.
 *
 * Required shape (schemaVersion 1):
 * {
 *   schemaVersion: 1,
 *   scenario: string, runId: string,
 *   layer: 'scripted' | 'real',
 *   model: { kind: 'scripted' | 'real', name?: string, id?: string },
 *   versions: { node: string, dsh: string, plugin: string },
 *   artifact: { name: string, version: string, sha256: 64-char lowercase hex },
 *   git: { commit: 7-64 lowercase hex, branch: string, dirty: boolean },
 *   timestamps: { startedAt: ISO-8601 with timezone, finishedAt: ISO-8601 with timezone },
 *   environment: { status: 'valid' | 'environment-invalid', details?: JSON-safe, issues?: string[] },
 *   checks: [check, ...] (see results.validateCheck),
 *   tally: { total, pass, fail, 'environment-invalid', inconclusive },
 *   evidence: { version: 1, algorithm: 'sha256', files: [{ path, bytes, sha256 }, ...] },
 *   verdict: 'pass' | 'fail' | 'environment-invalid' | 'inconclusive',
 *   exitCode: 0 | 1 | 2 | 3 (must match verdict)
 * }
 *
 * The declared verdict must equal the derived verdict (fail > environment-invalid
 * > inconclusive > pass; pass requires every check to pass), the tally must match
 * the checks, exitCode must match the verdict, every check citation must be
 * listed in the manifest, and a pass verdict is refused when any evidence issue
 * exists. Without `runDir`, evidence validation is structural only (manifest
 * shape, path syntax, duplicates, citation syntax and membership). With
 * `runDir`, files, byte lengths, SHA-256 hashes and event sequences are verified.
 *
 * @param {unknown} document
 * @param {{runDir?: string}} [options]
 * @returns {{ok: boolean, issues: Array<{code: string, path: string, message: string}>}}
 */
export function validateVerdict(document, options = {}) {
  const issues = [];
  const add = (code, path, message) => {
    issues.push({ code, path, message });
  };
  try {
    if (!isPlainObject(document)) {
      add('VERDICT_NOT_OBJECT', '', 'verdict must be a plain object');
      return { ok: false, issues };
    }
    if (!isJsonSafe(document)) {
      add('VERDICT_NOT_JSON_SAFE', '', 'verdict must be a plain JSON object (no cycles, undefined, non-finite numbers or class instances)');
    }
    if (document.schemaVersion !== VERDICT_SCHEMA_VERSION) {
      add('VERDICT_SCHEMA_VERSION_UNSUPPORTED', 'schemaVersion', `schemaVersion must be ${VERDICT_SCHEMA_VERSION}`);
    }
    if (!isNonEmptyString(document.scenario)) {
      add('VERDICT_SCENARIO_INVALID', 'scenario', 'scenario must be a non-empty string');
    }
    if (!isNonEmptyString(document.runId)) {
      add('VERDICT_RUN_ID_INVALID', 'runId', 'runId must be a non-empty string');
    }
    if (!VERDICT_LAYERS.includes(document.layer)) {
      add('VERDICT_LAYER_INVALID', 'layer', 'layer must be scripted or real');
    }
    if (!isPlainObject(document.model)) {
      add('VERDICT_MODEL_INVALID', 'model', 'model must be a plain object');
    } else {
      if (!MODEL_KINDS.includes(document.model.kind)) {
          add('VERDICT_MODEL_KIND_INVALID', 'model.kind', 'model.kind must be none, scripted, or real');
      }
      if (document.model.name !== undefined && !isNonEmptyString(document.model.name)) {
        add('VERDICT_MODEL_NAME_INVALID', 'model.name', 'model.name must be a non-empty string when present');
      }
      if (document.model.id !== undefined && !isNonEmptyString(document.model.id)) {
        add('VERDICT_MODEL_ID_INVALID', 'model.id', 'model.id must be a non-empty string when present');
      }
    }
    if (!isPlainObject(document.versions)) {
      add('VERSIONS_INVALID', 'versions', 'versions must be a plain object');
    } else {
      for (const key of ['node', 'dsh', 'plugin']) {
        if (!isNonEmptyString(document.versions[key])) {
          add(`VERSIONS_${key.toUpperCase()}_INVALID`, `versions.${key}`, `versions.${key} must be a non-empty string`);
        }
      }
    }
    if (!isPlainObject(document.artifact)) {
      add('ARTIFACT_INVALID', 'artifact', 'artifact must be a plain object');
    } else {
      if (!isNonEmptyString(document.artifact.name)) {
        add('ARTIFACT_NAME_INVALID', 'artifact.name', 'artifact.name must be a non-empty string');
      }
      if (!isNonEmptyString(document.artifact.version)) {
        add('ARTIFACT_VERSION_INVALID', 'artifact.version', 'artifact.version must be a non-empty string');
      }
      if (typeof document.artifact.sha256 !== 'string' || !SHA256_HEX.test(document.artifact.sha256)) {
        add('ARTIFACT_SHA256_INVALID', 'artifact.sha256', 'artifact.sha256 must be 64 lowercase hex characters');
      }
    }
    if (!isPlainObject(document.git)) {
      add('GIT_INVALID', 'git', 'git must be a plain object');
    } else {
      if (typeof document.git.commit !== 'string' || !GIT_COMMIT_HEX.test(document.git.commit)) {
        add('GIT_COMMIT_INVALID', 'git.commit', 'git.commit must be a lowercase hex object id of 7-64 characters');
      }
      if (!isNonEmptyString(document.git.branch)) {
        add('GIT_BRANCH_INVALID', 'git.branch', 'git.branch must be a non-empty string');
      }
      if (typeof document.git.dirty !== 'boolean') {
        add('GIT_DIRTY_INVALID', 'git.dirty', 'git.dirty must be a boolean');
      }
    }
    if (!isPlainObject(document.timestamps)) {
      add('TIMESTAMPS_INVALID', 'timestamps', 'timestamps must be a plain object');
    } else {
      const startedValid = isIsoTimestamp(document.timestamps.startedAt);
      const finishedValid = isIsoTimestamp(document.timestamps.finishedAt);
      if (!startedValid) {
        add('TIMESTAMPS_STARTED_INVALID', 'timestamps.startedAt', 'timestamps.startedAt must be an ISO 8601 timestamp with a timezone');
      }
      if (!finishedValid) {
        add('TIMESTAMPS_FINISHED_INVALID', 'timestamps.finishedAt', 'timestamps.finishedAt must be an ISO 8601 timestamp with a timezone');
      }
      if (startedValid && finishedValid && Date.parse(document.timestamps.finishedAt) < Date.parse(document.timestamps.startedAt)) {
        add('TIMESTAMPS_ORDER_INVALID', 'timestamps.finishedAt', 'timestamps.finishedAt must not be earlier than timestamps.startedAt');
      }
    }
    let environmentStatus = null;
    if (!isPlainObject(document.environment)) {
      add('ENVIRONMENT_INVALID', 'environment', 'environment must be a plain object');
    } else {
      if (!ENVIRONMENT_STATUSES.includes(document.environment.status)) {
        add('ENVIRONMENT_STATUS_INVALID', 'environment.status', 'environment.status must be valid or environment-invalid');
      } else {
        environmentStatus = document.environment.status;
      }
      if (document.environment.details !== undefined && !isJsonSafe(document.environment.details)) {
        add('ENVIRONMENT_DETAILS_NOT_JSON_SAFE', 'environment.details', 'environment.details must be JSON-safe when present');
      }
      if (document.environment.issues !== undefined) {
        const envIssues = document.environment.issues;
        if (!Array.isArray(envIssues) || envIssues.some((entry) => !isNonEmptyString(entry))) {
          add('ENVIRONMENT_ISSUES_INVALID', 'environment.issues', 'environment.issues must be an array of non-empty strings when present');
        }
      }
    }
    const checksUsable = Array.isArray(document.checks);
    if (checksUsable) {
      issues.push(...validateChecks(document.checks, 'checks'));
    } else {
      add('CHECKS_NOT_ARRAY', 'checks', 'checks must be an array');
    }
    if (checksUsable) {
      issues.push(...validateTally(document.checks, document.tally, 'tally'));
    }
    const evidenceResult = options?.runDir === undefined
      ? validateVerdictEvidenceStructure(document)
      : validateVerdictEvidence(document, options.runDir);
    issues.push(...evidenceResult.issues);
    const verdict = document.verdict;
    const verdictValid = isResultStatus(verdict);
    if (!verdictValid) {
      add('VERDICT_STATUS_INVALID', 'verdict', 'verdict must be pass, fail, environment-invalid or inconclusive');
    }
    const exitCode = document.exitCode;
    if (!Number.isInteger(exitCode) || !Object.values(EXIT_CODES).includes(exitCode)) {
      add('EXIT_CODE_INVALID', 'exitCode', 'exitCode must be one of 0, 1, 2 or 3');
    } else if (verdictValid && exitCode !== EXIT_CODES[verdict]) {
      add('EXIT_CODE_MISMATCH', 'exitCode', `exitCode must be ${EXIT_CODES[verdict]} for verdict ${verdict}`);
    }
    const statusesUsable = checksUsable && document.checks.every((check) => isPlainObject(check) && isResultStatus(check.status));
    if (verdictValid && statusesUsable) {
      const expected = deriveFinalVerdict(document.checks, {
        environmentInvalid: environmentStatus === 'environment-invalid',
      });
      if (expected !== verdict) {
        add('VERDICT_MISMATCH', 'verdict', `verdict must be ${expected} for the recorded checks and environment`);
      }
      if (verdict === 'pass') {
        if (!document.checks.every((check) => check.status === 'pass' && check.threw !== true)) {
          add('PASS_WITH_NON_PASSING_CHECKS', 'verdict', 'pass requires every check to pass and none to record a thrown scenario');
        }
        if (environmentStatus === 'environment-invalid') {
          add('PASS_WITH_INVALID_ENVIRONMENT', 'verdict', 'pass is not allowed when the environment is invalid');
        }
        if (!evidenceResult.ok) {
          add('PASS_WITH_INVALID_EVIDENCE', 'verdict', 'pass requires valid, consistent evidence');
        }
      }
    }
  } catch {
    add('VERDICT_VALIDATION_FAILED', '', 'verdict could not be validated safely');
  }
  return { ok: issues.length === 0, issues };
}
