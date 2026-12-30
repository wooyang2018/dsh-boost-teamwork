import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
// Workflow content is compared with LF-based expressions. Git may check the
// same files out with CRLF on Windows, so normalize only the test input.
const CI = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8').replace(/\r\n/g, '\n');
const RELEASE = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'release.yml'), 'utf8').replace(/\r\n/g, '\n');

function extractJob(workflow, name) {
  const lines = workflow.split(/\r?\n/);
  const start = lines.findIndex((line) => line === `  ${name}:`);
  assert.notEqual(start, -1, `job ${name} must exist`);
  let end = lines.length;
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (/^  [A-Za-z0-9_-]+:\s*$/.test(line) || (line !== '' && !/^\s/.test(line))) {
      end = index;
      break;
    }
  }
  return lines.slice(start, end).join('\n');
}

function extractStep(jobText, name) {
  const lines = jobText.split(/\r?\n/);
  const prefix = `      - name: ${name}`;
  const start = lines.findIndex((line) => line === prefix);
  assert.notEqual(start, -1, `step ${name} must exist`);
  let end = lines.length;
  for (let index = start + 1; index < lines.length; index += 1) {
    if (lines[index].startsWith('      - ')) {
      end = index;
      break;
    }
  }
  return lines.slice(start, end).join('\n');
}

function extractSteps(jobText) {
  const lines = jobText.split(/\r?\n/);
  const starts = [];
  lines.forEach((line, index) => {
    if (line.startsWith('      - ')) starts.push(index);
  });
  return starts.map((start, index) => {
    const end = index + 1 < starts.length ? starts[index + 1] : lines.length;
    return lines.slice(start, end).join('\n');
  });
}

function runBlocks(text) {
  const lines = text.split(/\r?\n/);
  const blocks = [];
  for (let index = 0; index < lines.length; index += 1) {
    const match = /^(\s*)run:\s*(.*)$/.exec(lines[index]);
    if (match === null) continue;
    const value = match[2].trim();
    if (value === '|' || value === '|-') {
      const baseIndent = match[1].length;
      const script = [];
      let cursor = index + 1;
      while (cursor < lines.length) {
        const line = lines[cursor];
        if (line.trim() === '') {
          script.push(line);
          cursor += 1;
          continue;
        }
        const indent = /^\s*/.exec(line)[0].length;
        if (indent <= baseIndent) break;
        script.push(line);
        cursor += 1;
      }
      blocks.push(script.join('\n'));
      index = cursor - 1;
    } else if (value !== '') {
      blocks.push(value);
    }
  }
  return blocks;
}

function assertFailClosedBeforeWrite(text, marker) {
  assert.match(text, /set \+e/);
  assert.match(text, /status=\$\?/);
  assert.match(text, /case "\$status" in/);
  assert.match(text, /1\) echo "::error::[^\n]+refusing to publish or resume/);
  assert.match(text, /2\) echo "::error::[^\n]+refusing to publish/);
  assert.match(text, /3\) echo "::error::[^\n]+refusing to publish/);
  assert.match(text, /\*\) echo "::error::Unexpected check-registry exit code/);
  assert.ok(text.includes(marker));
}

