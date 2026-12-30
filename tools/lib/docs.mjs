// Documentation gate: local links and anchors, direct index coverage,
// reachability from docs/README.md, heading structure, naming, prose citations,
// and locale detail targets. No dependencies.
import fs from 'node:fs';
import path from 'node:path';
import { extractLinks, headingSlugs, headings, lineCitations, privateMemberCitations } from './markdown.mjs';

export function relativeTo(root, file) {
  return path.relative(root, file).replace(/\\/g, '/');
}

export function walk(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else out.push(full);
  }
  return out;
}

function decodeAnchor(anchor) {
  try {
    return decodeURIComponent(anchor);
  } catch {
    return anchor;
  }
}

/**
 * Local link and image destinations in one Markdown file, outside fenced code.
 * `page.md#anchor` and `#anchor` keep their decoded anchor; external URLs are
 * skipped. Destinations may be in angle brackets and may carry a title.
 */
export function localTargets(file, text) {
  const targets = [];
  for (const link of extractLinks(text)) {
    const raw = link.target.trim();
    if (!raw) continue;
    if (/^(?:https?:|mailto:)/i.test(raw)) continue;
    const hash = raw.indexOf('#');
    const clean = hash === -1 ? raw : raw.slice(0, hash);
    const anchor = hash === -1 ? '' : decodeAnchor(raw.slice(hash + 1));
    if (!clean) {
      if (anchor) targets.push({ raw, resolved: path.resolve(file), anchor, line: link.line });
      continue;
    }
    let decoded;
    try {
      decoded = decodeURIComponent(clean);
    } catch {
      decoded = clean;
    }
    targets.push({ raw, resolved: path.resolve(path.dirname(file), decoded), anchor, line: link.line });
  }
  return targets;
}

const kebabFile = /^[a-z0-9]+(?:-[a-z0-9]+)*(?:\.(?:en|zh))?\.(?:md|png|jpe?g|webp|gif)$/;
const kebabDir = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

