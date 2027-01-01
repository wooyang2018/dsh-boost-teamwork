// Strict, read-only inspection of gzipped tar archives (dev-only; not shipped).
// Parses in memory, validates every tar header checksum, and never extracts or
// follows links.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';

const BLOCK_SIZE = 512;
const DEFAULT_MAX_UNCOMPRESSED_BYTES = 256 * 1024 * 1024;
const PAX_KEYS = new Set([
  'path', 'linkpath', 'size', 'mtime', 'atime', 'ctime',
  'uid', 'gid', 'uname', 'gname', 'mode', 'hdrcharset', 'comment',
]);
const PAX_GLOBAL_KEYS = new Set([
  'mtime', 'atime', 'ctime', 'uid', 'gid', 'uname', 'gname', 'mode', 'hdrcharset', 'comment',
]);
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

function compareText(left, right) {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function withUnixLineEndings(content) {
  if (!content.includes(13)) return content;
  const out = Buffer.allocUnsafe(content.length);
  let written = 0;
  for (let index = 0; index < content.length; index += 1) {
    if (content[index] === 13 && content[index + 1] === 10) continue;
    out[written] = content[index];
    written += 1;
  }
  return written === content.length ? content : out.subarray(0, written);
}

function isZeroBlock(block) {
  for (const byte of block) {
    if (byte !== 0) return false;
  }
  return true;
}

function readCString(buffer) {
  const end = buffer.indexOf(0);
  return (end === -1 ? buffer : buffer.subarray(0, end)).toString('utf8');
}

function displayPath(value) {
  if (value === null || value === undefined) return null;
  const escaped = String(value).replace(/[\u0000-\u001f\u007f]/g, (character) => {
    return `\\x${character.charCodeAt(0).toString(16).padStart(2, '0')}`;
  });
  return escaped.length > 200 ? `${escaped.slice(0, 200)}...` : escaped;
}

function parseNumericField(field) {
  if (field.length === 0) return 0;
  if ((field[0] & 0x80) !== 0) {
    // GNU base-256 representation. 0xff is negative and not valid for sizes.
    if (field[0] === 0xff) return null;
    let value = BigInt(field[0] & 0x7f);
    for (let index = 1; index < field.length; index += 1) {
      value = (value << 8n) | BigInt(field[index]);
    }
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) return null;
    return Number(value);
  }
  const text = field.toString('latin1').replace(/\0.*$/s, '').trim();
  if (text === '') return 0;
  if (!/^[0-7]+$/.test(text)) return null;
  const value = Number.parseInt(text, 8);
  return Number.isSafeInteger(value) ? value : null;
}

function parseChecksumField(field) {
  const text = field.toString('latin1').replace(/\0.*$/s, '').trim();
  if (!/^[0-7]+$/.test(text)) return null;
  const value = Number.parseInt(text, 8);
  return Number.isSafeInteger(value) ? value : null;
}

function checksumOf(header) {
  let unsigned = 0;
  let signed = 0;
  for (let index = 0; index < BLOCK_SIZE; index += 1) {
    const byte = index >= 148 && index < 156 ? 0x20 : header[index];
    unsigned += byte;
    signed += index >= 148 && index < 156 ? 0x20 : (byte > 127 ? byte - 256 : byte);
  }
  return { unsigned, signed };
}

function parsePaxRecords(data) {
  const records = new Map();
  let offset = 0;
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset);
    if (space === -1) throw new Error('PAX record is missing its length separator');
    const lengthText = data.subarray(offset, space).toString('ascii');
    if (!/^[0-9]+$/.test(lengthText)) throw new Error('PAX record length is not a decimal integer');
    const length = Number(lengthText);
    if (!Number.isSafeInteger(length) || length < 5 || offset + length > data.length) {
      throw new Error('PAX record length is out of bounds');
    }
    if (data[offset + length - 1] !== 0x0a) {
      throw new Error('PAX record does not end with a newline');
    }
    const record = data.subarray(space + 1, offset + length - 1);
    const equals = record.indexOf(0x3d);
    if (equals <= 0) throw new Error('PAX record is missing "key=value"');
    const keyBytes = record.subarray(0, equals);
    const valueBytes = record.subarray(equals + 1);
    if (keyBytes.includes(0) || valueBytes.includes(0)) {
      throw new Error('PAX record contains a NUL byte');
    }
    const key = keyBytes.toString('utf8');
    const value = valueBytes.toString('utf8');
    if (key === '' || CONTROL_CHARACTERS.test(key)) {
      throw new Error('PAX record key is invalid');
    }
    records.set(key, value);
    offset += length;
  }
  return records;
}