test('CI pins pnpm and Node 24, installs frozen, runs docs/tests/pack verification, and never publishes or runs DSH checks', () => {
  assert.match(CI, /name: CI/);
  assert.match(CI, /^on:\n  push:\n    branches: \[main\]\n  pull_request:\n    branches: \[main\]/m);
  const beforeJobs = CI.split(/\njobs:/)[0];
  assert.match(beforeJobs, /permissions:\n  contents: read/);
  assert.doesNotMatch(beforeJobs, /\bwrite\b/);

  const testJob = extractJob(CI, 'test');
  assert.match(testJob, /pnpm\/action-setup@v4/);
  assert.match(testJob, /version: 12\.11\.2/);
  assert.match(testJob, /actions\/setup-node@v4/);
  assert.match(testJob, /node-version: '24'/);
  assert.match(testJob, /pnpm install --frozen-lockfile/);

  const order = [
    'uses: actions/checkout@v4',
    'uses: pnpm/action-setup@v4',
    'uses: actions/setup-node@v4',
    'pnpm install --frozen-lockfile',
    'node tools/check-docs.mjs',
    'node --test tests/*.test.mjs',
    'node tools/pack/verify-pack.mjs',
  ].map((needle) => {
    const position = testJob.indexOf(needle);
    assert.notEqual(position, -1, `CI must run ${needle}`);
    return position;
  });
  assert.deepEqual(order, [...order].sort((left, right) => left - right));

  assert.doesNotMatch(CI, /\b(?:npm|pnpm)\s+publish\b/);
  assert.doesNotMatch(CI, /check:compat|pnpm acceptance|tools\/acceptance|DSH_CLI|dsh plugin/);
  assert.doesNotMatch(CI, /workflow_dispatch/);
});

test('release triggers on version tags and on explicit workflow_dispatch with required tag and dist_tag inputs', () => {
  assert.match(RELEASE, /^on:\n  push:\n    tags: \['v\*'\]\n  workflow_dispatch:\n    inputs:\n      tag:\n        description: '[^']+'\n        required: true\n        type: string\n      dist_tag:\n        description: '[^']+'\n        required: true\n        type: string/m);
  assert.match(RELEASE, /github\.event\.inputs\.tag \|\| github\.ref_name/);
  assert.match(RELEASE, /github\.event\.inputs\.dist_tag \|\| 'latest'/);
  assert.doesNotMatch(RELEASE, /^\s+pull_request:/m);
});

test('workflow permissions are least privilege and write permissions exist only in the release environment job', () => {
  const ciBeforeJobs = CI.split(/\njobs:/)[0];
  assert.match(ciBeforeJobs, /permissions:\n  contents: read/);
  assert.doesNotMatch(ciBeforeJobs, /\bwrite\b/);

  const releaseBeforeJobs = RELEASE.split(/\njobs:/)[0];
  assert.match(releaseBeforeJobs, /permissions:\n  contents: read/);
  assert.doesNotMatch(releaseBeforeJobs, /\bwrite\b/);

  const build = extractJob(RELEASE, 'build');
  const publish = extractJob(RELEASE, 'publish');
  assert.match(build, /permissions:\n      contents: read/);
  assert.doesNotMatch(build, /contents: write|id-token: write|actions: write/);
  assert.match(publish, /needs: build/);
  assert.match(publish, /environment: release/);
  assert.match(publish, /permissions:\n      contents: write\n      id-token: write\n/);
  assert.doesNotMatch(publish, /permissions:\n      contents: read/);
  assert.equal((RELEASE.match(/contents: write/g) ?? []).length, 1);
  assert.equal((RELEASE.match(/id-token: write/g) ?? []).length, 1);
});

test('release inputs pass through env, are validated with release tools, and never appear as expressions inside run scripts', () => {
  const blocks = runBlocks(RELEASE);
  assert.ok(blocks.length >= 15, `expected many release run blocks, got ${blocks.length}`);
  for (const block of blocks) {
    assert.equal(block.includes('${{'), false, 'run scripts must not contain GitHub expressions');
    assert.equal(block.includes('${{ github.'), false);
    assert.match(block, /set -euo pipefail/, 'multiline bash scripts must use strict mode');
  }
  for (const jobName of ['build', 'publish']) {
    for (const step of extractSteps(extractJob(RELEASE, jobName))) {
      if (/^\s*run:\s*\|/m.test(step)) assert.match(step, /shell: bash/, `multiline run block in ${jobName} must declare shell: bash`);
    }
  }
  const build = extractJob(RELEASE, 'build');
  const publish = extractJob(RELEASE, 'publish');
  const validateIndex = build.indexOf('Validate release tag and dist-tag');
  const preflightIndex = build.indexOf('Run release preflight');
  assert.ok(validateIndex !== -1 && preflightIndex !== -1 && validateIndex < preflightIndex);
  assert.match(extractStep(build, 'Validate release tag and dist-tag'), /parseReleaseTag[\s\S]*resolveDistTag/);
  assert.match(extractStep(build, 'Run release preflight'), /--tag "\$RELEASE_TAG" --dist-tag "\$RELEASE_DIST_TAG"/);
  assert.match(extractStep(publish, 'Validate release inputs and artifact identity'), /parseReleaseTag[\s\S]*resolveDistTag/);
  assert.match(extractStep(publish, 'Validate release inputs and artifact identity'), /TARBALL_NAME !== `dsh-boost-teamwork-\$\{version\}\.tgz`/);
});

