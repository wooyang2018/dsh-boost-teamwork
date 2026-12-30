import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const source = fs.readFileSync(new URL('../src/client/client.js', import.meta.url), 'utf8');
const iconSvg = fs.readFileSync(new URL('../icon.svg', import.meta.url), 'utf8');
const iconPng = fs.readFileSync(new URL('../icon-180.png', import.meta.url));

test('sidebar uses the inline merge glyph instead of an emoji', () => {
  assert.match(source, /function BoostTeamworkIcon\(/);
  assert.match(source, /\}, BoostTeamworkIcon\)\);/);
  assert.equal(source.includes('⚡'), false);
});

test('plugin icon asset is a transparent 36px single-colour line mark without a tile or gradient', () => {
  assert.match(iconSvg, /width="36" height="36" viewBox="0 0 36 36"/);
  assert.match(iconSvg, /fill="none"/);
  assert.match(iconSvg, /stroke="#3B82F6"/);
  assert.doesNotMatch(iconSvg, /<(?:linearGradient|radialGradient|rect|image)\b|⚡/u);
  assert.equal((iconSvg.match(/<circle\b/g) ?? []).length, 2);
  assert.equal((iconSvg.match(/<path\b/g) ?? []).length, 3);
});

test('plugin raster icon is a 180x180 RGBA PNG', () => {
  assert.deepEqual([...iconPng.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  assert.equal(iconPng.readUInt32BE(16), 180);
  assert.equal(iconPng.readUInt32BE(20), 180);
  assert.equal(iconPng[25], 6);
});

test('workbench section labels use the agreed term in both locales', () => {
  assert.match(source, /'panel\.section\.waiting': '待我处理'/);
  assert.match(source, /'panel\.section\.waiting': 'Needs you'/);
});
