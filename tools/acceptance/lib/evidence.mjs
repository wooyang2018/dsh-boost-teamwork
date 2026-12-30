// Evidence manifest and citation validation for the acceptance core.
//
// Security scope: this module detects incomplete or drifted evidence (edited,
// truncated, missing, swapped or escaped files). It does NOT defend against a
// malicious actor who rewrites both the evidence files and the manifest hashes,
// and it cannot prove that a recorded assertion is true. Treat a verified
// manifest as consistency/drift detection only.
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { AcceptanceValidationError, isPlainObject } from './results.mjs';

/** Version of the embedded evidence manifest object. */
export const MANIFEST_VERSION = 1;
/** Hash algorithm used for manifest entries. */
export const MANIFEST_ALGORITHM = 'sha256';
/** Conventional run-relative file name for a persisted manifest copy. */
export const MANIFEST_FILE_NAME = 'evidence-manifest.json';

function issue(code, path, message) {
  return { code, path, message };
}

/** Lowercase hex SHA-256 of bytes (Buffer, Uint8Array or string). */
export function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * Validate a run-relative artifact path without touching the file system.
 *
 * Accepted: forward-slash separated path segments that stay below the run
 * directory, e.g. `events/run.jsonl` or `images/shot-1.png`.
 * Rejected: URLs and drive-qualified paths, network/absolute paths, `~` segments,
 * backslashes, `.` / `..` segments, empty segments (including trailing slashes),
 * control characters, `?`, and `:`.
 *
 * @param {unknown} relativePath
 * @returns {Array<{code: string, path?: string, message: string}>}
 */
export function validateArtifactPath(relativePath) {
  const issues = [];
  const fail = (code, message) => {
    issues.push(issue(code, undefined, message));
  };
  if (typeof relativePath !== 'string' || relativePath.length === 0) {
    fail('PATH_INVALID', 'artifact path must be a non-empty string');
    return issues;
  }
  if (/[\u0000-\u001f\u007f]/.test(relativePath)) {
    fail('PATH_INVALID', 'artifact path contains control characters');
  }
  if (relativePath.includes('\\')) {
    fail('PATH_BACKSLASH', 'artifact paths must use forward slashes');
  }
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(relativePath)) {
    fail('PATH_URL', 'URLs and drive-qualified paths are not allowed; cite a run-relative artifact path');
  } else if (relativePath.includes(':')) {
    fail('PATH_INVALID', 'colon characters are not allowed in artifact paths');
  }
  if (relativePath.startsWith('//')) {
    fail('PATH_UNC', 'network and protocol-relative paths are not allowed');
  } else if (relativePath.startsWith('/')) {
    fail('PATH_ABSOLUTE', 'absolute paths are not allowed');
  }
  if (relativePath.includes('?')) {
    fail('PATH_QUERY', 'query strings are not allowed in artifact paths');
  }
  for (const segment of relativePath.split('/')) {
    if (segment === '') {
      fail('PATH_EMPTY_SEGMENT', 'artifact paths must not contain empty segments or trailing slashes');
    } else if (segment === '.' || segment === '..') {
      fail('PATH_TRAVERSAL', 'artifact paths must not contain dot segments');
    } else if (segment.startsWith('~')) {
      fail('PATH_HOME', 'home-relative paths are not allowed');
    }
  }
  return issues;
}

/**
 * Parse an evidence citation. A citation is a run-relative artifact path with an
 * optional `#seq=N` pointer (N a non-negative integer without leading zeros).
 *
 * `#seq=N` is only accepted for `.json` / `.jsonl` event files. Whether an event
 * with that sequence actually exists is checked against the run directory by
 * `validateVerdictEvidence`. Every other fragment (JSON Pointer, query, empty,
 * extra text) is rejected.
 *
 * @param {unknown} citation
 * @returns {{ok: true, path: string, seq: number | null} | {ok: false, issues: Array<{code: string, path?: string, message: string}>}}
 */