function normalizeEntryPath(rawPath, { directory }) {
  if (typeof rawPath !== 'string' || rawPath === '') {
    return { ok: false, reason: 'entry path is empty' };
  }
  if (CONTROL_CHARACTERS.test(rawPath)) {
    return { ok: false, reason: 'entry path contains control characters' };
  }
  const unified = rawPath.replace(/\\/g, '/');
  if (unified.startsWith('/') || /^[A-Za-z]:/.test(unified)) {
    return { ok: false, reason: 'entry path is absolute' };
  }
  const segments = [];
  for (const segment of unified.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') return { ok: false, reason: 'entry path contains a ".." segment' };
    segments.push(segment);
  }
  if (segments.length > 0 && /^[A-Za-z]:$/.test(segments[0])) {
    return { ok: false, reason: 'entry path contains a drive letter' };
  }
  // pnpm/npm tarballs wrap the package contents in a single "package/" root.
  const packageSegments = segments[0] === 'package' ? segments.slice(1) : segments;
  if (packageSegments.length === 0) {
    if (directory) return { ok: true, root: true };
    return { ok: false, reason: 'file entry resolves to the archive root' };
  }
  if (/^[A-Za-z]:$/.test(packageSegments[0])) {
    return { ok: false, reason: 'entry path contains a drive letter' };
  }
  return { ok: true, path: packageSegments.join('/') };
}

