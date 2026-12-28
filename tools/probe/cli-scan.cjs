const fs = require('node:fs');
const base = 'D:\\deepseek-harness\\resources\\app.asar\\dsh\\node_modules\\@deepseek-ai\\';
const p = base + 'dsh-desktop-host\\lib\\cli.js';
const lines = fs.readFileSync(p, 'utf8').split(/\r?\n/);
console.log('lines', lines.length);
lines.forEach((l, i) => { if (/headless|web|--help|help|dump-config|patch/.test(l)) console.log((i + 1) + ': ' + l.trim().slice(0, 160)); });