export function parseCitation(citation) {
  if (typeof citation !== 'string' || citation.length === 0) {
    return { ok: false, issues: [issue('CITATION_INVALID', undefined, 'citation must be a non-empty string')] };
  }
  const hashIndex = citation.indexOf('#');
  const rawPath = hashIndex === -1 ? citation : citation.slice(0, hashIndex);
  const fragment = hashIndex === -1 ? null : citation.slice(hashIndex + 1);
  const pathIssues = validateArtifactPath(rawPath);
  const issues = pathIssues.map((pathIssue) => issue(pathIssue.code, undefined, pathIssue.message));
  let seq = null;
  if (fragment !== null) {
    const match = /^seq=(0|[1-9][0-9]*)$/.exec(fragment);
    if (match === null) {
      issues.push(issue('CITATION_INVALID_POINTER', undefined, 'only the #seq=N pointer form is supported (N a non-negative integer without leading zeros)'));
    } else {
      const parsed = Number(match[1]);
      if (!Number.isSafeInteger(parsed)) {
        issues.push(issue('CITATION_INVALID_POINTER', undefined, 'sequence number is out of range'));
      } else {
        seq = parsed;
        if (pathIssues.length === 0 && !/\.(?:json|jsonl)$/i.test(rawPath)) {
          issues.push(issue('CITATION_SEQ_NOT_JSON', undefined, '#seq=N citations are only allowed for .json or .jsonl event files'));
        }
      }
    }
  }
  if (issues.length > 0) return { ok: false, issues };
  return { ok: true, path: rawPath, seq };
}

// Validate the manifest shape and lexical paths. Returns the set of declared
// paths (including ones whose entry is otherwise malformed) plus entries that
// have a lexically valid path.
function validateManifestShape(manifest, basePath) {
  const issues = [];
  const paths = new Set();
  const entries = [];
  const at = (suffix) => (basePath ? `${basePath}.${suffix}` : suffix);
  if (!isPlainObject(manifest)) {
    issues.push(issue('MANIFEST_NOT_OBJECT', basePath, 'evidence manifest must be a plain object'));
    return { issues, paths, entries };
  }
  if (manifest.version !== MANIFEST_VERSION) {
    issues.push(issue('MANIFEST_VERSION_UNSUPPORTED', at('version'), `evidence manifest version must be ${MANIFEST_VERSION}`));
  }
  if (manifest.algorithm !== MANIFEST_ALGORITHM) {
    issues.push(issue('MANIFEST_ALGORITHM_UNSUPPORTED', at('algorithm'), `evidence manifest algorithm must be ${MANIFEST_ALGORITHM}`));
  }
  if (!Array.isArray(manifest.files)) {
    issues.push(issue('MANIFEST_FILES_NOT_ARRAY', at('files'), 'evidence manifest files must be an array'));
    return { issues, paths, entries };
  }
  manifest.files.forEach((entry, index) => {
    const entryPath = at(`files[${index}]`);
    if (!isPlainObject(entry)) {
      issues.push(issue('MANIFEST_ENTRY_NOT_OBJECT', entryPath, 'manifest file entry must be a plain object'));
      return;
    }
    let pathValid = false;
    if (typeof entry.path !== 'string' || entry.path.length === 0) {
      issues.push(issue('MANIFEST_ENTRY_PATH_INVALID', `${entryPath}.path`, 'manifest entry path must be a non-empty string'));
    } else {
      const pathIssues = validateArtifactPath(entry.path);
      for (const pathIssue of pathIssues) {
        issues.push(issue(`MANIFEST_${pathIssue.code}`, `${entryPath}.path`, pathIssue.message));
      }
      pathValid = pathIssues.length === 0;
    }
    if (!Number.isSafeInteger(entry.bytes) || entry.bytes < 0) {
      issues.push(issue('MANIFEST_ENTRY_BYTES_INVALID', `${entryPath}.bytes`, 'manifest entry bytes must be a non-negative integer'));
    }
    if (typeof entry.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(entry.sha256)) {
      issues.push(issue('MANIFEST_ENTRY_SHA256_INVALID', `${entryPath}.sha256`, 'manifest entry sha256 must be 64 lowercase hex characters'));
    }
    if (pathValid) {
      const duplicate = paths.has(entry.path);
      if (duplicate) {
        issues.push(issue('MANIFEST_DUPLICATE_PATH', `${entryPath}.path`, 'manifest paths must be unique'));
      } else {
        paths.add(entry.path);
      }
      entries.push({ index, path: entry.path, bytes: entry.bytes, sha256: entry.sha256, duplicate });
    }
  });
  return { issues, paths, entries };
}

