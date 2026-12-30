// Markdown parsing helpers for the documentation gate. No dependencies.

/**
 * Replace fenced code blocks with spaces while preserving newlines so callers
 * can still report line numbers against the original text.
 */
export function maskFences(text) {
  const masked = [];
  let fence = null;
  for (const rawLine of text.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (!fence) {
      const open = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (open && !(open[1][0] === '`' && open[2].includes('`'))) {
        fence = { char: open[1][0], length: open[1].length };
        masked.push(' '.repeat(rawLine.length));
      } else {
        masked.push(rawLine);
      }
      continue;
    }
    masked.push(' '.repeat(rawLine.length));
    const close = new RegExp(`^ {0,3}${fence.char}{${fence.length},}\\s*$`);
    if (close.test(line)) fence = null;
  }
  return masked.join('\n');
}

/** Remove fenced code blocks from link/heading scanning. */
export function stripFences(text) {
  return maskFences(text);
}

function lineNumberAt(text, index) {
  let line = 1;
  for (let i = 0; i < index; i += 1) if (text[i] === '\n') line += 1;
  return line;
}

function readCodeSpan(text, start, end) {
  let run = 0;
  while (start + run < end && text[start + run] === '`') run += 1;
  let i = start + run;
  while (i < end) {
    if (text[i] === '`') {
      let closeRun = 0;
      while (i + closeRun < end && text[i + closeRun] === '`') closeRun += 1;
      if (closeRun === run) return { run, contentStart: start + run, contentEnd: i, end: i + closeRun };
      i += closeRun;
      continue;
    }
    i += 1;
  }
  return null;
}

function scanCodeSpans(text, start, end) {
  const spans = [];
  let i = start;
  while (i < end) {
    const ch = text[i];
    if (ch === '\\' && i + 1 < end) {
      i += 2;
      continue;
    }
    if (ch === '`') {
      const span = readCodeSpan(text, i, end);
      if (span) {
        let content = text.slice(span.contentStart, span.contentEnd);
        if (content.length >= 2 && content.startsWith(' ') && content.endsWith(' ') && content.trim() !== '') {
          content = content.slice(1, -1);
        }
        spans.push({ index: i, delimiter: span.run, raw: text.slice(i, span.end), content });
        i = span.end;
        continue;
      }
      let run = 0;
      while (i + run < end && text[i + run] === '`') run += 1;
      i += run;
      continue;
    }
    i += 1;
  }
  return spans;
}

/** Inline code spans outside fenced code blocks. */
export function inlineCodeSpans(text) {
  const source = maskFences(text);
  return scanCodeSpans(source, 0, source.length);
}

