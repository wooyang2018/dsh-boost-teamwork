// Pure helpers for the Teamwork spec/ledger acceptance scenario.
//
// The scenario runs a real isolated DSH host and a real Chromium page against a
// loopback scripted model. These helpers keep the scenario readable and are
// unit-tested without a browser or DSH. None of them inspects or stores prompt
// text: decisions use tool availability, tool results and product state only.

/** Marker stored in the scripted Teamwork prompt draft. */
export const DRAFT_MARKER = 'SPEC-LEDGER-ACCEPTANCE-DRAFT';

/** Marker stored in the SPEC.md written during the spec phase. */
export const SPEC_MARKER = 'SPEC-LEDGER-ACCEPTANCE-SPEC';

/** Goal typed through the real browser composer. */
export const GOAL = 'Add greet.mjs exporting greet(name) and greet.test.mjs verifying it, keeping node --test greet.test.mjs green with no dependencies.';

/** Canonical gate command executed in the product worktree through bt_run_command. */
export const GATE_COMMAND = 'node --test greet.test.mjs';

/** Prompt draft submitted by the scripted lead through bt_teamwork_draft. */
export const DRAFT_TEXT = [
  '# Teamwork prompt draft',
  '',
  DRAFT_MARKER,
  '',
  '## Goal',
  GOAL,
  '',
  '## Acceptance',
  '- greet("World") returns "Hello, World!".',
  '- node --test greet.test.mjs exits 0 without installing dependencies.',
  '',
].join('\n');

/** SPEC.md content written by the scripted spec miner. */
export const SPEC_TEXT = [
  '# SPEC',
  '',
  SPEC_MARKER,
  '',
  '## Requirements',
  '- The repository keeps greet.mjs exporting greet(name) and greet.test.mjs covering it.',
  '- `node --test greet.test.mjs` passes without external dependencies.',
  '',
].join('\n');

/** Module written by the scripted worker. */
export const GREETING_MODULE = [
  'export function greet(name) {',
  '  return `Hello, ${name}!`;',
  '}',
  '',
].join('\n');

/** Node test written by the scripted worker. */
export const GREETING_TEST = [
  "import test from 'node:test';",
  "import assert from 'node:assert/strict';",
  "import { greet } from './greet.mjs';",
  '',
  "test('greets by name', () => {",
  "  assert.equal(greet('World'), 'Hello, World!');",
  '});',
  '',
].join('\n');

/**
 * Child environment for the isolated DSH host: every provider credential variable
 * removed by `modelEnv.scrub` is explicitly overridden to an empty string in the
 * child, and the loopback provider's dummy key is added. Real values are never
 * copied into child log output.
 */
export function environmentValues(modelEnv, source = process.env) {
  const scrubbed = modelEnv.scrub(source);
  return {
    ...Object.fromEntries(Object.keys(source)
      .filter(key => !(key in scrubbed))
      .map(key => [key, ''])),
    ...modelEnv.env,
    DSH_TELEMETRY_DISABLED: '1',
  };
}

/** Wait for the conversation composer to be interactive, dismissing the preview notice. */
export async function waitForComposer(page) {
  await page.waitForFunction(() => {
    const buttons = [...document.querySelectorAll('button')];
    const notice = buttons.some(button => /^(继续|Continue)$/u.test(button.textContent?.trim() ?? '') && !button.disabled);
    const composer = document.querySelector('[data-composer-input]');
    return notice || (composer !== null
      && composer.getAttribute('contenteditable') === 'true'
      && composer.closest('[inert]') === null);
  }, null, { timeout: 30_000 });
  const notice = page.getByRole('button', { name: /^(继续|Continue)$/u }).first();
  if (await notice.isVisible().catch(() => false)) await notice.click();
  const composer = page.locator('[data-composer-input]').first();
  await composer.waitFor({ state: 'visible', timeout: 30_000 });
  await page.waitForFunction((element) => element.getAttribute('contenteditable') === 'true'
    && element.closest('[inert]') === null, await composer.elementHandle(), { timeout: 30_000 });
  return composer;
}

