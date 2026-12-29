// Minimal anti-tampering for gate verdicts (spec §7, approved "精简版"):
// - protected-tests: snapshot test files and test/check configs at run start; a
//   later change to a recorded file refutes the run (adding new tests is allowed).
// - tri-state verdict: verified | refuted | unverified. No canary probing.
//
// Pure Node module; no host imports so unit tests can drive it directly.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

export const VERDICTS = Object.freeze(['verified', 'refuted', 'unverified']);

const TEST_DIRS = ['test', 'tests', '__tests__', '__snapshots__', 'e2e', 'spec'];
const TEST_NAME_RE = [
  /\.test\.[^/]+$/i, /\.spec\.[^/]+$/i, /^test_.+\.py$/i, /_test\.py$/i, /_test\.go$/i,
  /_spec\.rb$/i, /Test\.java$/i, /Tests?\.(cs|kt)$/i, /\.e2e-spec\.[^/]+$/i, /\.cy\.[^/]+$/i,
];
const CONFIG_NAMES = [
  /^pytest\.ini$/i, /^conftest\.py$/i, /^tox\.ini$/i, /^jest\.config\.[^/]+$/i,
  /^vitest\.config\.[^/]+$/i, /^vitest\.workspace\.[^/]+$/i, /^vitest\.setup\.[^/]+$/i,
  /^jest\.setup\.[^/]+$/i, /^setupTests\.[^/]+$/i, /^playwright\.config\.[^/]+$/i,
  /^cypress\.config\.[^/]+$/i, /^karma\.conf\.[^/]+$/i, /^\.mocharc[^/]*$/i,
  /^tsconfig[^/]*\.json$/i, /^jsconfig[^/]*\.json$/i, /^eslint\.config\.[^/]+$/i,
  /^\.eslintrc[^/]*$/i, /^\.prettierrc[^/]*$/i, /^prettier\.config\.[^/]+$/i,
  /^\.prettierignore$/i, /^biome\.jsonc?$/i, /^ruff\.toml$/i, /^\.ruff\.toml$/i,
  /^mypy\.ini$/i, /^\.flake8$/i, /^phpunit\.xml(\.dist)?$/i, /^\.golangci\.ya?ml$/i,
  /^\.stylelintrc[^/]*$/i, /^\.rspec$/i,
];
const SKIP_DIRS = new Set(['node_modules', '.git', '.agents', 'dist', 'build', 'coverage', '.venv', 'venv', 'vendor']);

function posix(p) { return p.split(path.sep).join('/'); }

/** Decide whether one repo-relative path is a protected test or test/check config file. */
export function isProtectedFile(rel) {
  const parts = posix(rel).split('/');
  const base = parts[parts.length - 1];
  if (/\.(png|jpg|jpeg|gif|webp|pdf|lock|map)$/i.test(base)) return false;
  if (base === 'package.json' || /^package\.json$/.test(base)) return parts.length === 1 || parts.includes('tests') || parts.includes('test') ? true : false;
  if (CONFIG_NAMES.some((re) => re.test(base))) return true;
  if (TEST_NAME_RE.some((re) => re.test(base))) return true;
  if (parts.slice(0, -1).some((d) => TEST_DIRS.includes(d))) return true;
  return false;
}

/** Walk a project root and return protected files (repo-relative posix paths). */
export function scanProtectedFiles(root) {
  const out = [];
  const walk = (dir, rel) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name)) continue;
        walk(path.join(dir, e.name), rel ? `${rel}/${e.name}` : e.name);
      } else if (e.isFile()) {
        const r = rel ? `${rel}/${e.name}` : e.name;
        if (isProtectedFile(r)) out.push(r);
      }
    }
  };
  walk(root, '');
  return out.sort();
}

function hashFile(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/** Snapshot protected files as { path: sha256 }. Missing root yields an empty snapshot. */
export function snapshotProtected(root) {
  const files = {};
  if (!root || !fs.existsSync(root)) return { files, root: root || null };
  for (const rel of scanProtectedFiles(root)) {
    try { files[rel] = hashFile(path.join(root, rel)); } catch { /* unreadable file: ignore */ }
  }
  return { files, root };
}

/**
 * Compare current protected files with the snapshot taken at run start.
 * Changed or removed recorded files are violations; newly added test files are allowed.
 * @returns {{ok: boolean, violations: {path: string, kind: 'modified'|'removed'}[], added: string[]}}
 */
export function verifyProtected(root, baseline) {
  const recorded = baseline?.files || {};
  const violations = [];
  const added = [];
  if (!root || !fs.existsSync(root)) return { ok: Object.keys(recorded).length === 0, violations: Object.keys(recorded).map((p) => ({ path: p, kind: 'removed' })), added };
  const now = snapshotProtected(root).files;
  for (const [rel, hash] of Object.entries(recorded)) {
    if (!(rel in now)) violations.push({ path: rel, kind: 'removed' });
    else if (now[rel] !== hash) violations.push({ path: rel, kind: 'modified' });
  }
  for (const rel of Object.keys(now)) if (!(rel in recorded)) added.push(rel);
  return { ok: violations.length === 0, violations, added };
}

/**
 * Tri-state verdict from runtime facts (never from an agent's self-report alone).
 * - refuted: protected files changed, or at least one required gate rejected/revised
 * - verified: protected checks ok and every required gate passed with evidence
 * - unverified: no gates / no contract / incomplete evidence
 */
export function computeVerdict({ gates = [], protectedOk = true, requiredCount = 0 } = {}) {
  if (!protectedOk) return 'refuted';
  if (gates.length === 0) return 'unverified';
  if (gates.some((g) => g.verdict === 'reject' || g.verdict === 'revise')) return 'refuted';
  const passed = gates.filter((g) => g.verdict === 'pass' && Array.isArray(g.evidence) && g.evidence.length > 0);
  if (passed.length < gates.length) return 'unverified';
  if (requiredCount > 0 && passed.length < requiredCount) return 'unverified';
  return 'verified';
}
