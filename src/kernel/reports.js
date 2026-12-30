// Structured report contract for Teamwork plan and gate decisions.
// Reports are submitted through the host tool `bt_submit_report` (or, as a
// strict fallback, as exactly one ```bt-report fenced JSON block in the final
// message). Parsing is strict and validation is fail-closed: a missing or
// malformed report is never interpreted as a passing verdict.
import { validateMilestones } from './teamwork.mjs';
import { validateGateReport } from './evidence.js';

/** Parse a report JSON text into a plain object. Arrays and scalars are rejected. */
export function parseReportJson(text) {
  if (typeof text !== 'string' || !text.trim()) return { ok: false, errors: ['report JSON text is required'] };
  let value;
  try { value = JSON.parse(text); } catch (e) { return { ok: false, errors: [`invalid report JSON: ${e.message}`] }; }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { ok: false, errors: ['report JSON must be an object'] };
  return { ok: true, value };
}

/** Extract the single ```bt-report fenced JSON block from a summary. Strict: no brace scanning. */
export function parseStrictReport(summary) {
  if (typeof summary !== 'string' || !summary) return { ok: false, errors: ['missing structured report'] };
  const blocks = [...summary.matchAll(/```bt-report[ \t]*\r?\n([\s\S]*?)\r?\n```/g)].map((m) => m[1]);
  if (blocks.length === 0) return { ok: false, errors: ['missing bt-report fenced block'] };
  if (blocks.length > 1) return { ok: false, errors: ['exactly one bt-report fenced block is allowed'] };
  return parseReportJson(blocks[0]);
}

/**
 * Validate and normalize a structured report.
 * @param {{ kind: 'plan'|'gate', role?: string, payload: unknown, ledger?: Array, requireCommandEvidence?: boolean }} input
 */
export function validateReport({ kind, role, payload, ledger = null, requireCommandEvidence = false }) {
  if (kind === 'plan') {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload) || !Array.isArray(payload.milestones)) {
      return { ok: false, errors: ['plan report must be an object with a milestones array'] };
    }
    const errors = validateMilestones(payload.milestones);
    if (errors.length > 0) return { ok: false, errors };
    return {
      ok: true,
      errors: [],
      report: {
        milestones: payload.milestones.map((m) => ({
          id: m.id,
          title: m.title,
          ownedFiles: m.ownedFiles,
          dependsOn: Array.isArray(m.dependsOn) ? m.dependsOn : [],
        })),
      },
    };
  }
  if (kind === 'gate') {
    const res = validateGateReport(payload, { kind: role, ledger, requireCommandEvidence });
    if (!res.ok) return { ok: false, errors: res.errors };
    return { ok: true, errors: [], report: res.report };
  }
  return { ok: false, errors: [`unknown report kind: ${String(kind)}`] };
}
