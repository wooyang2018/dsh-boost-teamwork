#!/usr/bin/env node
// Extract the GitHub Release notes for one exact version from CHANGELOG.md.
// Shared by preflight and workflow tests. The section must be headed exactly
// `## <version>`, be the topmost release section, have no Unreleased heading
// above it, and contain non-whitespace Markdown.
//
// Exit codes:
//   0 valid nonempty topmost release section printed to stdout
//   1 version section missing, not topmost, below Unreleased, or empty
//   2 invocation error, unreadable CHANGELOG.md, or invalid version argument
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { isMain } from '../lib/entry.mjs';
import { repoRoot } from '../lib/paths.mjs';
import { redactSecrets } from './diagnostics.mjs';
import { isValidVersion, parseSemver } from './semver.mjs';

export const EXIT_CODES = Object.freeze({
  ok: 0,
  section: 1,
  invocation: 2,
});

export const USAGE = [
  'Usage: node tools/release/release-notes.mjs --version <X.Y.Z> [--root <dir>]',
  '  --version <X.Y.Z>  exact version heading to extract from CHANGELOG.md',
  '  --root <dir>       repository root (default: this checkout)',
  '  --help, -h         show this help',
  '',
  'Exit codes: 0 valid topmost release section, 1 missing/not-topmost/empty section,',
  '2 invocation or CHANGELOG read failure.',
].join('\n');

const LEVEL_TWO_HEADING = /^##[ \t]+(.*?)[ \t]*$/;

function failure(code, message, extra = {}) {
  return { ok: false, code, message, ...extra };
}

/**
 * Parse level-two sections of a changelog. Returns
 * { ok, sections: [{ title, version, isRelease, isUnreleased, startLine,
 *   endLine, body }] }. `body` runs from the line after the heading up to the
 * next level-two heading (or EOF) and is trimmed. Non-`##` headings stay
 * inside the body.
 */
export function parseChangelog(markdown) {
  if (typeof markdown !== 'string') {
    return { ok: false, code: 'changelog-invalid', message: 'changelog content must be text', sections: [] };
  }
  const lines = markdown.split(/\r?\n/);
  const headings = [];
  for (let index = 0; index < lines.length; index += 1) {
    const match = LEVEL_TWO_HEADING.exec(lines[index]);
    if (match !== null) headings.push({ index, title: match[1] });
  }
  const sections = headings.map((heading, position) => {
    const nextIndex = position + 1 < headings.length ? headings[position + 1].index : lines.length;
    const body = lines.slice(heading.index + 1, nextIndex).join('\n').trim();
    const parsed = parseSemver(heading.title);
    return {
      title: heading.title,
      version: parsed === null ? null : heading.title,
      isRelease: parsed !== null,
      isUnreleased: /^\[?unreleased\]?$/i.test(heading.title),
      startLine: heading.index + 1,
      endLine: nextIndex,
      body,
    };
  });
  return { ok: true, sections };
}

/**
 * Extract the release notes section for `version`. Returns
 * { ok: true, code: 'ok', version, body } or
 * { ok: false, code, message, version }. Failure codes:
 * version-invalid, changelog-invalid, section-missing, section-duplicate,
 * unreleased-above, not-topmost, section-empty.
 */
export function extractReleaseSection(markdown, version) {
  if (typeof version !== 'string' || !isValidVersion(version)) {
    return failure('version-invalid', `release version ${JSON.stringify(version)} must be a plain SemVer version`);
  }
  const parsed = parseChangelog(markdown);
  if (!parsed.ok) return failure(parsed.code, parsed.message, { version });
  const matches = parsed.sections.filter((section) => section.title === version);
  if (matches.length === 0) {
    return failure('section-missing', `CHANGELOG.md has no level-two section headed exactly "## ${version}"`, { version });
  }
  if (matches.length > 1) {
    return failure('section-duplicate', `CHANGELOG.md contains ${matches.length} sections headed exactly "## ${version}"`, { version });
  }
  const target = matches[0];
  for (const section of parsed.sections) {
    if (section === target) break;
    if (section.isUnreleased) {
      return failure('unreleased-above', `CHANGELOG.md has "## ${section.title}" above "## ${version}"; release notes must be the topmost release section`, { version });
    }
    if (section.isRelease) {
      return failure('not-topmost', `CHANGELOG.md has release section "## ${section.title}" above "## ${version}"; ${version} is not the topmost release`, { version });
    }
  }
  if (target.body === '') {
    return failure('section-empty', `CHANGELOG.md section "## ${version}" is empty`, { version });
  }
  return { ok: true, code: 'ok', version, body: target.body, heading: `## ${version}` };
}

/**
 * Read CHANGELOG.md under root and extract the section. Read failures map to
 * invocation/read exit code 2; invalid or missing sections map to 1.
 */
export function readReleaseNotes({ root = repoRoot, version, readFile } = {}) {
  const resolvedRoot = resolve(root);
  const read = readFile ?? ((filePath) => readFileSync(filePath, 'utf8'));
  let markdown;
  try {
    markdown = read(join(resolvedRoot, 'CHANGELOG.md'));
  } catch (error) {
    return {
      ...failure('changelog-unreadable', `unable to read CHANGELOG.md: ${error?.message ?? String(error)}`, { version }),
      exitCode: EXIT_CODES.invocation,
    };
  }
  const result = extractReleaseSection(markdown, version);
  return { ...result, exitCode: result.ok ? EXIT_CODES.ok : EXIT_CODES.section };
}

class CliUsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CliUsageError';
  }
}

function parseCli(argv) {
  const options = { help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === '--help' || token === '-h') {
      options.help = true;
      continue;
    }
    if (!token.startsWith('--')) throw new CliUsageError(`unknown argument: ${token}`);
    const equals = token.indexOf('=');
    const name = equals === -1 ? token.slice(2) : token.slice(2, equals);
    if (name !== 'version' && name !== 'root') throw new CliUsageError(`unknown argument: ${token}`);
    let value;
    if (equals !== -1) {
      value = token.slice(equals + 1);
    } else {
      value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) throw new CliUsageError(`--${name} requires a value`);
      index += 1;
    }
    if (value === '') throw new CliUsageError(`--${name} requires a value`);
    if (options[name] !== undefined) throw new CliUsageError(`--${name} may only be given once`);
    options[name] = value;
  }
  return options;
}

/**
 * CLI entry point. `dependencies` may inject { readFile } for tests.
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
    io.stderr.write(`release-notes: ${error.message}\n${USAGE}\n`);
    return EXIT_CODES.invocation;
  }
  if (options.help) {
    io.stdout.write(`${USAGE}\n`);
    return EXIT_CODES.ok;
  }
  if (options.version === undefined) {
    io.stderr.write(`release-notes: --version is required\n${USAGE}\n`);
    return EXIT_CODES.invocation;
  }
  if (!isValidVersion(options.version)) {
    io.stderr.write(`release-notes: --version must be a plain SemVer version such as 0.1.1\n`);
    return EXIT_CODES.invocation;
  }
  const root = options.root === undefined ? repoRoot : resolve(options.root);
  const result = readReleaseNotes({ root, version: options.version, readFile: dependencies.readFile });
  if (!result.ok) {
    io.stderr.write(`release-notes: ${redactSecrets(result.message, dependencies.secrets ?? [])}\n`);
    return result.exitCode;
  }
  io.stdout.write(`${result.body}\n`);
  return EXIT_CODES.ok;
}

if (isMain(import.meta.url)) {
  process.exitCode = await main();
}
