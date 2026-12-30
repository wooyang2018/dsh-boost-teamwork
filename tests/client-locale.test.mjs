import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const source = fs.readFileSync(new URL('../src/client/client.js', import.meta.url), 'utf8');

function dictionary(startMarker) {
  const start = source.indexOf(startMarker);
  assert.ok(start >= 0, `missing ${startMarker}`);
  const end = source.indexOf('\n    };', start);
  assert.ok(end > start, `unterminated ${startMarker}`);
  return new Set([...source.slice(start, end).matchAll(/'([^']+)'\s*:/g)].map((m) => m[1]));
}

const zh = dictionary('const ZH = {');
const en = dictionary('const EN = {');
const used = new Set([...source.matchAll(/\bt\('([^']+)'/g)].map((m) => m[1]));

test('client locale dictionaries have the same keys', () => {
  assert.deepEqual([...zh].sort(), [...en].sort());
});

test('every literal client locale key exists in both zh and en dictionaries', () => {
  assert.deepEqual([...used].filter((key) => !zh.has(key)), []);
  assert.deepEqual([...used].filter((key) => !en.has(key)), []);
});

test('processed action-card phase has localized copy', () => {
  assert.ok(zh.has('card.processed'));
  assert.ok(en.has('card.processed'));
});
