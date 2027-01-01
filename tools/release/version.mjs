// Version identity contract for releases: package.json version, the optional
// plain version or v-prefixed tag supplied by the operator, and the VERSION
// constant embedded in src/host/index.js (which the HTTP/UI surfaces report).
import { parseReleaseTag, parseSemver, tagForVersion } from './semver.mjs';

const HOST_VERSION_RE = /^[ \t]*const[ \t]+VERSION[ \t]*=[ \t]*(['"])([^'"]*)\1[ \t]*;[ \t]*$/gm;

/** Extract every `const VERSION = '...';` declaration line from host source. */
export function extractHostVersions(source) {
  if (typeof source !== 'string') return [];
  const versions = [];
  for (const match of source.matchAll(HOST_VERSION_RE)) {
    versions.push(match[2]);
  }
  return versions;
}

function identityFailure(label, code, message) {
  return { label, code, message };
}

/** Files whose package-version references must match the candidate version. */
export const DOCUMENTED_VERSION_FILES = Object.freeze([
  'README.md',
  'README.zh.md',
  'docs/installation.md',
  'tools/install/install-desktop.ps1',
]);

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const EXACT_RELEASE_VERSION = '\\d+\\.\\d+\\.\\d+(?:-[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?';

/**
 * Extract package-bound version references from documentation or scripts.
 * Only references tied to this package name are considered: `pkg@X.Y.Z` and
 * `pkg-X.Y.Z.tgz`. Unrelated versions (for example the DSH compatibility
 * version) are ignored. Returns [{ kind: 'package'|'tarball', version, text, index }].
 */
export function extractVersionReferences(source, packageName) {
  if (typeof source !== 'string' || typeof packageName !== 'string' || packageName === '') return [];
  const name = escapeRegExp(packageName);
  const packagePattern = new RegExp(`(?<![A-Za-z0-9._-])${name}@(${EXACT_RELEASE_VERSION})`, 'g');
  const tarballPattern = new RegExp(`(?<![A-Za-z0-9._-])${name}-(${EXACT_RELEASE_VERSION})\\.tgz`, 'gi');
  const references = [];
  for (const match of source.matchAll(packagePattern)) {
    references.push({ kind: 'package', version: match[1], text: match[0], index: match.index ?? 0 });
  }
  for (const match of source.matchAll(tarballPattern)) {
    references.push({ kind: 'tarball', version: match[1], text: match[0], index: match.index ?? 0 });
  }
  references.sort((left, right) => left.index - right.index);
  return references;
}

/**
 * Verify that all package-bound version references in the supplied files
 * equal the candidate version. `files` entries are { path, source, error }.
 * Returns { ok, references, failures: [{ label, code, message, file? }] }.
 */
export function checkVersionReferences({ packageName, version, files = [] } = {}) {
  const failures = [];
  const references = [];
  if (typeof packageName !== 'string' || packageName === '') {
    failures.push(identityFailure('version.references', 'package-name-missing', 'cannot check version references without a package name'));
    return { ok: false, references, failures };
  }
  if (typeof version !== 'string' || parseSemver(version) === null) {
    failures.push(identityFailure('version.references', 'version-invalid', `cannot check version references for invalid version ${JSON.stringify(version)}`));
    return { ok: false, references, failures };
  }
  for (const file of Array.isArray(files) ? files : []) {
    const filePath = typeof file?.path === 'string' ? file.path : '(unknown file)';
    if (file?.error !== undefined && file?.error !== null) {
      failures.push(identityFailure('version.references', 'file-unreadable', `unable to read ${filePath}: ${file.error}`));
      continue;
    }
    if (typeof file?.source !== 'string') {
      failures.push(identityFailure('version.references', 'file-unreadable', `${filePath} source was not provided`));
      continue;
    }
    const found = extractVersionReferences(file.source, packageName);
    for (const reference of found) {
      references.push({ file: filePath, ...reference });
      if (reference.version !== version) {
        failures.push(identityFailure(
          'version.references',
          'version-reference-mismatch',
          `${filePath} references ${reference.text} but the candidate version is ${version}`,
        ));
      }
    }
  }
  return { ok: failures.length === 0, references, failures };
}

/**
 * Check package version, optional release version/tag, and host VERSION drift.
 * Does not choose or enforce a dist-tag (see semver.resolveDistTag).
 *
 * Inputs: { manifest, manifestError, hostSource, hostError, expectedVersion, tag }
 * Returns { ok, packageName, version, hostVersion, expectedVersion, tag,
 *           expectedTag, failures: [{ label, code, message }] }.
 */
export function checkVersionIdentity({
  manifest,
  manifestError,
  hostSource,
  hostError,
  expectedVersion,
  tag,
} = {}) {
  const failures = [];
  let packageName = null;
  let packageVersion = null;
  let manifestValid = false;

  if (manifestError !== undefined && manifestError !== null) {
    failures.push(identityFailure('version.package', 'package-unreadable', `unable to read package.json: ${manifestError}`));
  } else if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) {
    failures.push(identityFailure('version.package', 'package-invalid', 'package.json must contain a JSON object'));
  } else {
    manifestValid = true;
    if (typeof manifest.name !== 'string' || manifest.name === '') {
      failures.push(identityFailure('version.package', 'package-name-missing', 'package.json must declare a non-empty "name"'));
    } else {
      packageName = manifest.name;
    }
    if (typeof manifest.version !== 'string' || parseSemver(manifest.version) === null) {
      failures.push(identityFailure('version.package', 'version-invalid', `package.json version ${JSON.stringify(manifest.version)} is not a valid SemVer version`));
    } else {
      packageVersion = manifest.version;
    }
  }

  const hasExpectedVersion = expectedVersion !== undefined && expectedVersion !== null && expectedVersion !== '';
  let expectedVersionValid = false;
  if (hasExpectedVersion) {
    if (parseSemver(expectedVersion) === null) {
      failures.push(identityFailure('version.package', 'version-argument-invalid', `release version ${JSON.stringify(expectedVersion)} must be a plain SemVer version (X.Y.Z or X.Y.Z-prerelease)`));
    } else {
      expectedVersionValid = true;
      if (packageVersion !== null && expectedVersion !== packageVersion) {
        failures.push(identityFailure('version.package', 'version-mismatch', `release version "${expectedVersion}" does not match package.json version "${packageVersion}"`));
      }
    }
  }

  const hasTag = tag !== undefined && tag !== null && tag !== '';
  if (hasTag) {
    const parsedTag = parseReleaseTag(tag);
    if (parsedTag === null) {
      failures.push(identityFailure('version.tag', 'tag-invalid', `release tag ${JSON.stringify(tag)} must be "v" followed by a valid SemVer version`));
    } else if (packageVersion !== null && parsedTag.version !== packageVersion) {
      failures.push(identityFailure('version.tag', 'tag-mismatch', `release tag "${tag}" does not match package.json version "${tagForVersion(packageVersion)}"`));
    } else if (expectedVersionValid && parsedTag.version !== expectedVersion) {
      failures.push(identityFailure('version.tag', 'tag-mismatch', `release tag "${tag}" does not match release version "${tagForVersion(expectedVersion)}"`));
    }
  }

  let hostVersion = null;
  if (hostError !== undefined && hostError !== null) {
    failures.push(identityFailure('version.host', 'host-unreadable', `unable to read src/host/index.js: ${hostError}`));
  } else if (typeof hostSource !== 'string') {
    failures.push(identityFailure('version.host', 'host-unreadable', 'src/host/index.js source was not provided'));
  } else {
    const versions = extractHostVersions(hostSource);
    if (versions.length === 0) {
      failures.push(identityFailure('version.host', 'host-version-missing', "src/host/index.js must declare const VERSION = '<version>';"));
    } else if (versions.length > 1) {
      failures.push(identityFailure('version.host', 'host-version-ambiguous', `src/host/index.js must declare VERSION exactly once; found ${versions.length} declarations`));
    } else {
      hostVersion = versions[0];
      if (packageVersion !== null && hostVersion !== packageVersion) {
        failures.push(identityFailure('version.host', 'host-version-mismatch', `src/host/index.js VERSION "${hostVersion}" does not match package.json version "${packageVersion}"`));
      }
    }
  }

  return {
    ok: failures.length === 0,
    packageName,
    version: packageVersion,
    hostVersion,
    manifestValid,
    expectedVersion: hasExpectedVersion ? expectedVersion : packageVersion,
    tag: hasTag ? tag : null,
    expectedTag: packageVersion === null ? null : tagForVersion(packageVersion),
    failures,
  };
}
