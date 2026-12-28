// Gate report validation (spec §7).
// A `pass` must carry non-empty, traceable evidence. Auditor-class gates must cite a
// real tool execution (cmd + exitCode + stdoutSha256) that matches the recorded tool index.
import { canonical, sha256 } from './ids.js';

export const AUDITOR_KINDS = new Set(['auditor', 'victory_auditor']);
export const BLOCKING_SEVERITIES = new Set(['critical', 'high', 'blocking']);

/** Normalize an evidence item from a model-authored gate report. */
function normalizeEvidence(item) {
  if (!item || typeof item !== 'object') return null;
  return {
    seq: Number.isInteger(item.seq) ? item.seq : undefined,
    cmd: typeof item.cmd === 'string' ? item.cmd.trim() : undefined,
    exitCode: Number.isInteger(item.exitCode) ? item.exitCode : undefined,
    stdoutSha256: typeof item.stdoutSha256 === 'string' ? item.stdoutSha256 : undefined,
    stdout: typeof item.stdout === 'string' ? item.stdout : undefined,
    summary: typeof item.summary === 'string' ? item.summary : undefined,
  };
}

/**
 * @param {object} report - { verdict, findings?, evidence?, kind? }
 * @param {object} opts - { kind, toolIndex } where toolIndex maps seq -> { cmd, exitCode, stdoutSha256, stdout? }
 * @returns {{ok: boolean, errors: string[], report?: object}}
 */
export function validateGateReport(report, { kind = report?.kind, toolIndex = new Map() } = {}) {
  const errors = [];
  if (!report || typeof report !== 'object') return { ok: false, errors: ['gate report must be an object'], report: undefined };
  const verdict = report.verdict;
  if (!['pass', 'revise', 'reject'].includes(verdict)) errors.push(`invalid verdict: ${String(verdict)}`);
  const findings = Array.isArray(report.findings) ? report.findings : [];
  const evidence = (Array.isArray(report.evidence) ? report.evidence : []).map(normalizeEvidence).filter(Boolean);

  if (verdict === 'pass') {
    if (evidence.length === 0) errors.push('pass without evidence is rejected');
    if (AUDITOR_KINDS.has(kind)) {
      if (evidence.length === 0) errors.push(`${kind} pass must cite at least one executed command`);
      for (const ev of evidence) {
        if (!ev.cmd) { errors.push('auditor evidence must include cmd'); continue; }
        if (!Number.isInteger(ev.exitCode)) { errors.push(`auditor evidence for "${ev.cmd}" must include an integer exitCode`); continue; }
        if (!ev.stdoutSha256) { errors.push(`auditor evidence for "${ev.cmd}" must include stdoutSha256`); continue; }
        if (!ev.seq) { errors.push(`auditor evidence for "${ev.cmd}" must reference the tool/result seq`); continue; }
        const recorded = toolIndex.get(ev.seq);
        if (!recorded) { errors.push(`no recorded tool/result for seq ${ev.seq} (evidence must cite a real execution)`); continue; }
        if (recorded.cmd !== ev.cmd) errors.push(`cmd mismatch at seq ${ev.seq}: report says "${ev.cmd}", session log says "${recorded.cmd}"`);
        if (recorded.exitCode !== ev.exitCode) errors.push(`exitCode mismatch at seq ${ev.seq}: report says ${ev.exitCode}, log says ${recorded.exitCode}`);
        if (recorded.stdoutSha256 !== ev.stdoutSha256) errors.push(`stdoutSha256 mismatch at seq ${ev.seq}`);
      }
    }
  } else if (verdict === 'revise' || verdict === 'reject') {
    const hasBlocking = findings.some((f) => f && (BLOCKING_SEVERITIES.has(String(f.severity || '').toLowerCase()) || f.specViolation === true));
    if (!hasBlocking) errors.push(`${verdict} requires at least one blocking finding (severity critical/high or specViolation)`);
  }

  if (errors.length > 0) return { ok: false, errors, report: undefined };
  return {
    ok: true,
    errors: [],
    report: {
      kind,
      verdict,
      findings: findings.map((f) => ({
        severity: String(f?.severity || 'medium').toLowerCase(),
        specViolation: f?.specViolation === true,
        message: typeof f?.message === 'string' ? f.message : canonical(f),
        file: typeof f?.file === 'string' ? f.file : undefined,
        line: Number.isInteger(f?.line) ? f.line : undefined,
      })),
      evidence,
    },
  };
}

/** Record one tool/result into a derived index used by auditor evidence checks. */
export function recordToolResult(toolIndex, seq, cmd, exitCode, stdout) {
  const entry = { cmd, exitCode, stdoutSha256: sha256(String(stdout ?? '')), stdout: String(stdout ?? '').slice(0, 2000) };
  toolIndex.set(seq, entry);
  return entry;
}