// Resolve a run-relative path to a real regular file contained in the run
// directory. Symlinks (including directory junctions) are followed with
// realpath; anything resolving outside the real run directory is rejected.
function resolveContainedFile(realRunDir, relPath) {
  const candidate = join(realRunDir, ...relPath.split('/'));
  let realPath;
  try {
    realPath = realpathSync(candidate);
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
      return { ok: false, code: 'ARTIFACT_MISSING', message: 'artifact does not exist' };
    }
    return { ok: false, code: 'ARTIFACT_UNRESOLVABLE', message: 'artifact path cannot be resolved' };
  }
  const rel = relative(realRunDir, realPath);
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    return { ok: false, code: 'ARTIFACT_ESCAPE', message: 'artifact resolves outside the run directory' };
  }
  let stat;
  try {
    stat = statSync(realPath);
  } catch {
    return { ok: false, code: 'ARTIFACT_UNRESOLVABLE', message: 'artifact cannot be inspected' };
  }
  if (stat.isDirectory()) {
    return { ok: false, code: 'ARTIFACT_IS_DIRECTORY', message: 'artifact is a directory' };
  }
  if (!stat.isFile()) {
    return { ok: false, code: 'ARTIFACT_NOT_REGULAR_FILE', message: 'artifact is not a regular file' };
  }
  return { ok: true, realPath, stat };
}

function manifestCode(artifactCode) {
  switch (artifactCode) {
    case 'ARTIFACT_MISSING':
      return 'MANIFEST_FILE_MISSING';
    case 'ARTIFACT_ESCAPE':
      return 'MANIFEST_PATH_ESCAPE';
    case 'ARTIFACT_IS_DIRECTORY':
      return 'MANIFEST_ENTRY_IS_DIRECTORY';
    case 'ARTIFACT_NOT_REGULAR_FILE':
      return 'MANIFEST_ENTRY_NOT_REGULAR_FILE';
    default:
      return 'MANIFEST_FILE_UNRESOLVABLE';
  }
}

function inspectManifest(manifest, runDir, basePath = '') {
  const shape = validateManifestShape(manifest, basePath);
  const issues = [...shape.issues];
  let realRunDir = null;
  if (typeof runDir !== 'string' || runDir.length === 0) {
    issues.push(issue('RUN_DIR_INVALID', basePath, 'runDir must be a non-empty string'));
  } else {
    try {
      const resolved = realpathSync(runDir);
      if (!statSync(resolved).isDirectory()) {
        issues.push(issue('RUN_DIR_NOT_DIRECTORY', basePath, 'runDir must be a directory'));
      } else {
        realRunDir = resolved;
      }
    } catch {
      issues.push(issue('RUN_DIR_INVALID', basePath, 'runDir does not exist or cannot be resolved'));
    }
  }
  if (realRunDir !== null) {
    for (const entry of shape.entries) {
      if (entry.duplicate) continue;
      if (!Number.isSafeInteger(entry.bytes) || entry.bytes < 0) continue;
      if (typeof entry.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(entry.sha256)) continue;
      const entryPath = basePath ? `${basePath}.files[${entry.index}]` : `files[${entry.index}]`;
      const resolved = resolveContainedFile(realRunDir, entry.path);
      if (!resolved.ok) {
        issues.push(issue(manifestCode(resolved.code), entryPath, resolved.message));
        continue;
      }
      let buffer;
      try {
        buffer = readFileSync(resolved.realPath);
      } catch {
        issues.push(issue('MANIFEST_FILE_UNREADABLE', entryPath, 'manifest file cannot be read'));
        continue;
      }
      if (buffer.length !== entry.bytes) {
        issues.push(issue('MANIFEST_BYTES_MISMATCH', `${entryPath}.bytes`, `file byte length does not match the manifest (expected ${entry.bytes}, got ${buffer.length})`));
      }
      if (sha256Hex(buffer) !== entry.sha256) {
        issues.push(issue('MANIFEST_HASH_MISMATCH', `${entryPath}.sha256`, 'file SHA-256 does not match the manifest'));
      }
    }
  }
  return { issues, paths: shape.paths, realRunDir };
}

/**
 * Build an evidence manifest for explicit run-relative artifact paths.
 *
 * Reads every file, records its byte length and SHA-256, and sorts entries by
 * path for deterministic output. Manifest paths must be unique; URLs, absolute
 * paths, `~`, traversal, directories, missing files and symlinks escaping the
 * run directory throw `AcceptanceValidationError` with structured issues.
 *
 * @param {string} runDir Existing run directory.
 * @param {readonly string[]} relativePaths Run-relative artifact paths (forward slashes).
 * @returns {{version: 1, algorithm: 'sha256', files: Array<{path: string, bytes: number, sha256: string}>}}
 */
