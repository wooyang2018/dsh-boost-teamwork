// Canonical path guards that keep DSH state out of the primary ~/.dsh home and .tmp escape.
// Dev-only helper; junctions, symlinks, relative segments, and Windows case variations are resolved.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { repoRoot as defaultRepoRoot } from './paths.mjs';

function exists(filePath) {
  try {
    fs.statSync(filePath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolve an absolute path, following symlinks/junctions on the nearest existing ancestor so
 * paths that do not exist yet cannot sneak under a link. Fails closed when realpath fails.
 * @param {string} input
 * @returns {string}
 */
export function canonicalPath(input) {
  if (typeof input !== 'string' || input.trim() === '') throw new TypeError('Expected a non-empty path.');
  const absolute = path.resolve(input);
  const tail = [];
  let current = absolute;
  while (!exists(current)) {
    const parent = path.dirname(current);
    if (parent === current) break;
    tail.unshift(path.basename(current));
    current = parent;
  }
  let real;
  try {
    real = fs.realpathSync.native(current);
  } catch (nativeError) {
    try {
      real = fs.realpathSync(current);
    } catch {
      throw new Error(`Cannot resolve path safely: ${input} (${nativeError.code || nativeError.message})`);
    }
  }
  return path.resolve(real, ...tail);
}

/** Normalize a resolved path for prefix comparison; Windows paths compare case-insensitively. */
export function normalizeForCompare(input, platform = process.platform) {
  let normalized = path.resolve(input);
  const root = path.parse(normalized).root;
  while (normalized.length > root.length && /[\\/]$/.test(normalized)) normalized = normalized.slice(0, -1);
  return platform === 'win32' ? normalized.toLowerCase() : normalized;
}

/** Whether candidate equals base or is a descendant of base at a path-segment boundary. */
export function isSameOrInside(candidate, base, platform = process.platform) {
  const resolvedCandidate = normalizeForCompare(candidate, platform);
  const resolvedBase = normalizeForCompare(base, platform);
  if (resolvedCandidate === resolvedBase) return true;
  const separator = platform === 'win32' ? '\\' : '/';
  const prefix = resolvedBase.endsWith(separator) ? resolvedBase : `${resolvedBase}${separator}`;
  return resolvedCandidate.startsWith(prefix);
}

/**
 * Refuse a DSH_HOME that is, is inside, or contains the primary ~/.dsh (after canonical resolution).
 * @param {string} candidate
 * @param {{ homeDir?: string, platform?: NodeJS.Platform }} [options]
 * @returns {string} canonical candidate path
 */
export function assertIsolatedHome(candidate, options = {}) {
  if (typeof candidate !== 'string' || candidate.trim() === '') {
    throw new Error('Sandbox DSH_HOME must be a non-empty path.');
  }
  const platform = options.platform ?? process.platform;
  const homeDir = options.homeDir ?? os.homedir();
  if (typeof homeDir !== 'string' || homeDir.trim() === '') throw new Error('Cannot determine the primary home directory.');
  const primary = canonicalPath(path.join(homeDir, '.dsh'));
  const resolved = canonicalPath(candidate);
  if (isSameOrInside(resolved, primary, platform)) {
    throw new Error(`Refusing DSH_HOME ${resolved}: it is the primary DSH home (${primary}) or inside it. Use a disposable directory under .tmp/.`);
  }
  if (isSameOrInside(primary, resolved, platform)) {
    throw new Error(`Refusing DSH_HOME ${resolved}: it contains the primary DSH home (${primary}). Use a disposable directory under .tmp/.`);
  }
  return resolved;
}

/**
 * Require a sandbox root to be strictly under <repo>/.tmp after canonical resolution.
 * @param {string} root
 * @param {{ repoRoot?: string, platform?: NodeJS.Platform }} [options]
 * @returns {string} canonical root path
 */
export function assertRootUnderTmp(root, options = {}) {
  const platform = options.platform ?? process.platform;
  const repoRoot = options.repoRoot ?? defaultRepoRoot;
  const tmp = canonicalPath(path.join(repoRoot, '.tmp'));
  const resolved = canonicalPath(root);
  if (!isSameOrInside(resolved, tmp, platform) || normalizeForCompare(resolved, platform) === normalizeForCompare(tmp, platform)) {
    throw new Error(`Refusing sandbox root ${resolved}: it must be a directory strictly under ${tmp}.`);
  }
  return resolved;
}
