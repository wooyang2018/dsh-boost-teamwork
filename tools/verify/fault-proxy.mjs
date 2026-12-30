#!/usr/bin/env node
// Loopback-only HTTP/SSE proxy used to reproduce Boost + Teamwork UI faults.
// It never logs query strings, headers, cookies, or response bodies.
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';

function arg(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

const target = new URL(arg('target', 'http://127.0.0.1:14099'));
const port = Number(arg('port', '14100'));
const modeFile = path.resolve(arg('mode-file', '.tmp/bt-verify/proxy.mode'));
const logFile = path.resolve(arg('log', '.tmp/bt-verify/proxy.jsonl'));
const startedAt = Date.now();
const streams = new Set();

fs.mkdirSync(path.dirname(logFile), { recursive: true });
fs.mkdirSync(path.dirname(modeFile), { recursive: true });
if (!fs.existsSync(modeFile)) fs.writeFileSync(modeFile, 'pass\n', 'utf8');

function mode() {
  try { return fs.readFileSync(modeFile, 'utf8').trim() || 'pass'; } catch { return 'pass'; }
}

function record(method, pathname, status, extra = {}) {
  const line = JSON.stringify({ ms: Date.now() - startedAt, method, path: pathname, status, ...extra });
  fs.appendFileSync(logFile, `${line}\n`, 'utf8');
}

function reject(res, method, pathname, status = 503) {
  record(method, pathname, status, { fault: mode() });
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', connection: 'close' });
  res.end(JSON.stringify({ ok: false, code: 'verification-fault-injected' }));
}

function cutEventStreams() {
  for (const entry of streams) {
    try { entry.upstream.destroy(); } catch { /* ignore */ }
    try { entry.res.destroy(); } catch { /* ignore */ }
  }
  streams.clear();
}

const timer = setInterval(() => { if (mode() !== 'pass') cutEventStreams(); }, 150);
if (typeof timer.unref === 'function') timer.unref();

const server = http.createServer((req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
  const pathname = url.pathname;
  const pluginApi = pathname.startsWith('/api/boost-teamwork/');
  const isEvents = pathname === '/api/boost-teamwork/events';
  const current = mode();

  if (pluginApi && current === 'down') { reject(res, req.method, pathname); return; }
  if (isEvents && current !== 'pass') {
    // A network-level drop keeps EventSource's automatic reconnect contract;
    // an HTTP 503 would make the browser fail the connection permanently.
    record(req.method, pathname, 0, { fault: current, reset: true });
    req.socket.destroy();
    return;
  }

  const headers = { ...req.headers };
  headers.host = target.host;
  if (headers.origin) headers.origin = `http://${target.host}`;
  delete headers['accept-encoding'];

  const upstream = http.request({
    hostname: target.hostname,
    port: target.port,
    method: req.method,
    path: req.url,
    headers,
  }, (upRes) => {
    if (isEvents) record(req.method, pathname, upRes.statusCode || 0, { stream: 'open' });
    else if (pluginApi) record(req.method, pathname, upRes.statusCode || 0);
    res.writeHead(upRes.statusCode || 502, upRes.headers);
    upRes.pipe(res);
    if (isEvents) {
      const entry = { upstream, res };
      streams.add(entry);
      const done = () => streams.delete(entry);
      upRes.on('end', () => { record(req.method, pathname, upRes.statusCode || 0, { stream: 'end' }); done(); });
      upRes.on('error', done);
      res.on('close', done);
    }
  });
  upstream.on('error', (error) => {
    if (isEvents) record(req.method, pathname, 502, { stream: 'error', error: error.code || 'upstream-error' });
    if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' });
    if (!res.writableEnded) res.end();
  });
  res.on('close', () => { if (!res.writableEnded && !upstream.destroyed) upstream.destroy(); });
  req.pipe(upstream);
});

server.listen(port, '127.0.0.1', () => {
  const address = server.address();
  const boundPort = address && typeof address === 'object' ? address.port : port;
  // Announce the actual bound port (port 0 is ephemeral) and never echo the target query string,
  // which may carry a DSH token when a caller passes a full live URL.
  process.stdout.write(`fault proxy listening on http://127.0.0.1:${boundPort} -> ${target.origin}${target.pathname}\n`);
});

// DSH's live host connection uses an upgrade. Forward it untouched except for
// the same Host/Origin rewrite as HTTP requests, and never inspect its frames.
server.on('upgrade', (req, clientSocket, head) => {
  const headers = { ...req.headers, host: target.host };
  if (headers.origin) headers.origin = `http://${target.host}`;
  const upstream = net.connect({ host: target.hostname, port: Number(target.port) }, () => {
    const lines = [`${req.method || 'GET'} ${req.url || '/'} HTTP/1.1`];
    for (const [key, value] of Object.entries(headers)) {
      if (value === undefined) continue;
      if (Array.isArray(value)) for (const item of value) lines.push(`${key}: ${item}`);
      else lines.push(`${key}: ${value}`);
    }
    upstream.write(`${lines.join('\r\n')}\r\n\r\n`);
    if (head?.length) upstream.write(head);
    upstream.pipe(clientSocket);
    clientSocket.pipe(upstream);
  });
  upstream.on('error', () => clientSocket.destroy());
  clientSocket.on('error', () => upstream.destroy());
});

function shutdown() {
  clearInterval(timer);
  cutEventStreams();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1000).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