export function buildEvidenceManifest(runDir, relativePaths) {
  if (typeof runDir !== 'string' || runDir.length === 0) throw new TypeError('runDir must be a non-empty string');
  if (!Array.isArray(relativePaths)) throw new TypeError('relativePaths must be an array');
  const issues = [];
  let realRunDir = null;
  try {
    realRunDir = realpathSync(runDir);
    if (!statSync(realRunDir).isDirectory()) realRunDir = null;
  } catch {
    realRunDir = null;
  }
  if (realRunDir === null) {
    issues.push(issue('RUN_DIR_INVALID', 'runDir', 'runDir must be an existing directory'));
    throw new AcceptanceValidationError('Cannot build evidence manifest', issues);
  }
  const seen = new Set();
  const files = [];
  relativePaths.forEach((relPath, index) => {
    const base = `paths[${index}]`;
    if (typeof relPath !== 'string' || relPath.length === 0) {
      issues.push(issue('PATH_INVALID', base, 'artifact path must be a non-empty string'));
      return;
    }
    const pathIssues = validateArtifactPath(relPath);
    if (pathIssues.length > 0) {
      for (const pathIssue of pathIssues) issues.push(issue(pathIssue.code, base, pathIssue.message));
      return;
    }
    if (seen.has(relPath)) {
      issues.push(issue('MANIFEST_DUPLICATE_PATH', base, 'manifest paths must be unique'));
      return;
    }
    seen.add(relPath);
    const resolved = resolveContainedFile(realRunDir, relPath);
    if (!resolved.ok) {
      issues.push(issue(resolved.code, base, resolved.message));
      return;
    }
    let buffer;
    try {
      buffer = readFileSync(resolved.realPath);
    } catch {
      issues.push(issue('ARTIFACT_UNREADABLE', base, 'artifact cannot be read'));
      return;
    }
    files.push({ path: relPath, bytes: buffer.length, sha256: sha256Hex(buffer) });
  });
  if (issues.length > 0) throw new AcceptanceValidationError('Cannot build evidence manifest', issues);
  files.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  return { version: MANIFEST_VERSION, algorithm: MANIFEST_ALGORITHM, files };
}

/**
 * Verify a manifest against a run directory: shape, unique run-relative paths,
 * no path escapes, files exist as regular files, byte lengths and SHA-256 match.
 *
 * This detects drift only; it cannot detect an attacker who rewrites the
 * evidence and the manifest hashes together, and it does not prove assertions.
 *
 * @param {unknown} manifest
 * @param {string} runDir
 * @returns {{ok: boolean, issues: Array<{code: string, path: string, message: string}>}}
 */
export function verifyEvidenceManifest(manifest, runDir) {
  const { issues } = inspectManifest(manifest, runDir, '');
  return { ok: issues.length === 0, issues };
}

// Collect event objects from a JSON event file. `.jsonl`: one JSON event per
// line; `.json`: an array of events, an object with an `events` array, or a
// single event object. Events expose a non-negative integer `seq` field.
function readEventSeqs(realPath, relPath) {
  let text;
  try {
    text = readFileSync(realPath, 'utf8');
  } catch {
    return { ok: false, code: 'EVENT_FILE_UNREADABLE', message: 'JSON event file cannot be read' };
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const lower = relPath.toLowerCase();
  const events = [];
  if (lower.endsWith('.jsonl')) {
    const lines = text.split(/\r?\n/);
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index].trim();
      if (line.length === 0) continue;
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        return { ok: false, code: 'EVENT_FILE_INVALID_JSON', message: `JSON event file line ${index + 1} is not valid JSON` };
      }
      events.push(event);
    }
  } else {
    let document;
    try {
      document = JSON.parse(text);
    } catch {
      return { ok: false, code: 'EVENT_FILE_INVALID_JSON', message: 'JSON event file is not valid JSON' };
    }
    if (Array.isArray(document)) {
      for (const event of document) events.push(event);
    } else if (isPlainObject(document) && Array.isArray(document.events)) {
      for (const event of document.events) events.push(event);
    } else {
      events.push(document);
    }
  }
  const seqs = new Set();
  for (const event of events) {
    if (isPlainObject(event) && Number.isSafeInteger(event.seq) && event.seq >= 0) seqs.add(event.seq);
  }
  return { ok: true, seqs };
}