/**
 * Poll a synchronous or async reader until the predicate accepts its value.
 * Bounded by `timeoutMs`; throws a labelled error on expiry.
 */
export async function waitFor(read, accept, { timeoutMs = 30_000, intervalMs = 100, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let value;
    try { value = await read(); } catch { value = undefined; }
    if (accept(value)) return value;
    if (Date.now() >= deadline) {
      const error = new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
      error.code = 'ACCEPTANCE_WAIT_TIMEOUT';
      throw error;
    }
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
}

function toolResultText(block) {
  if (typeof block?.content === 'string') return block.content;
  if (!Array.isArray(block?.content)) return '';
  return block.content
    .filter(part => part && part.type === 'text' && typeof part.text === 'string')
    .map(part => part.text)
    .join('\n');
}

/**
 * Tool results that arrived in the newest user message (the pending tool-result
 * turn). Earlier history is ignored, so a fresh user notice is distinguishable
 * from a tool-result continuation without matching prompt text.
 */
export function lastToolResults(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return [];
  const last = messages[messages.length - 1];
  if (!last || last.role !== 'user' || !Array.isArray(last.content)) return [];
  const results = [];
  for (const block of last.content) {
    if (!block || block.type !== 'tool_result' || typeof block.tool_use_id !== 'string') continue;
    results.push({
      toolUseId: block.tool_use_id,
      isError: block.is_error === true,
      text: toolResultText(block),
    });
  }
  return results;
}

/** Extract the Teamwork run id from a bt_status tool result. */
export function parseRunIdFromStatus(text) {
  const match = /"id"\s*:\s*"(teamwork-[A-Za-z0-9_-]+)"/.exec(String(text ?? ''));
  return match ? match[1] : null;
}

/** Extract the accepted draft state and hash from a bt_teamwork_draft tool result. */
export function parseDraftResult(text) {
  const value = String(text ?? '');
  const hash = /promptDraftHash=([a-f0-9]{64})/.exec(value)?.[1] ?? null;
  const state = /state=([a-z_]+)/.exec(value)?.[1] ?? null;
  return { hash, state };
}

/** Extract the host-issued evidence id and exit code from a bt_run_command result. */
export function parseCommandEvidence(text) {
  const match = /evidenceId=(ev-\d+)\s+exitCode=(-?\d+|null)/.exec(String(text ?? ''));
  if (!match) return null;
  return {
    evidenceId: match[1],
    exitCode: match[2] === 'null' ? null : Number(match[2]),
  };
}

/** Final assistant text containing exactly one native action-card fence. */
export function actionCardText({ summary, runId, promptDraftHash }) {
  const card = {
    action: 'boost-teamwork-decision',
    title: 'Approve the scripted Teamwork draft',
    brief: 'Approve the draft to create an isolated Git worktree and start the spec and gate phases.',
    details: { runId, decision: 'draft-approval', promptDraftHash },
  };
  return `${summary}\n\n\`\`\`action-card\n${JSON.stringify(card)}\n\`\`\`\n`;
}

/** A valid single-milestone orchestrator plan report (JSON text for bt_submit_report). */
export function planReportJson() {
  return JSON.stringify({
    milestones: [{
      id: 'M1',
      title: 'Implement the greeting module and its test',
      ownedFiles: ['greet.mjs', 'greet.test.mjs'],
      dependsOn: [],
    }],
  });
}

/**
 * A passing gate report (JSON text for bt_submit_report). Without command
 * evidence the report is only valid for roles that do not require a host-recorded
 * command; command evidence must come from a real bt_run_command result.
 */
export function gateReportJson(evidence, label = 'independent review') {
  const items = evidence
    ? [evidence]
    : [{ summary: `${label} found no blocking issue in the available artifacts.` }];
  return JSON.stringify({ verdict: 'pass', findings: [], evidence: items });
}
