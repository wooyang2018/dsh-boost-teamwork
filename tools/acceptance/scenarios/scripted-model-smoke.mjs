// Real isolated DSH + real Chromium + loopback scripted model.
// Proves model transport, tool dispatch and page rendering without claiming a real model.
import path from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createSandbox } from '../../verify/sandbox.mjs';
import { openBrowserPage } from '../drivers/browser.mjs';
import { startScriptedModel, scriptedOverlayYaml, scriptedModelEnv } from '../model/index.mjs';

const FIXTURE_MARKER = 'FIXTURE-OK-123';
const FINAL_TEXT = 'SCRIPTED_DONE';

function environmentValues(modelEnv) {
  const scrubbed = modelEnv.scrub(process.env);
  return {
    ...Object.fromEntries(Object.keys(process.env)
      .filter(key => !(key in scrubbed))
      .map(key => [key, ''])),
    ...modelEnv.env,
    DSH_TELEMETRY_DISABLED: '1',
  };
}

async function waitForComposer(page) {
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

export default {
  id: 'scripted-model-smoke',
  title: 'Real DSH Web and browser complete a scripted model tool turn',
  layer: 'scripted',
  model: { kind: 'scripted', name: 'acceptance-scripted' },
  requires: { dsh: true },
  async run(ctx) {
    const modelEnv = scriptedModelEnv();
    let model;
    try {
      model = await startScriptedModel({
        respond: ({ request }) => {
          if (request.kind !== 'main') return { kind: 'text', text: 'Scripted title' };
          const results = request.toolResults ?? [];
          if (results.length === 0 && request.offeredTools.includes('read')) {
            return {
              kind: 'tool',
              id: 'toolu_acceptance_read',
              name: 'read',
              input: { file_path: path.join(ctx.runDir, 'documents', 'deepseek-harness', 'default-workspace', 'fixture.txt') },
              expectResultContains: FIXTURE_MARKER,
            };
          }
          return { kind: 'text', text: FINAL_TEXT };
        },
      });
    } catch (error) {
      throw Object.assign(new Error(`scripted model endpoint could not start: ${error.message}`), { code: 'environment-invalid' });
    }
    ctx.defer(() => model.close());
    ctx.registerSecret(modelEnv.env.DSH_ACCEPTANCE_SCRIPTED_KEY);

    const documents = path.join(ctx.runDir, 'documents');
    const defaultWorkspace = path.join(documents, 'deepseek-harness', 'default-workspace');
    mkdirSync(defaultWorkspace, { recursive: true });
    writeFileSync(path.join(defaultWorkspace, 'fixture.txt'), `${FIXTURE_MARKER}\n`, 'utf8');

    const sandbox = createSandbox({ tarball: ctx.tarball, cli: process.env.DSH_CLI });
    ctx.defer(() => sandbox.stop());
    const overlay = path.join(sandbox.runDir, 'scripted-model.patch.yml');
    writeFileSync(overlay, scriptedOverlayYaml({ port: model.port, workspaceDirectory: documents }), 'utf8');
    await sandbox.start({ extraPatches: [overlay], env: environmentValues(modelEnv) });
    const token = new URL(sandbox.url).searchParams.get('token');
    if (token) ctx.registerSecret(token);

    const browser = await openBrowserPage({ url: sandbox.url });
    ctx.defer(() => browser.close());
    const composer = await waitForComposer(browser.page);
    await composer.fill('Inspect fixture.txt, then reply with the completion marker.');
    await composer.press('Enter');
    await browser.page.waitForFunction(
      (marker) => document.body.innerText.includes(marker),
      FINAL_TEXT,
      { timeout: 30_000 },
    );

    const facts = model.facts();
    const diagnostics = browser.diagnostics();
    const body = await browser.page.locator('body').innerText();
    const mainRequests = facts.messageRequests.filter(request => request.kind === 'main');
    const answerVisible = body.includes(FINAL_TEXT);
    const uiCitation = ctx.record('ui-observation.json', {
      answerVisible,
      diagnostics,
      pluginToolsOffered: facts.offeredTools.some(name => name === 'bt_status' || name === 'bt_submit_report'),
    });
    const modelCitation = ctx.record('model-facts.json', facts);
    const screenshot = ctx.artifactPath('scripted-model-smoke.png');
    await browser.page.screenshot({ path: screenshot, fullPage: false });

    ctx.check('model.plugin-tools', {
      title: 'The isolated host advertises the installed plugin tools to the model',
      expected: 'bt_status and bt_submit_report are present in offered tools',
      actual: {
        offered: facts.offeredTools.filter(name => name.startsWith('bt_')),
      },
      evidence: [modelCitation],
    });
    ctx.check('model.tool-roundtrip', {
      title: 'A scripted tool call receives a successful result containing the fixture marker',
      expected: { mainRequestsAtLeast: 2, toolName: 'read', resultMarkerMatched: true, resultError: false },
      actual: {
        mainRequests: mainRequests.length,
        toolUses: facts.toolUses,
        toolResults: facts.toolResults,
      },
      evidence: [modelCitation],
    });
    ctx.check('browser.answer', {
      title: 'The real browser renders the completed scripted answer without page errors',
      expected: { answerVisible: true, pageErrors: 0, consoleErrors: 0 },
      actual: {
        answerVisible,
        pageErrors: diagnostics.pageErrors,
        consoleErrors: diagnostics.console.errors,
      },
      evidence: [uiCitation, path.relative(ctx.runDir, screenshot).replace(/\\/g, '/')],
    });
  },
};
