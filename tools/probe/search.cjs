const fs = require('node:fs');
const p = process.argv[2];
const lines = fs.readFileSync(p, 'utf8').split(/\r?\n/);
lines.forEach((l, i) => { if (/commands\.register|defineTool|is not a function|ctx\.effect|apply\s*\(/.test(l)) console.log((i + 1) + ': ' + l.trim().slice(0, 160)); });
