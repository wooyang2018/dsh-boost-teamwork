const fs = require('node:fs');
const p = 'D:\\deepseek-harness\\resources\\app.asar\\dsh\\node_modules\\@deepseek-ai\\dsh-desktop-host\\lib\\cli.js';
console.log(fs.readFileSync(p, 'utf8'));
