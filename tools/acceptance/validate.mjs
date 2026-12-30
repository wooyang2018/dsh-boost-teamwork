#!/usr/bin/env node
// Integrity validator for a completed acceptance run directory.
//
// This tool validates a verdict's structure, manifest hashes and #seq citations
// against the files in <runDir>. It does NOT rerun scenario assertions and does
// not claim that the recorded checks are semantically true. Exit codes:
//   0 valid document/evidence (regardless of the stored verdict status)
//   1 invalid document/evidence (tampered, missing or inconsistent)
//   2 usage or read error (unknown arguments, missing runDir/verdict.json)
import { readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { isMain } from '../lib/entry.mjs';
import { redactText } from './lib/redact.mjs';
import { MANIFEST_FILE_NAME, verifyEvidenceManifest } from './lib/evidence.mjs';
import { validateVerdict } from './lib/verdict.mjs';

const USAGE = [
  'Usage: node tools/acceptance/validate.mjs <runDir> [--json]',
  'Validates verdict structure, manifest hashes and #seq citations; assertions are not rerun.',
].join('\n');

function issue(code, path, message) {
  return { code, path, message };
}

/**
 * Validate a run directory without rerunning assertions.
 * @param {string} runDir
 * @returns {{ok: boolean, exitCode: 0 | 1 | 2, issues: Array<{code: string, path: string, message: string}>, runDir: string | null, storedStatus: string | null, document: unknown}}
 */
export function validateRunDir(runDir) {
  if (typeof runDir !== 'string' || runDir.trim().length === 0) {
    return {
      ok: false,
      exitCode: 2,
      issues: [issue('RUN_DIR_REQUIRED', '', 'a run directory is required')],
      runDir: null,
      storedStatus: null,
      document: null,
    };
  }
  const absolute = resolve(runDir);
  let directoryStats;
  try {
    directoryStats = statSync(absolute);
  } catch {
    return {
      ok: false,
      exitCode: 2,
      issues: [issue('RUN_DIR_UNREADABLE', '', 'run directory does not exist or cannot be read')],
      runDir: absolute,
      storedStatus: null,
      document: null,
    };
  }
  if (!directoryStats.isDirectory()) {
    return {
      ok: false,
      exitCode: 2,
      issues: [issue('RUN_DIR_NOT_DIRECTORY', '', 'run path is not a directory')],
      runDir: absolute,
      storedStatus: null,
      document: null,
    };
  }

  const verdictPath = join(absolute, 'verdict.json');
  let verdictText;
  try {
    const verdictStats = statSync(verdictPath);
    if (!verdictStats.isFile()) {
      return {
        ok: false,
        exitCode: 2,
        issues: [issue('VERDICT_NOT_FILE', 'verdict.json', 'verdict.json is not a regular file')],
        runDir: absolute,
        storedStatus: null,
        document: null,
      };
    }
    verdictText = readFileSync(verdictPath, 'utf8');
  } catch {
    return {
      ok: false,
      exitCode: 2,
      issues: [issue('VERDICT_UNREADABLE', 'verdict.json', 'verdict.json is missing or cannot be read')],
      runDir: absolute,
      storedStatus: null,
      document: null,
    };
  }

  let document;
  try {
    document = JSON.parse(verdictText);
  } catch {
    return {
      ok: false,
      exitCode: 1,
      issues: [issue('VERDICT_JSON_INVALID', 'verdict.json', 'verdict.json is not valid JSON')],
      runDir: absolute,
      storedStatus: null,
      document: null,
    };
  }

  const issues = [];
  let validation;
  try {
    validation = validateVerdict(document, { runDir: absolute });
  } catch {
    validation = {
      ok: false,
      issues: [issue('VERDICT_VALIDATION_FAILED', '', 'verdict could not be validated safely')],
    };
  }
  issues.push(...validation.issues);

  // The standalone manifest written by the runner must exist and match the embedded one.
  const manifestPath = join(absolute, MANIFEST_FILE_NAME);
  let standaloneManifest = null;
  try {
    standaloneManifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch (error) {
    const invalidJson = error instanceof SyntaxError;
    issues.push(issue(
      invalidJson ? 'EVIDENCE_MANIFEST_JSON_INVALID' : 'EVIDENCE_MANIFEST_UNREADABLE',
      MANIFEST_FILE_NAME,
      'evidence-manifest.json is missing, unreadable or not valid JSON',
    ));
  }
  if (standaloneManifest !== null) {
    const embedded = document !== null && typeof document === 'object' ? document.evidence : undefined;
    if (!isDeepStrictEqual(standaloneManifest, embedded)) {
      issues.push(issue(
        'EVIDENCE_MANIFEST_MISMATCH',
        MANIFEST_FILE_NAME,
        'evidence-manifest.json does not match the manifest embedded in verdict.json',
      ));
    }
    try {
      const standaloneCheck = verifyEvidenceManifest(standaloneManifest, absolute);
      for (const entry of standaloneCheck.issues) {
        issues.push(issue(
          `STANDALONE_${entry.code}`,
          entry.path === '' ? MANIFEST_FILE_NAME : `${MANIFEST_FILE_NAME}:${entry.path}`,
          entry.message,
        ));
      }
    } catch {
      issues.push(issue('EVIDENCE_MANIFEST_UNREADABLE', MANIFEST_FILE_NAME, 'evidence-manifest.json could not be verified'));
    }
  }

  const unique = [];
  const seen = new Set();
  for (const entry of issues) {
    const key = `${entry.code}|${entry.path}|${entry.message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push({
      code: entry.code,
      path: entry.path ?? '',
      message: redactText(String(entry.message ?? '')),
    });
  }
  const ok = unique.length === 0;
  const storedStatus = document !== null && typeof document === 'object' && typeof document.verdict === 'string'
    ? document.verdict
    : null;
  return {
    ok,
    exitCode: ok ? 0 : 1,
    issues: unique,
    runDir: absolute,
    storedStatus,
    document,
  };
}

/**
 * CLI entry point. Returns 0 valid, 1 invalid, 2 usage/read error.
 */
export function main(argv = process.argv.slice(2), io = { stdout: process.stdout, stderr: process.stderr }) {
  let json = false;
  const positionals = [];
  for (const token of argv) {
    if (token === '--help' || token === '-h') {
      io.stdout.write(`${USAGE}\n`);
      return 0;
    }
    if (token === '--json') {
      json = true;
      continue;
    }
    if (token.startsWith('--')) {
      io.stderr.write(`validate: unknown argument: ${redactText(token)}\n${USAGE}\n`);
      return 2;
    }
    positionals.push(token);
  }
  if (positionals.length !== 1) {
    io.stderr.write(`validate: expected exactly one run directory\n${USAGE}\n`);
    return 2;
  }
  const result = validateRunDir(positionals[0]);
  if (json) {
    io.stdout.write(`${JSON.stringify({
      runDir: result.runDir,
      ok: result.ok,
      exitCode: result.exitCode,
      storedVerdict: result.storedStatus,
      issues: result.issues,
    }, null, 2)}\n`);
  } else if (result.ok) {
    const document = result.document;
    const tally = document.tally;
    io.stdout.write([
      `validate: OK (integrity verified; stored verdict: ${result.storedStatus}; assertions are not re-executed)`,
      `run dir: ${result.runDir}`,
      `checks: ${tally.total} total, ${tally.pass} pass, ${tally.fail} fail, ${tally['environment-invalid']} environment-invalid, ${tally.inconclusive} inconclusive`,
      `evidence: ${document.evidence.files.length} file(s) match manifest hashes and citations`,
      '',
    ].join('\n'));
  } else {
    const label = result.exitCode === 2 ? 'ERROR' : 'INVALID';
    const lines = [`validate: ${label} (${result.issues.length} issue${result.issues.length === 1 ? '' : 's'})`];
    lines.push(`run dir: ${result.runDir ?? positionals[0]}`);
    for (const entry of result.issues) {
      lines.push(`  [${entry.code}] ${entry.path || '-'}: ${entry.message}`);
    }
    io.stderr.write(`${lines.join('\n')}\n`);
  }
  return result.exitCode;
}

if (isMain(import.meta.url)) {
  process.exitCode = main();
}