function collectCitationIssues(verdict, paths, realRunDir) {
  const issues = [];
  if (!Array.isArray(verdict.checks)) {
    issues.push(issue('EVIDENCE_CHECKS_NOT_ARRAY', 'checks', 'checks must be an array'));
    return issues;
  }
  verdict.checks.forEach((check, checkIndex) => {
    if (!isPlainObject(check)) {
      issues.push(issue('EVIDENCE_CHECK_NOT_OBJECT', `checks[${checkIndex}]`, 'check must be a plain object'));
      return;
    }
    if (!Array.isArray(check.evidence)) {
      issues.push(issue('EVIDENCE_REFERENCES_NOT_ARRAY', `checks[${checkIndex}].evidence`, 'check evidence must be an array'));
      return;
    }
    check.evidence.forEach((citation, index) => {
      const citationPath = `checks[${checkIndex}].evidence[${index}]`;
      const parsed = parseCitation(citation);
      if (!parsed.ok) {
        for (const citationIssue of parsed.issues) issues.push(issue(citationIssue.code, citationPath, citationIssue.message));
        return;
      }
      if (!paths.has(parsed.path)) {
        issues.push(issue('CITATION_NOT_IN_MANIFEST', citationPath, 'cited artifact is not listed in the evidence manifest'));
        return;
      }
      if (parsed.seq === null || realRunDir === null) return;
      const resolved = resolveContainedFile(realRunDir, parsed.path);
      if (!resolved.ok) {
        const code = resolved.code === 'ARTIFACT_ESCAPE'
          ? 'CITATION_PATH_ESCAPE'
          : resolved.code === 'ARTIFACT_IS_DIRECTORY' || resolved.code === 'ARTIFACT_NOT_REGULAR_FILE'
            ? 'CITATION_NOT_REGULAR_FILE'
            : 'CITATION_FILE_MISSING';
        issues.push(issue(code, citationPath, resolved.message));
        return;
      }
      const events = readEventSeqs(resolved.realPath, parsed.path);
      if (!events.ok) {
        issues.push(issue(events.code, citationPath, events.message));
        return;
      }
      if (!events.seqs.has(parsed.seq)) {
        issues.push(issue('CITATION_UNMATCHED_SEQ', citationPath, `no event with seq ${parsed.seq} exists in the cited JSON event file`));
      }
    });
  });
  return issues;
}

/**
 * Validate evidence structure without touching the file system: manifest shape
 * and unique run-relative paths, citation syntax, citation membership in the
 * manifest, and `#seq=N` only on `.json`/`.jsonl` files. Does not check that
 * files exist, that hashes match, or that event sequences exist; use
 * `validateVerdictEvidence` with a run directory for that.
 *
 * @param {unknown} verdict
 * @returns {{ok: boolean, issues: Array<{code: string, path: string, message: string}>}}
 */
export function validateVerdictEvidenceStructure(verdict) {
  if (!isPlainObject(verdict)) {
    return { ok: false, issues: [issue('EVIDENCE_VERDICT_NOT_OBJECT', 'evidence', 'verdict must be a plain object to validate evidence')] };
  }
  const shape = validateManifestShape(verdict.evidence, 'evidence');
  const issues = [...shape.issues];
  issues.push(...collectCitationIssues(verdict, shape.paths, null));
  return { ok: issues.length === 0, issues };
}

/**
 * Validate a complete verdict's evidence against a run directory:
 * - embedded manifest shape, unique paths, and no path escapes;
 * - every manifest file exists as a regular file inside the run directory with
 *   the recorded byte length and SHA-256;
 * - every check citation is syntactically valid, listed in the manifest, and
 *   any `#seq=N` pointer matches an event `seq` in the cited JSON event file.
 *
 * Issue paths are relative to the verdict document (e.g. `evidence.files[0]`,
 * `checks[1].evidence[0]`). Issue messages never echo the raw citation or path,
 * so rejected URLs carrying credentials do not leak into diagnostics.
 *
 * @param {unknown} verdict
 * @param {string} runDir
 * @returns {{ok: boolean, issues: Array<{code: string, path: string, message: string}>}}
 */
export function validateVerdictEvidence(verdict, runDir) {
  if (!isPlainObject(verdict)) {
    return { ok: false, issues: [issue('EVIDENCE_VERDICT_NOT_OBJECT', 'evidence', 'verdict must be a plain object to validate evidence')] };
  }
  const inspection = inspectManifest(verdict.evidence, runDir, 'evidence');
  const issues = [...inspection.issues];
  issues.push(...collectCitationIssues(verdict, inspection.paths, inspection.realRunDir));
  return { ok: issues.length === 0, issues };
}
