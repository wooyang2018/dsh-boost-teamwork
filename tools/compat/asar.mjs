// Minimal read-only ASAR header reader (Node built-ins only).
// Reads the JSON header and extracts individual files on demand. It never
// extracts whole archives, writes to the install, or executes DSH code.
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from 'node:fs';

const MAX_HEADER_BYTES = 64 * 1024 * 1024;

export class AsarError extends Error {
  constructor(message) {
    super(message);
    this.name = 'AsarError';
  }
}

function normalize(relativePath) {
  return relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
}

/**
 * Open an ASAR archive for read-only metadata access.
 * @param {string} asarPath Path to the `.asar` file.
 */
export function openAsar(asarPath) {
  let fd;
  try {
    fd = openSync(asarPath, 'r');
    const fileSize = statSync(asarPath).size;
    const prefix = Buffer.alloc(16);
    if (readSync(fd, prefix, 0, 16, 0) !== 16) throw new AsarError(`asar header is truncated: ${asarPath}`);
    if (prefix.readUInt32LE(0) !== 4) throw new AsarError(`asar header has an unexpected prefix: ${asarPath}`);
    const pickleSize = prefix.readUInt32LE(4);
    if (pickleSize < 8 || pickleSize > MAX_HEADER_BYTES || 8 + pickleSize > fileSize) {
      throw new AsarError(`asar header size is invalid: ${asarPath}`);
    }
    const pickle = Buffer.alloc(pickleSize);
    if (readSync(fd, pickle, 0, pickleSize, 8) !== pickleSize) throw new AsarError(`asar header is truncated: ${asarPath}`);
    const jsonLength = pickle.readUInt32LE(4);
    if (jsonLength === 0 || jsonLength > pickleSize - 8) throw new AsarError(`asar JSON header length is invalid: ${asarPath}`);
    let header;
    try {
      header = JSON.parse(pickle.subarray(8, 8 + jsonLength).toString('utf8'));
    } catch (error) {
      throw new AsarError(`asar JSON header is unreadable: ${asarPath}: ${error.message}`);
    }
    if (!header || typeof header !== 'object' || !header.files || typeof header.files !== 'object') {
      throw new AsarError(`asar JSON header has no files table: ${asarPath}`);
    }
    const baseOffset = 8 + pickleSize;
    const unpackedPath = `${asarPath}.unpacked`;

    function find(relativePath) {
      let node = header;
      for (const part of normalize(relativePath).split('/').filter(Boolean)) {
        if (!node.files || !Object.hasOwn(node.files, part)) return undefined;
        node = node.files[part];
      }
      return node;
    }

    function readFile(relativePath) {
      const normalized = normalize(relativePath);
      const node = find(normalized);
      if (node === undefined) return undefined;
      if (node.files) throw new AsarError(`asar path is a directory: ${normalized}`);
      if (node.unpacked === true) {
        const unpacked = `${unpackedPath}/${normalized}`;
        if (!existsSync(unpacked)) throw new AsarError(`unpacked asar file is missing: ${normalized}`);
        return statSync(unpacked).isFile() ? readFileSync(unpacked) : undefined;
      }
      if (!Number.isInteger(node.size) || !Number.isFinite(Number(node.offset))) {
        throw new AsarError(`asar entry has no readable offset: ${normalized}`);
      }
      const offset = baseOffset + Number(node.offset);
      if (offset < 0 || offset + node.size > fileSize) throw new AsarError(`asar entry is outside the archive: ${normalized}`);
      const buffer = Buffer.alloc(node.size);
      if (node.size > 0 && readSync(fd, buffer, 0, node.size, offset) !== node.size) {
        throw new AsarError(`asar entry is truncated: ${normalized}`);
      }
      return buffer;
    }

    function exists(relativePath) {
      const node = find(relativePath);
      return node !== undefined && !node.files;
    }

    return {
      path: asarPath,
      readFile,
      exists,
      readText(relativePath) {
        const buffer = readFile(relativePath);
        return buffer === undefined ? undefined : buffer.toString('utf8');
      },
      close() {
        closeSync(fd);
        fd = undefined;
      },
    };
  } catch (error) {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* best effort */ }
    }
    if (error instanceof AsarError) throw error;
    throw new AsarError(`cannot read asar ${asarPath}: ${error.message}`);
  }
}
