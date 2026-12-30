// Bounded HTTP(S) download for registry tarballs. Downloads stay in memory, are
// limited by byte count and elapsed time, and never put the URL in errors.
import { createHash } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { redactSecrets } from './diagnostics.mjs';

export const DEFAULT_MAX_TARBALL_BYTES = 64 * 1024 * 1024;
export const DEFAULT_TARBALL_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_REDIRECTS = 5;

export class DownloadError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'DownloadError';
    this.code = code;
  }
}

/**
 * Download a URL with size/time bounds. Resolves { buffer, bytes, sha256,
 * contentType } or rejects with DownloadError whose message never contains the
 * URL, request headers, or response bodies.
 */
export function downloadBounded(urlString, options = {}) {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_TARBALL_BYTES;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TARBALL_TIMEOUT_MS;
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;

  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false;
    let currentRequest = null;
    let timer = null;

    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (error) rejectPromise(error);
      else resolvePromise(value);
    };

    const fail = (code, message) => {
      if (settled) return;
      const error = new DownloadError(code, redactSecrets(message, options.secrets ?? []));
      // Mark settled before destroying so the resulting request error cannot
      // replace the more specific failure code.
      if (currentRequest !== null) {
        const request = currentRequest;
        currentRequest = null;
        request.destroy();
      }
      finish(error);
    };

    const start = (target, redirectsLeft) => {
      let parsed;
      try {
        parsed = new URL(target);
      } catch {
        fail('invalid-url', 'tarball URL is not a valid URL');
        return;
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        fail('invalid-url', 'tarball URL must use http or https');
        return;
      }
      const requestFn = parsed.protocol === 'https:' ? httpsRequest : httpRequest;
      // Deliberately send no credentials of our own. If the registry metadata
      // embeds them in the URL, Node handles that internally and errors never
      // echo the URL or headers.
      const request = requestFn(parsed, {
        method: 'GET',
        headers: {
          accept: 'application/octet-stream',
          'user-agent': 'boost-teamwork-release-check',
        },
      }, (response) => {
        const status = response.statusCode ?? 0;
        if (status >= 300 && status < 400 && typeof response.headers.location === 'string') {
          response.resume();
          if (redirectsLeft <= 0) {
            fail('too-many-redirects', 'tarball request exceeded the redirect limit');
            return;
          }
          let next;
          try {
            next = new URL(response.headers.location, parsed).href;
          } catch {
            fail('invalid-redirect', 'tarball redirect location is invalid');
            return;
          }
          currentRequest = null;
          start(next, redirectsLeft - 1);
          return;
        }
        if (status !== 200) {
          response.resume();
          fail('http-status', `tarball request returned HTTP ${status}`);
          return;
        }
        const declaredLength = Number(response.headers['content-length']);
        if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
          response.resume();
          fail('too-large', `tarball exceeds the ${maxBytes}-byte download limit`);
          return;
        }
        const hash = createHash('sha256');
        const chunks = [];
        let total = 0;
        let tooLarge = false;
        response.on('data', (chunk) => {
          if (settled || tooLarge) return;
          total += chunk.length;
          if (total > maxBytes) {
            tooLarge = true;
            fail('too-large', `tarball exceeds the ${maxBytes}-byte download limit`);
            response.destroy();
            return;
          }
          hash.update(chunk);
          chunks.push(chunk);
        });
        response.on('end', () => {
          if (settled) return;
          currentRequest = null;
          finish(null, {
            buffer: Buffer.concat(chunks),
            bytes: total,
            sha256: hash.digest('hex'),
            contentType: typeof response.headers['content-type'] === 'string' ? response.headers['content-type'] : null,
          });
        });
        response.on('error', (error) => {
          if (settled) return;
          fail('network-error', `tarball download failed (${error?.code ?? 'network error'})`);
        });
        response.on('aborted', () => {
          if (settled) return;
          fail('network-error', 'tarball download was aborted');
        });
      });
      currentRequest = request;
      request.on('error', (error) => {
        if (settled) return;
        fail(error?.code === 'ENOTFOUND' ? 'dns-error' : 'network-error', `tarball download failed (${error?.code ?? 'network error'})`);
      });
      request.end();
    };

    if (!Number.isInteger(maxBytes) || maxBytes <= 0) {
      fail('invalid-options', 'maxBytes must be a positive integer');
      return;
    }
    if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      fail('invalid-options', 'timeoutMs must be a positive number');
      return;
    }
    timer = setTimeout(() => {
      fail('timeout', `tarball download exceeded the ${timeoutMs} ms timeout`);
    }, timeoutMs);
    start(urlString, maxRedirects);
  });
}
