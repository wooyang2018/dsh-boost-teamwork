// Gate report validation (spec §7).
// A `pass` must carry non-empty, traceable evidence. Auditor-class gates must cite a
// real tool execution (cmd + exitCode + stdoutSha256) that matches the recorded tool index.
import { canonical, sha256 } from './ids.js';

export const AUDITOR_KINDS = new Set(['auditor', 'victory_auditor']);
export const BLOCKING_SEVERITIES = new Set(['critical', 'high', 'blocking']);

/** Normalize an evidence item from a model-authored gate report. */
function normalizeEvidence(item) {
  if (!item || typeof item !== 'object') return null;
  // Omit undefined fields so the in-memory state equals the JSON-serialized journal replay.
  const out = {};
  if (typeof item.evidenceId === 'string' && item.evidenceId.trim()) out.evidenceId = item.evidenceId.trim();
  if (Number.isInteger(item.seq)) out.seq = item.seq;
  if (typeof item.cmd === 'string') out.cmd = item.cmd.trim();
  if (Number.isInteger(item.exitCode)) out.exitCode = item.exitCode;
  if (typeof item.stdoutSha256 === 'string') out.stdoutSha256 = item.stdoutSha256;
  if (typeof item.stdout === 'string') out.stdout = item.stdout;
  if (typeof item.summary === 'string') out.summary = item.summary;
  return out;
}

/**
 * @param {object} report - { verdict, findings?, evidence?, kind? }
 * @param {object} opts - { kind, toolIndex, ledger, requireCommandEvidence }
 *   toolIndex maps seq -> { cmd, exitCode, stdoutSha256, stdout? } (legacy auditor evidence).
 *   ledger is the run's host-recorded command evidence list ([{evidenceId, cmd, exitCode, timedOut, stdoutSha256}]).
 *   When a ledger is supplied, cited evidenceId entries must exist in it; a passing verdict for
 *   auditor kinds or when requireCommandEvidence is set must cite at least one successful command.
 * @returns {{ok: boolean, errors: string[], report?: object}}
 */
export function validateGateReport(report, { kind = report?.kind, toolIndex = new Map(), ledger = null, requireCommandEvidence = false } = {}) {
  const errors = [];
  if (!report || typeof report !== 'object') return { ok: false, errors: ['gate report must be an object'], report: undefined };
  const verdict = report.verdict;
  if (!['pass', 'revise', 'reject'].includes(verdict)) errors.push(`invalid verdict: ${String(verdict)}`);
  const findings = Array.isArray(report.findings) ? report.findings : [];
  const evidence = (Array.isArray(report.evidence) ? report.evidence : []).map(normalizeEvidence).filter(Boolean);
  const ledgerMap = Array.isArray(ledger) ? new Map(ledger.map((e) => [e.evidenceId, e])) : null;
  if (ledgerMap) {
    for (const ev of evidence) {
      if (!ev.evidenceId) continue;
      const rec = ledgerMap.get(ev.evidenceId);
      if (!rec) { errors.push(`no recorded command evidence for ${ev.evidenceId}`); continue; }
      if (ev.cmd && rec.cmd !== ev.cmd) errors.push(`cmd mismatch for ${ev.evidenceId}: report says "${ev.cmd}", ledger says "${rec.cmd}"`);
      if (Number.isInteger(ev.exitCode) && rec.exitCode !== ev.exitCode) errors.push(`exitCode mismatch for ${ev.evidenceId}: report says ${ev.exitCode}, ledger says ${rec.exitCode}`);
      if (ev.stdoutSha256 && rec.stdoutSha256 !== ev.stdoutSha256) errors.push(`stdoutSha256 mismatch for ${ev.evidenceId}`);
    }
  }
  const commandRequired = requireCommandEvidence || AUDITOR_KINDS.has(kind);

  if (verdict === 'pass') {
    if (evidence.length === 0) errors.push('pass without evidence is rejected');
    if (commandRequired && ledgerMap) {
      const ok = evidence.some((ev) => {
        const rec = ev.evidenceId ? ledgerMap.get(ev.evidenceId) : undefined;
        return !!rec && rec.exitCode === 0 && rec.timedOut !== true
          && (!ev.cmd || ev.cmd === rec.cmd)
          && (!Number.isInteger(ev.exitCode) || ev.exitCode === 0);
      });
      if (!ok) errors.push(`${kind || 'gate'} pass requires evidence from a host-recorded successful command (evidenceId with exitCode 0)`);
    } else if (AUDITOR_KINDS.has(kind)) {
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
      findings: findings.map((f) => {
        const out = {
          severity: String(f?.severity || 'medium').toLowerCase(),
          specViolation: f?.specViolation === true,
          message: typeof f?.message === 'string' ? f.message : canonical(f),
        };
        if (typeof f?.file === 'string') out.file = f.file;
        if (Number.isInteger(f?.line)) out.line = f.line;
        return out;
      }),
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
