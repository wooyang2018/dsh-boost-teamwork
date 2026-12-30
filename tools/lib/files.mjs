// Fail-closed whitelist and defense-in-depth rules for release pack contents
// (dev-only; not shipped with the plugin).
import { lstatSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Root metadata files that npm/pnpm always include in a package tarball.
 * README* and LICENSE* or LICENCE* are matched case-insensitively at the package
 * root only. Keep this list narrow: THIRD_PARTY_NOTICES.md, screenshots.json
 * and other root files still have to be declared in package.json "files".
 */
export const ALWAYS_SHIPPED_PATTERNS = Object.freeze([
  'package.json',
  'README*',
  'LICENSE*',
  'LICENCE*',
]);

export class WhitelistError extends Error {
  constructor(code, message, pattern = null) {
    super(message);
    this.name = 'WhitelistError';
    this.code = code;
    this.pattern = pattern;
  }
}

export function isAlwaysShipped(filePath) {
  if (typeof filePath !== 'string' || filePath.includes('/')) return false;
  if (filePath === 'package.json') return true;
  if (/^readme/i.test(filePath)) return true;
  if (/^licen[cs]e/i.test(filePath)) return true;
  return false;
}

/** Return why a packed entry is denied, or null when it is not denied. */
export function deniedPathReason(entryPath) {
  const segments = entryPath.split('/');
  const lowerSegments = segments.map((segment) => segment.toLowerCase());
  const base = lowerSegments[lowerSegments.length - 1];

  if (lowerSegments[0] === 'tools') return 'the tools/ directory is never shipped';
  if (lowerSegments[0] === 'tests') return 'the tests/ directory is never shipped';
  if (lowerSegments.includes('.tmp')) return '.tmp/ directories are never shipped';
  if (lowerSegments.includes('.git')) return '.git/ metadata is never shipped';
  if (lowerSegments.includes('node_modules')) return 'node_modules/ directories are never shipped';
  if (base.endsWith('.tgz')) return 'packed tarballs (*.tgz) are never shipped';
  if (lowerSegments.includes('logs')) return 'log directories are never shipped';
  if (/\.log(?:\.[0-9]+)?$/.test(base)) return 'log files are never shipped';
  if (lowerSegments.some((segment) => ['.ssh', '.aws', '.gnupg', '.kube'].includes(segment))) {
    return 'credential directories are never shipped';
  }
  if (['.npmrc', '.netrc', '.git-credentials', '.htpasswd', '.pgpass'].includes(base)) {
    return 'credential files are never shipped';
  }
  if (/^\.env(?:$|\.|rc$)/.test(base)) {
    return 'environment files that may contain credentials are never shipped';
  }
  if (/\.(?:pem|key|p12|pfx|jks|keystore|ppk|secret|secrets|token)$/.test(base)) {
    return 'credential or key material is never shipped';
  }
  if (/^id_(?:rsa|dsa|ecdsa|ed25519)(?:\..*)?$/.test(base)) {
    return 'SSH private key files are never shipped';
  }
  if (/^(?:credentials|secrets?)(?:\.(?:json|ya?ml))?$/.test(base)) {
    return 'credential files are never shipped';
  }
  return null;
}

function unsupportedPattern(pattern, reason) {
  throw new WhitelistError(
    'unsupported-pattern',
    `Unsupported files pattern ${JSON.stringify(pattern)}: ${reason}`,
    pattern,
  );
}

function escapeRegexCharacter(character) {
  return character.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function segmentRegex(segment) {
  let source = '';
  for (const character of segment) {
    source += character === '*' ? '[^/]*' : escapeRegexCharacter(character);
  }
  return new RegExp(`^${source}$`);
}

/**
 * Parse package.json "files" patterns. Only literal path segments and "*"
 * wildcards inside a segment are supported. Throws WhitelistError on syntax
 * that could otherwise be misinterpreted.
 */
export function parseFilesWhitelist(patterns) {
  if (!Array.isArray(patterns)) {
    throw new WhitelistError('invalid-whitelist', 'package.json "files" must be an array of patterns');
  }
  return patterns.map((pattern, index) => {
    if (typeof pattern !== 'string') {
      throw new WhitelistError('invalid-whitelist', `package.json "files"[${index}] must be a string`);
    }
    if (pattern === '') unsupportedPattern(pattern, 'pattern is empty');
    if (pattern !== pattern.trim()) unsupportedPattern(pattern, 'leading or trailing whitespace is not supported');
    if (/[\u0000-\u001f\u007f]/.test(pattern)) unsupportedPattern(pattern, 'control characters are not supported');
    if (pattern.includes('\\')) unsupportedPattern(pattern, 'backslashes are not supported; use POSIX "/" separators');
    if (pattern.startsWith('/')) unsupportedPattern(pattern, 'absolute patterns are not supported');
    if (/^[A-Za-z]:/.test(pattern)) unsupportedPattern(pattern, 'drive-letter paths are not supported');
    if (pattern.endsWith('/')) unsupportedPattern(pattern, 'trailing slashes are not supported; declare directories without a trailing slash');
    if (pattern.includes('//')) unsupportedPattern(pattern, 'empty path segments are not supported');
    if (pattern.includes('**')) unsupportedPattern(pattern, 'recursive "**" wildcards are not supported');
    for (const character of ['?', '[', ']', '{', '}', '(', ')', '!']) {
      if (pattern.includes(character)) {
        unsupportedPattern(pattern, `glob syntax ${JSON.stringify(character)} is not supported`);
      }
    }
    const rawSegments = pattern.split('/');
    if (rawSegments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
      unsupportedPattern(pattern, 'empty, "." and ".." segments are not supported');
    }
    const segments = rawSegments.map((segment) => ({
      value: segment,
      wildcard: segment.includes('*'),
      regex: segment.includes('*') ? segmentRegex(segment) : null,
    }));
    return {
      pattern,
      segments,
      hasWildcard: segments.some((segment) => segment.wildcard),
    };
  });
}

function compareText(left, right) {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function declarationMatchesEntry(declaration, kind, entryPath) {
  if (!declaration.hasWildcard) {
    if (entryPath === declaration.pattern) return true;
    return kind === 'directory' && entryPath.startsWith(`${declaration.pattern}/`);
  }
  const parts = entryPath.split('/');
  if (parts.length !== declaration.segments.length) return false;
  return declaration.segments.every((segment, index) => {
    return segment.wildcard ? segment.regex.test(parts[index]) : segment.value === parts[index];
  });
}

function declarationAllowsFile(declaration, kind, filePath) {
  if (!declaration.hasWildcard) {
    if (kind === 'directory') return filePath.startsWith(`${declaration.pattern}/`);
    return filePath === declaration.pattern;
  }
  return declarationMatchesEntry(declaration, 'file', filePath);
}

function declarationCoversDirectory(declaration, kind, directoryPath) {
  if (!declaration.hasWildcard) {
    if (kind !== 'directory') return false;
    return directoryPath === declaration.pattern || directoryPath.startsWith(`${declaration.pattern}/`);
  }
  return declarationMatchesEntry(declaration, 'directory', directoryPath);
}

function declarationAncestors(declaration) {
  const ancestors = [];
  if (!declaration.hasWildcard) {
    const parts = declaration.pattern.split('/');
    for (let index = 1; index < parts.length; index += 1) {
      ancestors.push(parts.slice(0, index).join('/'));
    }
    return ancestors;
  }
  const staticParts = [];
  for (const segment of declaration.segments) {
    if (segment.wildcard) break;
    staticParts.push(segment.value);
  }
  for (let index = 1; index <= staticParts.length; index += 1) {
    ancestors.push(staticParts.slice(0, index).join('/'));
  }
  return ancestors;
}

function declarationKind(declaration, files, directories, root) {
  if (declaration.hasWildcard) return 'pattern';
  if (root) {
    try {
      const stats = lstatSync(join(root, ...declaration.segments.map((segment) => segment.value)));
      return stats.isDirectory() ? 'directory' : 'file';
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return 'file';
      throw error;
    }
  }
  // Without a source tree, infer literal directory declarations from the
  // archive: an exact file declaration stays a file and does not absorb a
  // sibling directory with the same name.
  if (files.some((file) => file.path === declaration.pattern)) return 'file';
  const hasNested = files.some((file) => file.path.startsWith(`${declaration.pattern}/`))
    || directories.some((directory) => directory === declaration.pattern || directory.startsWith(`${declaration.pattern}/`));
  return hasNested ? 'directory' : 'file';
}

/**
 * Verify already-inspected files and directories against parsed declarations.
 * `root` lets literal declarations use the repository's actual file/directory
 * type; without it, the archive shape is used as a fallback.
 */
export function verifyFileList({ files = [], directories = [], declarations = [], root = null } = {}) {
  const violations = [];
  const sortedFiles = [...files].sort((left, right) => compareText(left.path, right.path));
  const sortedDirectories = [...directories].sort(compareText);
  const allEntries = [
    ...files.map((file) => file.path),
    ...directories,
  ];
  const evaluated = declarations.map((declaration) => {
    const kind = declarationKind(declaration, files, directories, root);
    const matches = allEntries
      .filter((entryPath) => declarationMatchesEntry(declaration, kind, entryPath))
      .length;
    return { declaration, kind, matches };
  });

  const allowedFiles = new Set();
  for (const file of sortedFiles) {
    const denied = deniedPathReason(file.path);
    if (denied !== null) {
      violations.push({
        code: 'denied-path',
        path: file.path,
        message: `path is denied by defense-in-depth rules: ${denied}`,
      });
      continue;
    }
    const allowed = isAlwaysShipped(file.path)
      || evaluated.some((entry) => declarationAllowsFile(entry.declaration, entry.kind, file.path));
    if (!allowed) {
      violations.push({
        code: 'unexpected-file',
        path: file.path,
        message: 'file is not allowed by the package.json files whitelist or always-shipped metadata exceptions',
      });
      continue;
    }
    allowedFiles.add(file.path);
  }

  const declarationDirectories = new Set();
  for (const entry of evaluated) {
    for (const ancestor of declarationAncestors(entry.declaration)) declarationDirectories.add(ancestor);
  }
  for (const directory of sortedDirectories) {
    const denied = deniedPathReason(directory);
    if (denied !== null) {
      violations.push({
        code: 'denied-path',
        path: directory,
        message: `directory is denied by defense-in-depth rules: ${denied}`,
      });
      continue;
    }
    const allowed = [...allowedFiles].some((filePath) => filePath.startsWith(`${directory}/`))
      || evaluated.some((entry) => declarationCoversDirectory(entry.declaration, entry.kind, directory))
      || declarationDirectories.has(directory);
    if (!allowed) {
      violations.push({
        code: 'unexpected-directory',
        path: directory,
        message: 'directory is not implied by an allowed file or a files declaration',
      });
    }
  }

  for (const entry of evaluated) {
    if (entry.matches === 0) {
      violations.push({
        code: 'unmatched-declaration',
        path: entry.declaration.pattern,
        message: 'files declaration matches no packed entry',
      });
    }
  }

  return {
    violations,
    declarations: evaluated.map((entry) => ({
      pattern: entry.declaration.pattern,
      matches: entry.matches,
    })),
  };
}