test('build job checks out the tag, runs preflight, and uploads only the verified preflight tarball artifact', () => {
  const build = extractJob(RELEASE, 'build');
  const checkout = extractStep(build, 'Check out release tag');
  assert.match(checkout, /uses: actions\/checkout@v4/);
  // `with:` cannot rely on step env; select the tag with an allowed context.
  assert.match(checkout, /ref: \$\{\{ github\.event_name == 'workflow_dispatch' && github\.event\.inputs\.tag \|\| github\.ref \}\}/);
  assert.match(checkout, /persist-credentials: false/);
  assert.match(build, /pnpm\/action-setup@v4/);
  assert.match(build, /version: 12\.11\.2/);
  assert.match(build, /node-version: '24'/);
  assert.match(build, /pnpm install --frozen-lockfile/);

  const preflight = extractStep(build, 'Run release preflight');
  assert.match(preflight, /node tools\/release\/preflight\.mjs --tag "\$RELEASE_TAG" --dist-tag "\$RELEASE_DIST_TAG" --json > "\$RUNNER_TEMP\/preflight\.json"/);

  const retain = extractStep(build, 'Retain verified preflight tarball');
  assert.match(retain, /id: release/);
  assert.match(retain, /copyFileSync\(result\.tarball\.path/);
  assert.match(retain, /result\.release\?\.tag !== tag \|\| result\.release\?\.distTag !== distTag/);
  assert.match(retain, /result\.tarball\.sha256 !== sha256/);
  assert.match(retain, /tarball_sha256=\$\{sha256\}/);

  const upload = extractStep(build, 'Upload verified release tarball');
  assert.match(upload, /uses: actions\/upload-artifact@v4/);
  assert.match(upload, /name: release-tarball/);
  assert.match(upload, /path: \$\{\{ runner\.temp \}\}\/release\//);
  assert.match(upload, /if-no-files-found: error/);

  assert.match(build, /outputs:\n      tag: \$\{\{ steps\.release\.outputs\.tag \}\}\n      version: \$\{\{ steps\.release\.outputs\.version \}\}\n      dist_tag: \$\{\{ steps\.release\.outputs\.dist_tag \}\}\n      tarball_name: \$\{\{ steps\.release\.outputs\.tarball_name \}\}\n      tarball_sha256: \$\{\{ steps\.release\.outputs\.tarball_sha256 \}\}/);
  assert.doesNotMatch(build, /npm publish|pnpm publish|npm pack|action-gh-release|gh release|git push|git tag/);
});

test('publish job re-checks the exact registry version before any write and stops fail-closed for every non-absent state', () => {
  const publish = extractJob(RELEASE, 'publish');
  const registry = extractStep(publish, 'Re-check exact registry version before writing');
  assert.match(registry, /id: registry/);
  assert.match(registry, /node tools\/release\/check-registry\.mjs --version "\$RELEASE_VERSION" --json > "\$RUNNER_TEMP\/registry\.json"/);
  assert.match(registry, /if \(result\.package !== manifest\.name \|\| result\.version !== process\.env\.RELEASE_VERSION\)/);
  assert.match(registry, /if \(result\.state === 'absent'\)/);
  assert.match(registry, /else if \(result\.state === 'present'\)/);
  assert.match(registry, /else \{\n\s+throw new Error\(`refusing publish for registry state \$\{result\.state\}`\);/);
  assert.match(registry, /result\.tarball\?\.state !== 'readable'/);
  assert.match(registry, /console\.log\(`state=\$\{result\.state\}`\)/);
  assertFailClosedBeforeWrite(registry, "case \"$status\" in");

  const checkoutIndex = publish.indexOf('Check out release tag');
  const registryIndex = publish.indexOf('Re-check exact registry version before writing');
  const publishIndex = publish.indexOf('Publish preflight tarball to npm with trusted publishing');
  const releaseIndex = publish.indexOf('Create GitHub Release with exact selected tarball');
  assert.ok(checkoutIndex !== -1 && registryIndex !== -1 && publishIndex !== -1 && releaseIndex !== -1);
  assert.ok(checkoutIndex < registryIndex);
  assert.ok(registryIndex < publishIndex);
  assert.ok(registryIndex < releaseIndex);
  assert.ok(publish.indexOf('npm publish') > registryIndex);

  const npmPublish = extractStep(publish, 'Publish preflight tarball to npm with trusted publishing');
  assert.match(npmPublish, /if: steps\.registry\.outputs\.state == 'absent'/);
  assert.doesNotMatch(npmPublish, /state == 'present'|state == 'unknown'|state == 'unreadable'/);
  const existing = extractStep(publish, 'Verify existing registry tarball and obtain registry bytes');
  assert.match(existing, /if: steps\.registry\.outputs\.state == 'present'/);
  assert.match(existing, /node tools\/release\/check-tarball\.mjs --version "\$RELEASE_VERSION" --tag "\$RELEASE_TAG" --json > "\$RUNNER_TEMP\/existing-tarball\.json"/);
  assert.doesNotMatch(existing, /npm publish/);
});

test('present versions require an exact check-tarball content match and resume from registry tarball bytes', () => {
  const publish = extractJob(RELEASE, 'publish');
  const existing = extractStep(publish, 'Verify existing registry tarball and obtain registry bytes');
  assert.match(existing, /check\.state !== 'match' \|\| check\.ok !== true \|\| check\.exitCode !== 0 \|\| check\.resumable !== true/);
  assert.match(existing, /if \(check\.tarball\?\.state !== 'available'\) throw new Error/);
  assert.match(existing, /npm pack "dsh-boost-teamwork@\$\{RELEASE_VERSION\}" --pack-destination "\$RUNNER_TEMP\/registry-asset" --ignore-scripts/);
  assert.match(existing, /const expected = check\.tarball\?\.sha256 \?\? check\.remote\?\.tarballSha256;/);
  assert.match(existing, /if \(typeof expected !== 'string' \|\| actual !== expected\)/);
  assert.match(existing, /refusing to synthesize a GitHub asset/);
  assert.match(existing, /console\.log\(`sha256=\$\{actual\}`\)/);

  const stage = extractStep(publish, 'Stage exact selected tarball for GitHub Release');
  assert.match(stage, /REGISTRY_STATE: \$\{\{ steps\.registry\.outputs\.state \}\}/);
  assert.match(stage, /REGISTRY_ASSET_SHA256: \$\{\{ steps\.existing\.outputs\.sha256 \}\}/);
  assert.ok(stage.includes('source="$RUNNER_TEMP/registry-asset/$TARBALL_NAME"'));
  assert.ok(stage.includes('source="$RUNNER_TEMP/selected-preflight/$TARBALL_NAME"'));
  assert.match(stage, /cp "\$source" "\$RUNNER_TEMP\/release-assets\/\$TARBALL_NAME"/);
  assert.match(stage, /cp "\$source" "\$RUNNER_TEMP\/release-assets\/dsh-boost-teamwork\.tgz"/);
  assert.match(stage, /if \[ "\$REGISTRY_STATE" = "present" \]; then/);
  assert.match(stage, /if \[ -z "\$expected" \] \|\| \[ "\$actual" != "\$expected" \]/);
  assert.match(stage, /Staged GitHub Release assets do not match the selected tarball/);
});

test('npm publish uses OIDC trusted publishing with the preflight artifact and bounded post-publish verification', () => {
  const publish = extractJob(RELEASE, 'publish');
  const build = extractJob(RELEASE, 'build');
  const publishStep = extractStep(publish, 'Publish preflight tarball to npm with trusted publishing');
  assert.match(publishStep, /if: steps\.registry\.outputs\.state == 'absent'/);
  assert.match(publishStep, /TARBALL_PATH="\$RUNNER_TEMP\/selected-preflight\/\$TARBALL_NAME"/);
  assert.match(publishStep, /npm publish "\$TARBALL_PATH" --tag "\$RELEASE_DIST_TAG" --access public --provenance --ignore-scripts/);
  assert.match(publishStep, /one-time npmjs\.com trusted-publisher/);
  assert.match(publishStep, /environment "release"/);

  assert.equal((RELEASE.match(/npm publish/g) ?? []).length, 1);
  assert.doesNotMatch(RELEASE, /pnpm publish/);
  assert.doesNotMatch(RELEASE, /secrets\./);
  assert.doesNotMatch(RELEASE, /--otp\b/);
  assert.doesNotMatch(RELEASE, /(?:NPM_TOKEN|NODE_AUTH_TOKEN)\s*:/);

  const npmInstall = extractStep(publish, 'Install npm with trusted publishing support');
  assert.match(npmInstall, /npm install --global npm@11\.5\.1/);
  assert.match(npmInstall, /npm --version/);
  assert.doesNotMatch(build, /npm install --global/);
  assert.equal((RELEASE.match(/npm install --global npm@11\.5\.1/g) ?? []).length, 1);

  const poll = extractStep(publish, 'Poll until published tarball and content verify');
  assert.match(poll, /if: steps\.registry\.outputs\.state == 'absent'/);
  assert.match(poll, /for attempt in \$\(seq 1 12\)/);
  assert.match(poll, /node tools\/release\/check-tarball\.mjs --version "\$RELEASE_VERSION" --tag "\$RELEASE_TAG" --json > "\$RUNNER_TEMP\/postpublish\.json"/);
  assert.match(poll, /if \[ "\$status" -eq 0 \] && \[ "\$state" = "match" \]/);
  assert.match(poll, /absent\|unknown\|unreadable\)/);
  assert.match(poll, /refusing to retry a knowing mismatch/);
  assert.match(poll, /sleep 5/);
  assert.match(poll, /did not reach match within 12 attempts/);
  assert.doesNotMatch(poll, /npm publish/);

  const verifyDownload = extractStep(publish, 'Verify downloaded preflight tarball');
  assert.match(verifyDownload, /find "\$RUNNER_TEMP\/downloaded-release" -type f -name "\$TARBALL_NAME"/);
  assert.match(verifyDownload, /Expected exactly one downloaded preflight tarball/);
  assert.match(verifyDownload, /ACTUAL_SHA256="\$\(sha256sum "\$TARBALL_PATH"/);
  assert.match(verifyDownload, /if \[ "\$ACTUAL_SHA256" != "\$TARBALL_SHA256" \]/);
});

test('GitHub Release uploads the exact selected tarball with generated notes and stops on ambiguous existing releases', () => {
  const publish = extractJob(RELEASE, 'publish');
  const inspect = extractStep(publish, 'Inspect existing GitHub Release for this tag');
  assert.match(inspect, /id: gh_release/);
  assert.match(inspect, /GH_TOKEN: \$\{\{ github\.token \}\}/);
  assert.match(inspect, /GH_REPO: \$\{\{ github\.repository \}\}/);
  assert.match(inspect, /gh release view "\$RELEASE_TAG" --json assets/);
  assert.match(inspect, /grep -qi 'release not found'/);
  assert.match(inspect, /already_published=false/);
  assert.match(inspect, /gh release download "\$RELEASE_TAG" --pattern "dsh-boost-teamwork\*" --dir "\$dest"/);
  assert.match(inspect, /already_published=true/);
  assert.match(inspect, /Do not overwrite blindly; inspect the release and remove or repair it manually, then re-run/);
  assert.match(inspect, /if \[ "\$download_status" -eq 0 \]/);

  const create = extractStep(publish, 'Create GitHub Release with exact selected tarball');
  assert.match(create, /if: steps\.gh_release\.outputs\.already_published != 'true'/);
  assert.match(create, /uses: softprops\/action-gh-release@v2/);
  assert.match(create, /tag_name: \$\{\{ needs\.build\.outputs\.tag \}\}/);
  assert.match(create, /generate_release_notes: true/);
  assert.match(create, /files: \|/);
  assert.match(create, /\$\{\{ runner\.temp \}\}\/release-assets\/dsh-boost-teamwork-\$\{\{ needs\.build\.outputs\.version \}\}\.tgz/);
  assert.match(create, /\$\{\{ runner\.temp \}\}\/release-assets\/dsh-boost-teamwork\.tgz/);
  assert.match(create, /prerelease: \$\{\{ contains\(needs\.build\.outputs\.version, '-'\) \}\}/);
  assert.equal((RELEASE.match(/softprops\/action-gh-release/g) ?? []).length, 1);
  assert.equal((extractJob(RELEASE, 'build').match(/action-gh-release/g) ?? []).length, 0);

  const verify = extractStep(publish, 'Verify GitHub Release assets');
  assert.match(verify, /GH_REPO: \$\{\{ github\.repository \}\}/);
  assert.match(verify, /for attempt in 1 2 3/);
  assert.match(verify, /SELECTED_SHA256: \$\{\{ steps\.release_asset\.outputs\.sha256 \}\}/);
  assert.match(verify, /gh release download "\$RELEASE_TAG" --pattern "dsh-boost-teamwork\*" --dir "\$dest"/);
  assert.match(verify, /GitHub Release assets do not match the selected tarball/);
});

test('all generated JSON and temporary release assets stay under RUNNER_TEMP, never in the repository worktree', () => {
  const blocks = runBlocks(RELEASE);
  const jsonRedirects = [];
  for (const block of blocks) {
    for (const match of block.matchAll(/--json\s*>\s*("[^"]*"|\S+)/g)) {
      jsonRedirects.push(match[1].replace(/^"|"$/g, ''));
    }
  }
  assert.ok(jsonRedirects.length >= 4, `expected at least 4 JSON redirects, got ${jsonRedirects.length}`);
  for (const target of jsonRedirects) {
    assert.match(target, /^\$RUNNER_TEMP\//, `JSON output must be under RUNNER_TEMP: ${target}`);
  }
  assert.match(RELEASE, /--json > "\$RUNNER_TEMP\/preflight\.json"/);
  assert.doesNotMatch(RELEASE, /(?:^|\n)\s*release\/\s*$/m);
  assert.doesNotMatch(RELEASE, /mkdir -p release\b/);
  assert.doesNotMatch(RELEASE, />\s*release\//);
  assert.doesNotMatch(RELEASE, /--pack-destination\s+release\b/);
  assert.doesNotMatch(RELEASE, />\s*"?preflight\.json/);
  const publish = extractJob(RELEASE, 'publish');
  assert.match(publish, /download-artifact@v4/);
  assert.match(publish, /path: \$\{\{ runner\.temp \}\}\/downloaded-release/);
});

test('workflows contain no token, OTP, tag, push, or forced-republish shortcuts', () => {
  assert.doesNotMatch(RELEASE, /secrets\./);
  assert.doesNotMatch(RELEASE, /--otp\b/);
  assert.doesNotMatch(RELEASE, /\bgit\s+(?:push|tag)\b/);
  assert.equal((RELEASE.match(/npm publish/g) ?? []).length, 1);
  assert.equal((RELEASE.match(/contents: write/g) ?? []).length, 1);
  assert.equal((RELEASE.match(/id-token: write/g) ?? []).length, 1);
  assert.doesNotMatch(CI, /\b(?:npm|pnpm)\s+publish\b/);
  assert.doesNotMatch(CI, /secrets\./);
  assert.doesNotMatch(RELEASE, /--force\b|--no-verify\b/);
});
