const fs = require('node:fs');
const p = 'D:\\deepseek-harness\\resources\\app.asar\\dsh\\node_modules\\@deepseek-ai\\dsh\\lib\\profile-boot-Dpu3FVYA.js';
const lines = fs.readFileSync(p, 'utf8').split(/\r?\n/);
console.log(lines.slice(260, 345).join('\n'));