/** Markdown headings outside fenced code blocks. */
export function headings(text) {
  const result = [];
  maskFences(text).split('\n').forEach((rawLine, index) => {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    const match = /^(#{1,6})[ \t]+(.*)$/.exec(line);
    if (!match) return;
    let headingText = match[2].trim();
    headingText = headingText.replace(/[ \t]+#+[ \t]*$/, '').trim();
    result.push({ level: match[1].length, line: index + 1, text: headingText });
  });
  return result;
}

/** GitHub-style slug for one heading's text. */
export function slugify(text) {
  return text
    .replace(/`/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .replace(/\s/g, '-');
}

/** Slugs for every heading, with duplicates suffixed -1, -2, and so on. */
export function headingSlugs(text) {
  const used = new Set();
  return headings(text).map((heading) => {
    const base = slugify(heading.text);
    let slug = base;
    let suffix = 0;
    while (used.has(slug)) {
      suffix += 1;
      slug = `${base}-${suffix}`;
    }
    used.add(slug);
    return slug;
  });
}

function findClosingBracket(text, open, end) {
  let depth = 0;
  for (let i = open; i < end; i += 1) {
    const ch = text[i];
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (ch === '`') {
      const span = readCodeSpan(text, i, end);
      if (span) {
        i = span.end - 1;
        continue;
      }
      continue;
    }
    if (ch === '[') depth += 1;
    else if (ch === ']') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function parseInlineDestination(text, openParen, end) {
  let i = openParen + 1;
  while (i < end && /\s/.test(text[i])) i += 1;
  let destination;
  if (text[i] === '<') {
    let j = i + 1;
    while (j < end && text[j] !== '>' && text[j] !== '\n') {
      if (text[j] === '\\') j += 1;
      j += 1;
    }
    if (text[j] !== '>') return null;
    destination = text.slice(i + 1, j);
    i = j + 1;
  } else {
    let j = i;
    let depth = 0;
    while (j < end) {
      const ch = text[j];
      if (ch === '\\' && j + 1 < end) {
        j += 2;
        continue;
      }
      if (/\s/.test(ch)) break;
      if (ch === '(') depth += 1;
      else if (ch === ')') {
        if (depth === 0) break;
        depth -= 1;
      }
      j += 1;
    }
    destination = text.slice(i, j);
    i = j;
  }
  let depth = 0;
  let quote = '';
  while (i < end) {
    const ch = text[i];
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = '';
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      i += 1;
      continue;
    }
    if (ch === '(') {
      depth += 1;
      i += 1;
      continue;
    }
    if (ch === ')') {
      if (depth === 0) return { destination, end: i + 1 };
      depth -= 1;
      i += 1;
      continue;
    }
    if (ch === '\n' && text[i + 1] === '\n') return null;
    i += 1;
  }
  return null;
}

/**
 * Inline Markdown links and images, including links nested inside another
 * label such as `[![alt](img.png)](target.md)`. Fenced code is ignored.
 */
export function extractLinks(text) {
  const source = maskFences(text);
  const links = [];
  const visit = (start, end) => {
    let i = start;
    while (i < end) {
      const ch = source[i];
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === '`') {
        const span = readCodeSpan(source, i, end);
        if (span) {
          i = span.end;
          continue;
        }
        i += 1;
        continue;
      }
      if (ch === '[') {
        const close = findClosingBracket(source, i, end);
        if (close === -1) {
          i += 1;
          continue;
        }
        visit(i + 1, close);
        if (source[close + 1] === '(') {
          const parsed = parseInlineDestination(source, close + 1, end);
          if (parsed) {
            links.push({ target: parsed.destination, line: lineNumberAt(source, i) });
            i = parsed.end;
            continue;
          }
        }
        i = close + 1;
        continue;
      }
      i += 1;
    }
  };
  visit(0, source.length);
  return links;
}

const LINE_CITATION = /(?:[\w.-]+\/)*[\w.-]+\.[A-Za-z][A-Za-z0-9]*:\d+(?:-\d+)?(?![\w-])/g;
const URL_RANGE = /[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s<>()]+/g;

/** File-and-line citations in prose outside fenced code (URLs excluded). */
export function lineCitations(text) {
  const source = maskFences(text);
  const urls = [];
  for (const match of source.matchAll(URL_RANGE)) urls.push([match.index, match.index + match[0].length]);
  const found = [];
  for (const match of source.matchAll(LINE_CITATION)) {
    const index = match.index;
    if (urls.some(([start, end]) => index >= start && index < end)) continue;
    found.push({ text: match[0], line: lineNumberAt(source, index) });
  }
  return found;
}

/** Backticked `#name` or `#name()` private-member citations in prose. */
export function privateMemberCitations(text) {
  const source = maskFences(text);
  const found = [];
  for (const span of scanCodeSpans(source, 0, source.length)) {
    if (span.delimiter !== 1) continue;
    const match = /^#([A-Za-z_$][A-Za-z0-9_$]*)(?:\(\))?$/.exec(span.content);
    if (!match) continue;
    found.push({ text: span.content, name: match[1], line: lineNumberAt(source, span.index) });
  }
  return found;
}
