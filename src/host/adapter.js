// Host adapter: dispatch a role prompt as a continuable subagent activation through
// ctx.subagents.startActivation, and wake the lead agent with followup. All failures are
// reported as data; the engine records them and escalates to a human gate.
import { createUserMessage } from './message.js';
import { BOOST, TEAMWORK } from '../prompts/roles.js';

const PROMPTS = { ...BOOST, ...TEAMWORK };

/** Roles that must never write repository source files. */
export const READ_ONLY_ROLES = new Set(['teamwork_explorer', 'teamwork_reviewer', 'teamwork_challenger', 'teamwork_auditor', 'teamwork_victory_auditor', 'boost_falsifier_worker']);

/** Tools denied to read-only children: file edits, shell execution and sub-delegation. */
export const READ_ONLY_DENY_TOOLS = new Set([
  'write', 'edit', 'apply_patch', 'read_image_writer', 'str_replace_editor', 'str_replace_based_edit_tool',
  'pwsh', 'bash', 'shell', 'terminal_send', 'terminal_open',
  'subagent', 'subagent_fork', 'send_message', 'plugin_manager', 'enter_worktree', 'exit_worktree',
  'write_file', 'edit_file', 'replace_in_file', 'delete_file',
]);

/** Short aliases produced by activationName for read-only roles. */
export const READ_ONLY_ALIASES = new Set(['falsifier', 'explorer', 'reviewer', 'challenger', 'auditor', 'victory-auditor']);

/** Role-name prefix -> read-only. Matches `<role>-<runId>-...` and `<alias>-<nonce>-<tag>`. */
export function isReadOnlyDispatch(name) {
  if (!name) return false;
  for (const role of READ_ONLY_ROLES) {
    if (name === role || name.startsWith(`${role}-`) || name.startsWith(`${role}:`)) return true;
  }
  const alias = /^([a-z-]+)-[a-z0-9]{4,8}(?:-|$)/.exec(name);
  if (alias && READ_ONLY_ALIASES.has(alias[1])) return true;
  return false;
}

export class HostAdapter {
  constructor(ctx, options = {}) {
    this.ctx = ctx;
    this.options = options; // { provider, roles: { role: { model, reasoningEffort } } }
  }

  subagents() { return this.ctx.get('subagents'); }

  /** Build the role prompt for a dispatch with concrete placeholders substituted. */
  promptFor(role, vars = {}) {
    const template = PROMPTS[role];
    if (!template) return undefined;
    return template.replace(/\{\{(\w+)\}\}/g, (_m, k) => (vars[k] !== undefined ? String(vars[k]) : `{{${k}}}`));
  }

  /**
   * Start one activation and wait for its terminal result.
   * Returns { activationId, childId, status, summary, stopReason }.
   * The child runs with the prompt as its first user turn; it may resume later via sendMessage.
   */
  async activate({ role, prompt, parent, name, cwd, agentOptions, maxDepth, signal, onStarted }) {
    const subagents = this.subagents();
    if (!subagents) return { activationId: undefined, status: 'error', summary: 'subagents service unavailable' };
    const provider = this.options.provider || 'spawn';
    const roleCfg = this.options.roles?.[role] || {};
    const text = prompt || this.promptFor(role) || `Role: ${role}`;
    const options = { ...(agentOptions || {}), ...(roleCfg.model ? { model: roleCfg.model } : {}), ...(roleCfg.reasoningEffort ? { reasoningEffort: roleCfg.reasoningEffort } : {}) };
    const ac = new AbortController();
    const abort = () => ac.abort();
    signal?.addEventListener('abort', abort, { once: true });
    try {
      const activation = await subagents.startActivation({
        provider, label: role, ...(name ? { name } : {}), delivery: 'parent',
        prompt: [{ type: 'text', text }], parent,
        ...(cwd ? { cwd } : {}),
        ...(Object.keys(options).length ? { agentOptions: options } : {}),
        // Leave the depth budget to the host runtime unless the caller asks for a
        // specific cap: DSH treats maxDepth as an absolute cap (default 1) and a
        // top-level activation is already depth 1, so passing 0 always fails.
        ...(maxDepth !== undefined ? { maxDepth } : {}),
        signal: ac.signal,
      });
      onStarted?.({ childId: activation.childId, name: activation.name, role });
      // Read-only enforcement on the child's own scoped context: remove write/exec/delegation tools.
      let disposeRestrict;
      if (READ_ONLY_ROLES.has(role)) {
        try {
          const agents = this.ctx.get('agents');
          const child = agents?.get?.(activation.childId);
          const tools = this.ctx.get('tools');
          if (child?.ctx && tools?.restrict) {
            const d = tools.restrict.call(child.ctx, { deny: [...READ_ONLY_DENY_TOOLS] });
            disposeRestrict = d;
          }
        } catch (e) {
          this.ctx.logger?.warn?.(`[boost-teamwork] read-only restriction failed for ${role}: ${e?.message || e}`);
        }
      }
      let res;
      try {
        res = await activation.result;
      } finally {
        try { disposeRestrict?.(); } catch { /* ignore */ }
        await activation.dispose?.().catch(() => undefined);
      }
      const summary = (res.output || []).filter((b) => b.type === 'text').map((b) => b.text).join('\n');
      return {
        activationId: activation.childId,
        status: res.stopReason === 'completed' ? 'completed' : 'error',
        summary: summary.slice(0, 20000),
        stopReason: res.stopReason,
      };
    } catch (e) {
      return { activationId: undefined, status: 'error', summary: `activation failed: ${e?.message || e}`, stopReason: 'error' };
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
