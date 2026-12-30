// Host adapter: dispatch a role prompt as a continuable subagent activation through
// ctx.subagents.startActivation, collect structured reports submitted by the child,
// and wake the lead agent with followup. All failures are reported as data.
import { createUserMessage } from './message.js';
import { BOOST, TEAMWORK } from '../prompts/roles.js';
import { parseReportJson, validateReport } from '../kernel/reports.js';

const PROMPTS = { ...BOOST, ...TEAMWORK };

// Tool groups. "Read-only" means the child may not modify source files; whether it may
// still EXECUTE commands (to run tests / probes) depends on the role class.
export const NO_WRITE_TOOLS = new Set([
  'write', 'edit', 'apply_patch', 'read_image_writer', 'str_replace_editor', 'str_replace_based_edit_tool',
  'write_file', 'edit_file', 'replace_in_file', 'delete_file',
]);
export const NO_EXEC_TOOLS = new Set(['pwsh', 'bash', 'shell', 'terminal_send', 'terminal_open']);
export const NO_DELEGATE_TOOLS = new Set([
  'subagent', 'subagent_fork', 'send_message', 'plugin_manager', 'enter_worktree', 'exit_worktree',
]);

/** Per-role tool policy. Roles not listed are unrestricted implementers/planners. */
export const ROLE_POLICIES = {
  // Read-only, no execution: pure review roles.
  teamwork_reviewer: { exec: false, deny: [...NO_WRITE_TOOLS, ...NO_EXEC_TOOLS, ...NO_DELEGATE_TOOLS] },
  teamwork_spec_reviewer: { exec: false, deny: [...NO_WRITE_TOOLS, ...NO_EXEC_TOOLS, ...NO_DELEGATE_TOOLS] },
  // Verification roles: may execute tests/probes, must not edit tracked files or delegate.
  teamwork_test_writer: { exec: true, deny: [...NO_WRITE_TOOLS, ...NO_DELEGATE_TOOLS] },
  teamwork_challenger: { exec: true, deny: [...NO_WRITE_TOOLS, ...NO_DELEGATE_TOOLS] },
  teamwork_victory_auditor: { exec: true, deny: [...NO_WRITE_TOOLS, ...NO_DELEGATE_TOOLS] },
  boost_falsifier_worker: { exec: true, deny: [...NO_WRITE_TOOLS, ...NO_DELEGATE_TOOLS] },
};

const ALIAS_ROLE = {
  reviewer: 'teamwork_reviewer',
  'test-writer': 'teamwork_test_writer',
  challenger: 'teamwork_challenger',
  'spec-reviewer': 'teamwork_spec_reviewer',
  'victory-auditor': 'teamwork_victory_auditor',
  falsifier: 'boost_falsifier_worker',
};

export function policyForRole(role) {
  const p = ROLE_POLICIES[role];
  return p ? { exec: p.exec, deny: new Set(p.deny) } : undefined;
}

export function denyToolsForRole(role) {
  return new Set(ROLE_POLICIES[role]?.deny || []);
}

/** Resolve a restricted role from a dispatch/activation name, or undefined. */
export function restrictedRoleOf(name) {
  if (!name) return undefined;
  for (const role of Object.keys(ROLE_POLICIES)) {
    if (name === role || name.startsWith(`${role}-`) || name.startsWith(`${role}:`)) return role;
  }
  const alias = /^([a-z-]+)-[a-z0-9]{4,8}(?:-|$)/.exec(name);
  if (alias && ALIAS_ROLE[alias[1]]) return ALIAS_ROLE[alias[1]];
  return undefined;
}

export function isReadOnlyDispatch(name) {
  const role = restrictedRoleOf(name);
  return !!role && (ROLE_POLICIES[role]?.deny?.length || 0) > 0;
}

export class HostAdapter {
  constructor(ctx, options = {}) {
    this.ctx = ctx;
    this.options = options; // { provider, roles: { role: { model, reasoningEffort } } }
    this.guardReady = options.guardReady === true;
    // childId -> { runId, role, kind: 'plan'|'gate', report? }
    this.pendingReports = new Map();
  }

  /** The host installs a synchronous tool guard before any activation; see index.js. */
  markGuardReady(ready) { this.guardReady = !!ready; }

  subagents() { return this.ctx.get('subagents'); }

  /** Build the role prompt for a dispatch with concrete placeholders substituted. */
  promptFor(role, vars = {}) {
    const template = PROMPTS[role];
    if (!template) return undefined;
    return template.replace(/\{\{(\w+)\}\}/g, (_m, k) => (vars[k] !== undefined ? String(vars[k]) : `{{${k}}}`));
  }

  /**
   * Called by the `bt_submit_report` host tool. Validates the report and stores the
   * normalized version for the active dispatch; the last valid report wins.
   */
  submitReport(agentId, runId, jsonText, opts = {}) {
    const slot = this.pendingReports.get(String(agentId));
    if (!slot) return { ok: false, errors: ['not an active orchestration dispatch'] };
    if (String(runId) !== String(slot.runId)) return { ok: false, errors: ['run_id does not match this dispatch'] };
    const parsed = parseReportJson(jsonText);
    if (!parsed.ok) return { ok: false, errors: parsed.errors };
    const requireCommandEvidence = opts.requireCommandEvidence === true
      || slot.role === 'teamwork_victory_auditor'
      || (slot.role === 'teamwork_test_writer' && parsed.value?.verdict === 'pass');
    const validated = validateReport({
      kind: slot.kind, role: slot.role, payload: parsed.value,
      ledger: opts.ledger ?? null, requireCommandEvidence,
    });
    if (!validated.ok) return { ok: false, errors: validated.errors };
    slot.report = validated.report;
    return { ok: true, kind: slot.kind, report: validated.report };
  }