const REGEX_PREFIX = /(?:^|[({[;,}=!:?&|+\-*%^~<>]|\b(?:return|throw|case|delete|void|typeof|instanceof|in|of|new|yield|await|else|do))\s*$/;

function stripJsNoise(source) {
  let out = '';
  let i = 0;
  while (i < source.length) {
    const c = source[i];
    const n = source[i + 1];
    if (c === '/' && n === '/') {
      i += 2;
      while (i < source.length && source[i] !== '\n') i += 1;
      continue;
    }
    if (c === '/' && n === '*') {
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') out += '\n';
        i += 1;
      }
      i += 2;
      out += ' ';
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      const quote = c;
      i += 1;
      while (i < source.length) {
        const ch = source[i];
        if (ch === '\\') {
          i += 2;
          continue;
        }
        if (ch === '\n') out += '\n';
        if (ch === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      out += ' ';
      continue;
    }
    if (c === '/' && REGEX_PREFIX.test(out)) {
      i += 1;
      let inClass = false;
      while (i < source.length) {
        const ch = source[i];
        if (ch === '\\') {
          i += 2;
          continue;
        }
        if (ch === '[') inClass = true;
        else if (ch === ']') inClass = false;
        else if (ch === '/' && !inClass) {
          i += 1;
          break;
        } else if (ch === '\n') break;
        i += 1;
      }
      out += ' ';
      continue;
    }
    out += c;
    i += 1;
  }
  return out;
}

const PRIVATE_MEMBER = /#([A-Za-z_$][A-Za-z0-9_$]*)/g;
const DECLARATION_BEFORE = /(?:^|[{};*]|\b(?:static|async|get|set))\s*$/;
const DECLARATION_AFTER = /^\s*(?:[=(;]|\}|\n|$)/;

/** Private class member names declared in one JavaScript source. */
export function privateMemberNames(source) {
  const code = stripJsNoise(source);
  const names = new Set();
  for (const match of code.matchAll(PRIVATE_MEMBER)) {
    const before = code.slice(0, match.index);
    const after = code.slice(match.index + match[0].length);
    if (DECLARATION_BEFORE.test(before) && DECLARATION_AFTER.test(after)) names.add(match[1]);
  }
  return names;
}

/** All private class member names declared under src/**. */
export function collectPrivateMembers(root) {
  const srcRoot = path.join(root, 'src');
  const names = new Set();
  if (!fs.existsSync(srcRoot)) return names;
  for (const file of walk(srcRoot)) {
    if (!file.endsWith('.js')) continue;
    for (const name of privateMemberNames(fs.readFileSync(file, 'utf8'))) names.add(name);
  }
  return names;
}

/**
 * Run the documentation gate against any repository root and return
 * `{ errors, pageCount, linkCount }`. Performs no writes and never exits.
 */
export function checkDocumentation(root) {
  const rootAbs = path.resolve(root);
  const docsRoot = path.join(rootAbs, 'docs');
  const errors = [];
  let linkCount = 0;

  const files = fs.existsSync(docsRoot) ? walk(docsRoot) : [];
  for (const file of files) {
    const rel = relativeTo(rootAbs, file);
    const base = path.basename(file);
    if (base !== 'README.md' && !kebabFile.test(base)) errors.push(`${rel}: use lowercase kebab-case file name`);
    const relDir = path.relative(docsRoot, path.dirname(file)).replace(/\\/g, '/');
    if (relDir) for (const part of relDir.split('/')) if (!kebabDir.test(part)) errors.push(`${rel}: use lowercase kebab-case directory name`);
  }

  const markdown = files.filter((file) => file.endsWith('.md'));
  const allMarkdown = [path.join(rootAbs, 'README.md'), path.join(rootAbs, 'AGENTS.md'), ...markdown];
  const slugCache = new Map();
  const slugsFor = (file) => {
    if (!slugCache.has(file)) slugCache.set(file, headingSlugs(fs.readFileSync(file, 'utf8')));
    return slugCache.get(file);
  };
  const declaredPrivate = collectPrivateMembers(rootAbs);

  for (const file of allMarkdown) {
    if (!fs.existsSync(file)) continue;
    const rel = relativeTo(rootAbs, file);
    const text = fs.readFileSync(file, 'utf8');
    for (const { raw, resolved, anchor } of localTargets(file, text)) {
      linkCount++;
      if (!fs.existsSync(resolved)) {
        errors.push(`${rel}: broken link ${raw}`);
        continue;
      }
      if (anchor && resolved.endsWith('.md') && fs.statSync(resolved).isFile() && !slugsFor(resolved).includes(anchor)) {
        errors.push(`${rel}: broken anchor ${raw} (no heading with anchor #${anchor} in ${relativeTo(rootAbs, resolved)})`);
      }
    }
    for (const citation of lineCitations(text)) {
      errors.push(`${rel}:${citation.line}: line-number citation ${citation.text}`);
    }
    for (const citation of privateMemberCitations(text)) {
      if (!declaredPrivate.has(citation.name)) errors.push(`${rel}:${citation.line}: unknown private member ${citation.text} (no declaration under src/)`);
    }
    if (!markdown.includes(file)) continue;
    const found = headings(text);
    const h1 = found.filter((heading) => heading.level === 1);
    if (h1.length !== 1) errors.push(`${rel}: expected exactly one H1, found ${h1.length}`);
    let previous = 0;
    for (const heading of found) {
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
  for (const file of markdown) if (!seen.has(file)) errors.push(`${relativeTo(rootAbs, file)}: not reachable from docs/README.md`);

  const indexFile = path.join(docsRoot, 'README.md');
  const directlyLinked = new Set();
  if (fs.existsSync(indexFile)) {
    for (const { resolved } of localTargets(indexFile, fs.readFileSync(indexFile, 'utf8'))) directlyLinked.add(resolved);
  }
  for (const file of markdown) {
    if (file === indexFile) continue;
    if (!directlyLinked.has(file)) errors.push(`${relativeTo(rootAbs, file)}: not linked directly from docs/README.md`);
  }

  for (const locale of ['zh', 'en']) {
    const file = path.join(rootAbs, 'locale', `${locale}.json`);
    if (!fs.existsSync(file)) continue;
    try {
      const meta = JSON.parse(fs.readFileSync(file, 'utf8')).meta || {};
      if (meta.detail && !fs.existsSync(path.join(rootAbs, meta.detail))) errors.push(`${relativeTo(rootAbs, file)}: meta.detail target is missing (${meta.detail})`);
    } catch (error) {
      errors.push(`${relativeTo(rootAbs, file)}: ${error.message}`);
    }
  }

  return { errors, pageCount: markdown.length, linkCount };
}
