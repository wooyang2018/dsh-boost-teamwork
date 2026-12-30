#!/usr/bin/env node
// Documentation gate: local links, reachability from docs/README.md, and
// lowercase kebab-case names. No dependencies.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const docsRoot = path.join(root, 'docs');
const errors = [];
let linkCount = 0;

function relative(file) {
  return path.relative(root, file).replace(/\\/g, '/');
}

function walk(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else out.push(full);
  }
  return out;
}

function stripFences(text) {
  return text.replace(/```[\s\S]*?```/g, '');
}

function localTargets(file, text) {
  const targets = [];
  for (const match of stripFences(text).matchAll(/!?\[[^\]]*\]\(([^)]+)\)/g)) {
    let target = match[1].trim();
    if (target.startsWith('<') && target.endsWith('>')) target = target.slice(1, -1);
    if (/^(https?:|mailto:|#)/.test(target)) continue;
    const raw = target.split(/\s+/)[0];
    if (!raw) continue;
    const clean = raw.split('#')[0];
    if (!clean) continue;
    targets.push({ raw, resolved: path.resolve(path.dirname(file), decodeURIComponent(clean)) });
  }
  return targets;
}

const kebabFile = /^[a-z0-9]+(?:-[a-z0-9]+)*(?:\.(?:en|zh))?\.(?:md|png|jpe?g|webp|gif)$/;
const kebabDir = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const files = walk(docsRoot);

for (const file of files) {
  const rel = relative(file);
  const base = path.basename(file);
  if (base !== 'README.md' && !kebabFile.test(base)) errors.push(`${rel}: use lowercase kebab-case file name`);
  const relDir = path.relative(docsRoot, path.dirname(file)).replace(/\\/g, '/');
  if (relDir) for (const part of relDir.split('/')) if (!kebabDir.test(part)) errors.push(`${rel}: use lowercase kebab-case directory name`);
}

const markdown = files.filter((file) => file.endsWith('.md'));
const allMarkdown = [path.join(root, 'README.md'), path.join(root, 'AGENTS.md'), ...markdown];

for (const file of allMarkdown) {
  if (!fs.existsSync(file)) continue;
  const rel = relative(file);
  const text = fs.readFileSync(file, 'utf8');
  for (const { raw, resolved } of localTargets(file, text)) {
    linkCount++;
    if (!fs.existsSync(resolved)) errors.push(`${rel}: broken link ${raw}`);
  }
  if (!markdown.includes(file)) continue;
  const headings = [];
  let inFence = false;
  text.split(/\r?\n/).forEach((line, index) => {
    if (/^```/.test(line)) inFence = !inFence;
    if (!inFence) {
      const match = /^(#{1,6})\s+/.exec(line);
      if (match) headings.push({ level: match[1].length, line: index + 1 });
    }
  });
  const h1 = headings.filter((heading) => heading.level === 1);
  if (h1.length !== 1) errors.push(`${rel}: expected exactly one H1, found ${h1.length}`);
  let previous = 0;
  for (const heading of headings) {
    if (previous && heading.level > previous + 1) errors.push(`${rel}:${heading.line}: heading jumps from H${previous} to H${heading.level}`);
    previous = heading.level;
  }
  if (text.includes('\uFFFD')) errors.push(`${rel}: contains replacement character`);
  if (((text.match(/^```/gm) || []).length % 2) !== 0) errors.push(`${rel}: unbalanced code fences`);
}

const seen = new Set();
const queue = [path.join(docsRoot, 'README.md')];
while (queue.length) {
  const file = queue.shift();
  if (seen.has(file) || !fs.existsSync(file)) continue;
  seen.add(file);
  if (!file.endsWith('.md')) continue;
  for (const { resolved } of localTargets(file, fs.readFileSync(file, 'utf8'))) {
    if (resolved.startsWith(docsRoot + path.sep) && resolved.endsWith('.md') && fs.existsSync(resolved)) queue.push(resolved);
  }
}
for (const file of markdown) if (!seen.has(file)) errors.push(`${relative(file)}: not reachable from docs/README.md`);

for (const locale of ['zh', 'en']) {
  const file = path.join(root, 'locale', `${locale}.json`);
  if (!fs.existsSync(file)) continue;
  try {
    const meta = JSON.parse(fs.readFileSync(file, 'utf8')).meta || {};
    if (meta.detail && !fs.existsSync(path.join(root, meta.detail))) errors.push(`${relative(file)}: meta.detail target is missing (${meta.detail})`);
  } catch (error) {
    errors.push(`${relative(file)}: ${error.message}`);
  }
}

if (errors.length) {
  process.stderr.write(errors.join('\n') + '\n');
  process.exit(1);
}
process.stdout.write(`docs ok: ${markdown.length} pages, ${linkCount} local links, all reachable from docs/README.md\n`);
