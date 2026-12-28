const fs = require('node:fs');
const p = 'D:\\deepseek-harness\\resources\\app.asar\\dsh\\node_modules\\@deepseek-ai\\dsh-goal-round-driver\\src\\index.ts';
const lines = fs.readFileSync(p, 'utf8').split(/\r?\n/);
console.log(lines.slice(178, 212).join('\n'));
