// Usage: asar-node.ps1 -Script tools\dsh\probe\grep.cjs -ScriptArgs <asarPath> <regex> [maxMatches] [contextLines]
// Prints matching lines (with optional N following lines) of one file inside app.asar.
const fs = require('node:fs');
const [file, pattern, maxArg, ctxArg] = process.argv.slice(2);
const re = new RegExp(pattern, 'u');
const max = Number(maxArg || 40);
const ctx = Number(ctxArg || 0);
const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
let shown = 0;
const printed = new Set();
for (let i = 0; i < lines.length && shown < max; i++) {
  if (!re.test(lines[i])) continue;
  for (let j = i; j <= Math.min(i + ctx, lines.length - 1) && shown < max; j++) {
    if (printed.has(j)) continue;
    printed.add(j);
    console.log(`${j + 1}: ${lines[j].slice(0, 260)}`);
    shown++;
  }
}