function parseTarBufferInternal(buffer) {
  const files = [];
  const directories = [];
  const violations = [];
  const seenPaths = new Set();
  let paxGlobal = new Map();
  let paxNext = null;
  let gnuLongName = null;
  let gnuLongLink = null;
  let offset = 0;
  let zeroBlocks = 0;
  let terminated = false;
  let aborted = false;

  const addViolation = (code, entryPath, message, extra = {}) => {
    violations.push({ code, path: entryPath, message, ...extra });
  };

  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    addViolation('empty-archive', null, 'archive contains no tar data');
    return { files, directories, violations };
  }

  const clearPending = () => {
    paxNext = null;
    gnuLongName = null;
    gnuLongLink = null;
  };

  while (offset < buffer.length) {
    if (buffer.length - offset < BLOCK_SIZE) {
      addViolation('truncated-archive', null, `tar data ends with ${buffer.length - offset} trailing bytes (partial header block)`);
      aborted = true;
      break;
    }

    const header = buffer.subarray(offset, offset + BLOCK_SIZE);
    if (isZeroBlock(header)) {
      zeroBlocks += 1;
      offset += BLOCK_SIZE;
      if (zeroBlocks >= 2) {
        const remainder = buffer.subarray(offset);
        if (remainder.some((byte) => byte !== 0)) {
          addViolation('malformed-tar', null, 'nonzero data appears after the end-of-archive marker');
        } else if (remainder.length % BLOCK_SIZE !== 0) {
          addViolation('malformed-tar', null, `trailing padding is not a multiple of ${BLOCK_SIZE} bytes`);
        }
        offset = buffer.length;
        terminated = true;
        break;
      }
      continue;
    }
    zeroBlocks = 0;

    const rawHeaderName = displayPath(readCString(header.subarray(0, 100)));
    const storedChecksum = parseChecksumField(header.subarray(148, 156));
    if (storedChecksum === null) {
      addViolation('bad-checksum', rawHeaderName, 'tar header checksum field is not valid octal');
      aborted = true;
      break;
    }
    const { unsigned, signed } = checksumOf(header);
    if (storedChecksum !== unsigned && storedChecksum !== signed) {
      addViolation('bad-checksum', rawHeaderName, `tar header checksum mismatch (stored ${storedChecksum}, computed ${unsigned})`);
      aborted = true;
      break;
    }

    const headerSize = parseNumericField(header.subarray(124, 136));
    if (headerSize === null) {
      addViolation('malformed-tar', rawHeaderName, 'tar header has an invalid size field');
      aborted = true;
      break;
    }
    const typeByte = header[156];
    const type = typeByte === 0 ? '0' : String.fromCharCode(typeByte);
    const isMetadata = type === 'x' || type === 'g' || type === 'L' || type === 'K';

    let paxForEntry = null;
    let dataSize = headerSize;
    if (!isMetadata) {
      paxForEntry = new Map(paxGlobal);
      if (paxNext !== null) {
        for (const [key, value] of paxNext) paxForEntry.set(key, value);
      }
      if (paxForEntry.has('size')) {
        const sizeText = paxForEntry.get('size');
        if (!/^[0-9]+$/.test(sizeText)) {
          addViolation('malformed-pax', rawHeaderName, 'PAX size is not a non-negative decimal integer');
          aborted = true;
          break;
        }
        const paxSize = Number(sizeText);
        if (!Number.isSafeInteger(paxSize)) {
          addViolation('malformed-pax', rawHeaderName, 'PAX size exceeds the safe integer range');
          aborted = true;
          break;
        }
        dataSize = paxSize;
      }
    }

    const dataStart = offset + BLOCK_SIZE;
    const available = buffer.length - dataStart;
    if (dataSize > available) {
      addViolation('truncated-archive', rawHeaderName, `entry data is truncated (${dataSize} bytes declared, ${available} available)`);
      aborted = true;
      break;
    }
    const paddedSize = Math.ceil(dataSize / BLOCK_SIZE) * BLOCK_SIZE;
    if (paddedSize > available) {
      addViolation('truncated-archive', rawHeaderName, 'entry data is missing tar block padding');
      aborted = true;
      break;
    }
    const content = buffer.subarray(dataStart, dataStart + dataSize);
    const nextOffset = dataStart + paddedSize;

    if (type === 'x' || type === 'g') {
      let records;
      try {
        records = parsePaxRecords(content);
      } catch (error) {
        addViolation('malformed-pax', rawHeaderName, `invalid PAX extended header: ${error.message}`);
        aborted = true;
        break;
      }
      const allowedKeys = type === 'g' ? PAX_GLOBAL_KEYS : PAX_KEYS;
      const unsupported = [...records.keys()].find((key) => !allowedKeys.has(key));
      if (unsupported !== undefined) {
        addViolation('unsupported-pax-key', rawHeaderName, `unsupported PAX key ${JSON.stringify(unsupported)} in ${type === 'g' ? 'global' : 'extended'} header`);
        aborted = true;
        break;
      }
      if (type === 'g') {
        paxGlobal = new Map([...paxGlobal, ...records]);
      } else {
        paxNext = new Map([...(paxNext ?? []), ...records]);
      }
      offset = nextOffset;
      continue;
    }
    if (type === 'L' || type === 'K') {
      const value = readCString(content);
      if (value === '') {
        addViolation('malformed-tar', rawHeaderName, `GNU ${type === 'L' ? 'long name' : 'long link'} header is empty`);
        aborted = true;
        break;
      }
      if (type === 'L') gnuLongName = value;
      else gnuLongLink = value;
      offset = nextOffset;
      continue;
    }

    let headerName = readCString(header.subarray(0, 100));
    const isUstar = header.subarray(257, 262).toString('latin1') === 'ustar' && header[262] === 0;
    if (isUstar) {
      const prefix = readCString(header.subarray(345, 500));
      if (prefix !== '') headerName = `${prefix}/${headerName}`;
    }
    const rawPath = paxForEntry?.get('path') ?? gnuLongName ?? headerName;
    const rawLink = paxForEntry?.get('linkpath') ?? gnuLongLink ?? readCString(header.subarray(157, 257));
    const isDirectory = type === '5';
    const normalized = normalizeEntryPath(rawPath, { directory: isDirectory });
    clearPending();

    if (!normalized.ok) {
      addViolation('unsafe-path', displayPath(rawPath), `${normalized.reason} (raw path ${JSON.stringify(displayPath(rawPath))})`);
      offset = nextOffset;
      continue;
    }
    if (normalized.root) {
      offset = nextOffset;
      continue;
    }
    const entryPath = normalized.path;
    if (seenPaths.has(entryPath)) {
      addViolation('duplicate-path', entryPath, `duplicate normalized entry path (second entry has type ${JSON.stringify(type)})`);
      offset = nextOffset;
      continue;
    }
    seenPaths.add(entryPath);

    if (type === '0' || type === '7') {
      const normalized = withUnixLineEndings(content);
      const file = {
        path: entryPath,
        size: content.length,
        sha256: sha256Hex(content),
      };
      // Comparison-only metadata stays non-enumerable so the public manifest
      // shape remains { path, size, sha256 }.
      Object.defineProperties(file, {
        lfSize: { value: normalized.length, enumerable: false },
        lfSha256: { value: sha256Hex(normalized), enumerable: false },
      });
      files.push(file);
    } else if (type === '5') {
      directories.push(entryPath);
    } else if (type === '2') {
      addViolation('symlink', entryPath, 'symbolic link entries are not allowed', { target: displayPath(rawLink) });
    } else if (type === '1') {
      addViolation('hardlink', entryPath, 'hard link entries are not allowed', { target: displayPath(rawLink) });
    } else if (type === '3' || type === '4' || type === '6') {
      const label = type === '3' ? 'character device' : type === '4' ? 'block device' : 'FIFO';
      addViolation('special-file', entryPath, `${label} entries are not allowed`);
    } else {
      addViolation('unsupported-entry-type', entryPath, `unsupported tar entry type ${JSON.stringify(type)}`);
    }
    offset = nextOffset;
  }

  if (!terminated && !aborted) {
    addViolation('truncated-archive', null, 'tar archive is missing the end-of-archive zero blocks');
  }
  if (paxNext !== null || gnuLongName !== null || gnuLongLink !== null) {
    addViolation('dangling-metadata', null, 'extended path metadata is not followed by a file entry');
  }
  if (files.length === 0 && directories.length === 0 && violations.length === 0) {
    addViolation('empty-archive', null, 'archive contains no file or directory entries');
  }

  files.sort((left, right) => compareText(left.path, right.path));
  directories.sort(compareText);
  return { files, directories, violations };
}

