// Teamwork artifact bus + frozen-file hashing.
// Isolation is Git-worktree only (see ./worktree.js); this module no longer
// copies project directories.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

export function sha256File(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/** Slugify a goal/project name into a safe directory name. */
export function slugify(name) {
  const s = String(name || '').trim().toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);
  return s || 'project';
}

/**
 * Create the `.agents/teamwork/` artifact bus directories under `root`.
 * Returns the `dirs` map consumed by writeRunArtifacts/appendDispatch.
 */
export function ensureArtifactDirs(root) {
  const tw = path.join(root, '.agents', 'teamwork');
  const dirs = { tw };
  for (const [k, rel] of Object.entries({
    interviewer: 'interviewer', orchestrator: 'orchestrator', explorers: 'explorers',
    workers: 'workers', gates: 'gates', probes: 'gates/probes', auditor: 'auditor',
  })) {
    dirs[k] = path.join(tw, rel);
    fs.mkdirSync(dirs[k], { recursive: true });
  }
  return dirs;
}

/** Write the artifact bus files for a run. Returns paths. */
export function writeRunArtifacts(dirs, { request, spec, briefing, projectPlan, progress, handoff }) {
  const out = {};
  const write = (key, file, content) => { if (content !== undefined) { fs.writeFileSync(file, content, 'utf8'); out[key] = file; } };
  write('originalRequest', path.join(dirs.tw, 'ORIGINAL_REQUEST.md'), request);
  write('briefing', path.join(dirs.tw, 'BRIEFING.md'), briefing);
  write('promptDraft', path.join(dirs.interviewer, 'prompt_draft.md'), spec);
  write('projectPlan', path.join(dirs.orchestrator, 'PROJECT.md'), projectPlan);
  write('progress', path.join(dirs.orchestrator, 'PROGRESS.md'), progress);
  write('handoff', path.join(dirs.orchestrator, 'handoff.md'), handoff);
  return out;
}

/** Append a timestamped line to orchestrator/dispatch.md (append-only). */
export function appendDispatch(dirs, line) {
  const file = path.join(dirs.orchestrator, 'dispatch.md');
  fs.appendFileSync(file, `- ${new Date().toISOString()} ${line}\n`, 'utf8');
  return file;
}

/** Record baseline hashes for frozen files. */
export function recordFrozenHashes(root, files) {
  const out = {};
  for (const f of files || []) {
    const p = path.isAbsolute(f) ? f : path.join(root, f);
    out[f] = fs.existsSync(p) ? sha256File(p) : null;
  }
  return out;
}

export function verifyFrozenHashes(root, baseline) {
  const errors = [];
  for (const [f, hash] of Object.entries(baseline || {})) {
    const p = path.isAbsolute(f) ? f : path.join(root, f);
    if (!fs.existsSync(p)) { errors.push(`frozen file missing: ${f}`); continue; }
    if (sha256File(p) !== hash) errors.push(`frozen file changed: ${f}`);
  }
  return { ok: errors.length === 0, errors };
}
