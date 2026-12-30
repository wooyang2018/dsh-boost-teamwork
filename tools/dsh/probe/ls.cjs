// Usage: asar-node.ps1 -Script tools\dsh\probe\ls.cjs -ScriptArgs <asarPath>
const fs = require('node:fs');
const path = require('node:path');
const dir = process.argv[2];
const entries = fs.readdirSync(dir, { withFileTypes: true });
for (const e of entries.slice(0, 200)) console.log(e.name + (e.isDirectory() ? '/' : ''));