  /** Look up the active dispatch slot for a child agent (used by the command-evidence tool). */
  pendingDispatch(agentId) {
    return this.pendingReports.get(String(agentId));
  }

  /**
   * Start one activation and wait for its terminal result.
   * Returns { activationId, status, summary, stopReason, report? }.
   */
  async activate({ role, prompt, parent, name, cwd, agentOptions, maxDepth, signal, onStarted, runId, reportKind, phase, milestone }) {
    const subagents = this.subagents();
    if (!subagents) return { activationId: undefined, status: 'error', summary: 'subagents service unavailable' };
    const policy = policyForRole(role);
    // Fail closed: a restricted role never starts unless the synchronous guard is installed.
    if (policy && policy.deny.size > 0 && !this.guardReady) {
      return { activationId: undefined, status: 'error', summary: 'read-only guard unavailable; refusing restricted activation' };
    }
    const provider = this.options.provider || 'spawn';
    const roleCfg = this.options.roles?.[role] || {};
    const text = prompt || this.promptFor(role) || `Role: ${role}`;
    const options = { ...(agentOptions || {}), ...(roleCfg.model ? { model: roleCfg.model } : {}), ...(roleCfg.reasoningEffort ? { reasoningEffort: roleCfg.reasoningEffort } : {}) };
    const ac = new AbortController();
    const abort = () => ac.abort();
    signal?.addEventListener('abort', abort, { once: true });
    let childId;
    let disposeRestrict;
    let reportSlot;
    try {
      const activation = await subagents.startActivation({
        provider, label: role, ...(name ? { name } : {}), delivery: 'parent',
        prompt: [{ type: 'text', text }], parent,
        ...(cwd ? { cwd } : {}),
        ...(Object.keys(options).length ? { agentOptions: options } : {}),
        ...(maxDepth !== undefined ? { maxDepth } : {}),
        signal: ac.signal,
      });
      childId = activation.childId;
      onStarted?.({ childId, name: activation.name, role });
      // Register the structured-report slot immediately after the child exists.
      if (reportKind && runId && childId) {
        reportSlot = {
          runId: String(runId), role, kind: reportKind, report: undefined,
          cwd: cwd || undefined, phase: phase || null, milestone: milestone ?? null,
        };
        this.pendingReports.set(String(childId), reportSlot);
      }
      // Enforce the role policy on the child's own scoped context BEFORE awaiting its result.
      if (policy && policy.deny.size > 0) {
        try {
          const agents = this.ctx.get('agents');
          const child = agents?.get?.(childId);
          // `tools.restrict(filter)` reads the scope from the service's bound
          // context. It must be invoked through the child's scoped context, not
          // rebound onto the Context object (which has no `.ctx` and throws).
          const scopedTools = child?.ctx?.tools;
          if (!child?.ctx || typeof scopedTools?.restrict !== 'function') throw new Error('scoped child context or tools.restrict unavailable');
          disposeRestrict = scopedTools.restrict({ deny: [...policy.deny] });
        } catch (e) {
          // Fail closed: never run a restricted child without the restriction applied.
          try { activation.interrupt?.({ kind: 'user' }); } catch { /* ignore */ }
          try { await activation.dispose?.(); } catch { /* ignore */ }
          try { activation.result?.catch?.(() => undefined); } catch { /* ignore */ }
          this.pendingReports.delete(String(childId));
          return {
            activationId: childId, status: 'error', stopReason: 'error',
            summary: `read-only restriction failed for ${role}: ${e?.message || e}`,
          };
        }
      }
      let res;
      try {
        res = await activation.result;
      } finally {
        try { disposeRestrict?.(); } catch { /* ignore */ }
        this.pendingReports.delete(String(childId));
        await activation.dispose?.().catch(() => undefined);
      }
      const summary = (res.output || []).filter((b) => b.type === 'text').map((b) => b.text).join('\n');
      const out = {
        activationId: childId,
        status: res.stopReason === 'completed' ? 'completed' : 'error',
        summary: summary.slice(0, 20000),
        stopReason: res.stopReason,
      };
      const report = reportSlot?.report;
      if (report) out.report = report;
      return out;
    } catch (e) {
      if (childId) this.pendingReports.delete(String(childId));
      return { activationId: childId, status: 'error', summary: `activation failed: ${e?.message || e}`, stopReason: 'error' };
    } finally {
      signal?.removeEventListener('abort', abort);
    }
  }

  /** Wake the lead agent with a follow-up turn (host-initiated). */
  wakeLead(agent, text) {
    try {
      agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }));
      return true;
    } catch (e) {
      this.ctx.logger?.warn?.(`[boost-teamwork] wakeLead failed: ${e?.message || e}`);
      return false;
    }
  }

  notifyHuman(agent, text) { return this.wakeLead(agent, text); }
}
