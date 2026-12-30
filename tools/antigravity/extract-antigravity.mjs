// Read-only extractor for the locally installed Google Antigravity language server.
// It finds built-in prompt markers and role identifiers; it never modifies the install.
// Usage: node tools/antigravity/extract-antigravity.mjs [--out <file>] [--raw]
// The raw extracted text is proprietary Google material: keep it local, never commit it.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..');
const defaultBinary = path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Antigravity', 'resources', 'bin', 'language_server.exe');
const args = process.argv.slice(2);
const binary = args.find((a) => !a.startsWith('--')) || process.env.ANTIGRAVITY_LS || defaultBinary;
const outIdx = args.indexOf('--out');
const outFile = outIdx >= 0 ? args[outIdx + 1] : path.join(repoRoot, '.tmp', 'antigravity-extract.json');
const wantRaw = args.includes('--raw');

const info = {
  binary,
  sizeBytes: fs.statSync(binary).size,
  sha256: createHash('sha256').update(fs.readFileSync(binary)).digest('hex'),
  extractedAt: new Date().toISOString(),
  markers: {},
  roles: [],
  constants: {},
};

const text = fs.readFileSync(binary).toString('latin1');
const utf8 = fs.readFileSync(binary).toString('utf8');

const markerList = [
  'For every incoming request, you must first decide which routine to follow',
  '## Teamwork Reminder',
  'Independent post-victory auditor',
  'DeepCoder Layer 0 coding worker',
  'DeepCoder improvement coding worker',
  'DeepInvestigator investigation coordinator',
  'Your cumulative sub-agent spawn count',
  'Keep only `prompt_draft.md`',
  'Code-executing adversarial verifier',
  'Succession fires when',
];
for (const m of markerList) {
  const i = utf8.indexOf(m);
  info.markers[m] = i;
  if (i >= 0 && wantRaw) {
    info.markers[m + '#raw'] = utf8.slice(i, i + 1200).replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '\n');
  }
}

// Built-in teamwork role identifiers (ASCII names like teamwork_worker).
const roles = new Set();
for (const m of text.matchAll(/teamwork_[a-z_]+/g)) roles.add(m[0]);
info.roles = [...roles].filter((r) => !/teamwork_(projects|preview_command_disabled|prompt_|tmp|subagent|group|layer|swe|lean|judge|proof|document|write_merger|solve_merger|verify_merger|plan_merger|gate_merger|explore_merger|explore_falser|solve_falser|pipeline_updater|legacy_orchestrator|victory_auditorscript|dependencies|optimizer_victory_auditor|document_victory_auditor)/.test(r));
info.roleIdentifierCount = roles.size;

// Key constants from the official Succession Protocol text.
const succIdx = utf8.indexOf('Your cumulative sub-agent spawn count');
if (succIdx >= 0) {
  const m = /Your cumulative sub-agent spawn count\s*≥\s*\*\*(\d+)\*\*/.exec(utf8.slice(succIdx, succIdx + 200));
  if (m) info.constants.successionThreshold = Number(m[1]);
}

fs.mkdirSync(path.dirname(outFile), { recursive: true });
fs.writeFileSync(outFile, JSON.stringify(info, null, 2), 'utf8');
const { binary: b, markers, roles: list, ...summary } = info;
process.stdout.write(JSON.stringify(summary, null, 2) + '\n');
process.stdout.write(`markers: ${JSON.stringify(markers)}\n`);
process.stdout.write(`roles: ${list.join(', ')}\n`);
