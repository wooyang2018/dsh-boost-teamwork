import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkDocumentation, privateMemberNames } from '../tools/lib/docs.mjs';
import { headingSlugs } from '../tools/lib/markdown.mjs';

function makeRepo(t, files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-docs-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  return root;
}

function errorsFor(t, files) {
  return checkDocumentation(makeRepo(t, files)).errors;
}

test('builds GitHub-style heading slugs', () => {
  const text = [
    '# Title',
    '',
    '## Hello, `World`!',
    '',
    '## 中文 标题',
    '',
    '## snake_case and kebab-case',
    '',
    '## Repeat',
    '## Repeat',
    '## Repeat',
    '',
    '```md',
    '## Fenced',
    '```',
    '',
  ].join('\n');
  assert.deepEqual(headingSlugs(text), [
    'title',
    'hello-world',
    '中文-标题',
    'snake_case-and-kebab-case',
    'repeat',
    'repeat-1',
    'repeat-2',
  ]);
});

test('accepts same-page and cross-page heading anchors', (t) => {
  const files = {
    'docs/README.md': '# Docs\n\n- [usage.md](usage.md)\n',
    'docs/shot.png': 'placeholder',
    'docs/usage.md': [
      '# Usage',
      '',
      '## Setup',
      '## 中文标题',
      '## Repeat',
      '## Repeat',
      '## Repeat',
      '',
      '[setup](#setup)',
      '[中文](#中文标题)',
      '[encoded](#%E4%B8%AD%E6%96%87%E6%A0%87%E9%A2%98)',
      '[repeat](#repeat-2)',
      '[angle](<README.md#docs> "Docs title")',
      '[titled](README.md#docs "Docs title")',
      '[self](usage.md#setup)',
      '[![shot](shot.png)](usage.md#setup)',
      '',
    ].join('\n'),
  };
  assert.deepEqual(errorsFor(t, files), []);
});

test('rejects missing same-page and cross-page anchors', (t) => {
  const files = {
    'docs/README.md': '# Docs\n\n- [usage.md](usage.md)\n',
    'docs/usage.md': '# Usage\n\n[missing](#does-not-exist)\n[other](README.md#missing-anchor)\n',
  };
  const errors = errorsFor(t, files);
  assert.equal(errors.length, 2);
  assert.ok(errors.some((error) => error.includes('broken anchor #does-not-exist')));
  assert.ok(errors.some((error) => error.includes('broken anchor README.md#missing-anchor')));
});

test('ignores links, headings and citations inside fenced code', (t) => {
  const files = {
    'docs/README.md': '# Docs\n\n- [usage.md](usage.md)\n',
    'docs/usage.md': [
      '# Usage',
      '',
      '```md',
      '# Fake H1',
      '## Hidden',
      '[broken](missing.md)',
      '[anchor](#hidden)',
      'src/a.js:12',
      '`#notDeclared()`',
      '```',
      '',
      'Outside text.',
      '',
    ].join('\n'),
  };
  assert.deepEqual(errorsFor(t, files), []);
});

test('does not index headings from fenced code as anchors', (t) => {
  const files = {
    'docs/README.md': '# Docs\n\n- [usage.md](usage.md)\n',
    'docs/usage.md': '# Usage\n\n```md\n## Hidden\n```\n\n[hidden](#hidden)\n',
  };
  const errors = errorsFor(t, files);
  assert.equal(errors.length, 1);
  assert.ok(errors[0].includes('broken anchor #hidden'));
});

test('checks the outer target of a nested image link', (t) => {
  const files = {
    'docs/README.md': '# Docs\n\n- [usage.md](usage.md)\n',
    'docs/shot.png': 'placeholder',
    'docs/usage.md': '# Usage\n\n[![screenshot](shot.png)](missing-page.md)\n',
  };
  const errors = errorsFor(t, files);
  assert.equal(errors.length, 1);
  assert.ok(errors[0].includes('broken link missing-page.md'));
});

test('requires docs pages to be linked directly from docs/README.md', (t) => {
  const files = {
    'docs/README.md': '# Docs\n\n- [usage.md](usage.md)\n',
    'docs/usage.md': '# Usage\n\nSee [deep](deep.md).\n',
    'docs/deep.md': '# Deep\n\nText.\n',
  };
  assert.deepEqual(errorsFor(t, files), ['docs/deep.md: not linked directly from docs/README.md']);
});

test('still reports pages unreachable from docs/README.md', (t) => {
  const files = {
    'docs/README.md': '# Docs\n\n- [usage.md](usage.md)\n',
    'docs/usage.md': '# Usage\n\nText.\n',
    'docs/orphan.md': '# Orphan\n\nText.\n',
  };
  const errors = errorsFor(t, files);
  assert.equal(errors.length, 2);
  assert.ok(errors.includes('docs/orphan.md: not reachable from docs/README.md'));
  assert.ok(errors.includes('docs/orphan.md: not linked directly from docs/README.md'));
});

test('rejects line-number citations in prose', (t) => {
  const files = {
    'docs/README.md': '# Docs\n\n- [usage.md](usage.md)\n',
    'docs/usage.md': '# Usage\n\nSee `src/a.js:12` and src/a.js:12-14.\n',
  };
  const errors = errorsFor(t, files);
  assert.equal(errors.length, 2);
  assert.ok(errors.some((error) => error.includes('line-number citation src/a.js:12')));
  assert.ok(errors.some((error) => error.includes('line-number citation src/a.js:12-14')));
});