function totalBytesOf(files) {
  return files.reduce((sum, file) => sum + file.size, 0);
}

/** Inspect an in-memory uncompressed tar buffer without extracting anything. */
export function inspectTarBuffer(buffer) {
  const parsed = parseTarBufferInternal(buffer);
  return {
    files: parsed.files,
    directories: parsed.directories,
    violations: parsed.violations,
    ok: parsed.violations.length === 0,
    totalBytes: totalBytesOf(parsed.files),
  };
}

/** Inspect a gzip-compressed tar file. I/O errors throw; archive defects are violations. */
export function inspectTarball(tarballPath, options = {}) {
  const resolved = resolve(tarballPath);
  const compressed = readFileSync(resolved);
  if (compressed.length < 2 || compressed[0] !== 0x1f || compressed[1] !== 0x8b) {
    return {
      tarball: resolved,
      files: [],
      directories: [],
      violations: [{ code: 'malformed-gzip', path: null, message: 'archive is not gzip-compressed' }],
      ok: false,
      totalBytes: 0,
    };
  }

  let tarBuffer;
  try {
    const maxOutputLength = options.maxUncompressedBytes ?? DEFAULT_MAX_UNCOMPRESSED_BYTES;
    tarBuffer = gunzipSync(compressed, { maxOutputLength });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const code = /larger than|ERR_BUFFER_TOO_LARGE/i.test(message) ? 'archive-too-large' : 'malformed-gzip';
    return {
      tarball: resolved,
      files: [],
      directories: [],
      violations: [{ code, path: null, message: `gzip decompression failed: ${message}` }],
      ok: false,
      totalBytes: 0,
    };
  }

  const parsed = parseTarBufferInternal(tarBuffer);
  return {
    tarball: resolved,
    files: parsed.files,
    directories: parsed.directories,
    violations: parsed.violations,
    ok: parsed.violations.length === 0,
    totalBytes: totalBytesOf(parsed.files),
  };
}

export { sha256Hex };