test('does not treat URL ports or clock times as line citations', (t) => {
  const files = {
    'docs/README.md': '# Docs\n\n- [usage.md](usage.md)\n',
    'docs/usage.md': '# Usage\n\nVisit https://example.com:8080/path at 12:30.\n',
  };
  assert.deepEqual(errorsFor(t, files), []);
});

const privateMembersSource = [
  'export class Counter {',
  '  #count = 0;',
  '  static #instances = 0;',
  '  #reset;',
  '  #computed = this.#count;',
  '',
  '  #increment() {',
  '    this.#count += 1;',
  '  }',
  '',
  '  static #create() {',
  '    return new Counter();',
  '  }',
  '',
  '  get #value() {',
  '    return this.#count;',
  '  }',
  '',
  '  set #value(next) {',
  '    this.#count = next;',
  '  }',
  '',
  '  static get #secret() {',
  '    return 1;',
  '  }',
  '',
  '  static set #secret(value) {}',
  '',
  '  async #load() {',
  '    return this.#count;',
  '  }',
  '',
  '  static async #fetch() {',
  '    return this.#count;',
  '  }',
  '',
  '  async *#stream() {',
  '    yield this.#count;',
  '  }',
  '',
  '  static *#staticStream() {',
  '    yield this.#count;',
  '  }',
  '',
  '  #bump = () => this.#count;',
  '}',
  '',
].join('\n');

test('accepts private-member citations declared under src', (t) => {
  const files = {
    'docs/README.md': '# Docs\n\n- [usage.md](usage.md)\n',
    'docs/usage.md': [
      '# Usage',
      '',
      '## Setup',
      '',
      'The counter uses `#count`, `#instances`, `#reset`, `#computed`, `#increment()`, `#create()`, `#value`, `#secret`, `#load()`, `#fetch()`, `#stream()`, `#staticStream()`, and `#bump`.',
      '',
      'Non-citations: `Class#notAMember`, `` `#ghost` ``, https://example.com/#ghost, and [setup](#setup).',
      '',
    ].join('\n'),
    'src/counter.js': privateMembersSource,
  };
  assert.deepEqual(errorsFor(t, files), []);
  assert.deepEqual([...privateMemberNames(privateMembersSource)].sort(), [
    'bump',
    'computed',
    'count',
    'create',
    'fetch',
    'increment',
    'instances',
    'load',
    'reset',
    'secret',
    'staticStream',
    'stream',
    'value',
  ]);
});

test('reports a private-member citation whose declaration was renamed', (t) => {
  const files = {
    'docs/README.md': '# Docs\n\n- [usage.md](usage.md)\n',
    'docs/usage.md': '# Usage\n\nUse `#increment()` and see `Class#increment`.\n',
    'src/counter.js': [
      'export class Counter {',
      '  #bump() {}',
      '  run() {',
      '    return this.#increment();',
      '  }',
      '}',
      '',
    ].join('\n'),
  };
  assert.deepEqual([...privateMemberNames('class A { #bump() {} run() { return this.#increment(); } }')], ['bump']);
  const errors = errorsFor(t, files);
  assert.equal(errors.length, 1);
  assert.ok(errors[0].includes('unknown private member #increment()'));
});

test('keeps kebab-case file naming checks', (t) => {
  const files = {
    'docs/README.md': '# Docs\n\n- [usage.md](usage.md)\n- [BadName.md](BadName.md)\n',
    'docs/usage.md': '# Usage\n\nText.\n',
    'docs/BadName.md': '# Bad\n\nText.\n',
  };
  const errors = errorsFor(t, files);
  assert.equal(errors.length, 1);
  assert.ok(errors[0].includes('BadName.md: use lowercase kebab-case file name'));
});

test('keeps H1 count and heading jump checks', (t) => {
  const files = {
    'docs/README.md': '# Docs\n\n- [usage.md](usage.md)\n- [jumps.md](jumps.md)\n- [no-heading.md](no-heading.md)\n',
    'docs/usage.md': '# Usage\n\nText.\n',
    'docs/jumps.md': '# Jumps\n\n### Skip\n',
    'docs/no-heading.md': 'Text.\n',
  };
  const errors = errorsFor(t, files);
  assert.equal(errors.length, 2);
  assert.ok(errors.some((error) => error.includes('heading jumps from H1 to H3')));
  assert.ok(errors.some((error) => error.includes('expected exactly one H1, found 0')));
});

test('keeps unbalanced fence and replacement-character checks', (t) => {
  const files = {
    'docs/README.md': '# Docs\n\n- [usage.md](usage.md)\n- [replacement.md](replacement.md)\n',
    'docs/usage.md': '# Usage\n\n```js\nconst x = 1;\n',
    'docs/replacement.md': '# Replacement\n\nBad \uFFFD here.\n',
  };
  const errors = errorsFor(t, files);
  assert.ok(errors.includes('docs/usage.md: unbalanced code fences'));
  assert.ok(errors.includes('docs/replacement.md: contains replacement character'));
});

test('keeps locale meta.detail target validation', (t) => {
  const files = {
    'docs/README.md': '# Docs\n\n- [usage.md](usage.md)\n',
    'docs/usage.md': '# Usage\n\nText.\n',
    'locale/zh.json': JSON.stringify({ meta: { detail: 'docs/usage.md' } }),
    'locale/en.json': JSON.stringify({ meta: { detail: 'docs/missing.md' } }),
  };
  const errors = errorsFor(t, files);
  assert.equal(errors.length, 1);
  assert.ok(errors[0].includes('locale/en.json: meta.detail target is missing (docs/missing.md)'));
});
