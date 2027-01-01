import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
// Workflow content is compared with LF-based expressions. Git may check the
// same files out with CRLF on Windows, so normalize only the test input.
const CI = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8').replace(/\r\n/g, '\n');
const RELEASE = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'release.yml'), 'utf8').replace(/\r\n/g, '\n');

function jobNames(workflow) {
  const lines = workflow.split(/\r?\n/);
  const jobsIndex = lines.findIndex((line) => line === 'jobs:');
  assert.notEqual(jobsIndex, -1, 'workflow must declare jobs');
  const names = [];
  for (let index = jobsIndex + 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (line === '' || line.startsWith('#')) continue;
    if (/^[A-Za-z0-9_-]+:/.test(line)) break;
    const match = /^  ([A-Za-z0-9_-]+):\s*$/.exec(line);
    if (match !== null) names.push(match[1]);
  }
  return names;
}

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

function assertOrder(text, needles) {
  let previous = -1;
  for (const needle of needles) {
    const position = text.indexOf(needle);
    assert.notEqual(position, -1, `expected to find ${needle}`);
    assert.ok(position > previous, `expected ${needle} after the previous step`);
    previous = position;
  }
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
  assert.doesNotMatch(CI, /contents: write|id-token/);
});

test('release triggers on version tag pushes and on explicit workflow_dispatch for an existing tag only', () => {
  assert.match(RELEASE, /^on:\n  push:\n    tags: \['v\*'\]\n  workflow_dispatch:\n    inputs:\n      tag:\n        description: '[^']+'\n        required: true\n        type: string\n/m);
  assert.match(RELEASE, /github\.event\.inputs\.tag \|\| github\.ref_name/);
  assert.match(RELEASE, /github\.event\.inputs\.tag \|\| github\.ref/);
  assert.doesNotMatch(RELEASE, /^\s+dist_tag:/m);
  assert.doesNotMatch(RELEASE, /^\s+pull_request:/m);
  assert.match(RELEASE, /^concurrency:\n  group: release-\$\{\{ github\.repository \}\}-\$\{\{ github\.event_name == 'workflow_dispatch' && github\.event\.inputs\.tag \|\| github\.ref_name \}\}\n  cancel-in-progress: false\n/m);
});

test('release has a single job with only contents write and no npm publish, OIDC, credentials, or release environment', () => {
  assert.deepEqual(jobNames(RELEASE), ['release']);
  const header = RELEASE.split(/\njobs:/)[0];
  assert.match(header, /permissions:\n  contents: read/);
  assert.doesNotMatch(header, /\bwrite\b/);
  assert.equal((RELEASE.match(/^[ \t]*permissions:/gm) ?? []).length, 2);

  const job = extractJob(RELEASE, 'release');
  assert.match(job, /^    permissions:\n      contents: write\n/m);
  assert.doesNotMatch(job, /contents: read|id-token|actions:/);
  assert.match(job, /^    timeout-minutes: 30\n/m);
  assert.equal((RELEASE.match(/contents: write/g) ?? []).length, 1);

  assert.doesNotMatch(RELEASE, /id-token/i);
  assert.doesNotMatch(RELEASE, /OIDC|trusted.?publisher/i);
  assert.doesNotMatch(RELEASE, /^\s+environment\s*:/m);
  assert.doesNotMatch(RELEASE, /secrets\./);
  assert.doesNotMatch(RELEASE, /NPM_TOKEN|NODE_AUTH_TOKEN/);
  assert.doesNotMatch(RELEASE, /\b(?:npm|pnpm)\s+publish\b/);
  assert.doesNotMatch(RELEASE, /--provenance|--otp\b|npm install --global/);
  assert.doesNotMatch(RELEASE, /generate_release_notes/);
});

test('release checks out the exact tag, pins pnpm/Node, installs frozen, and runs docs and tests', () => {
  const job = extractJob(RELEASE, 'release');
  const checkout = extractStep(job, 'Check out release tag');
  assert.match(checkout, /uses: actions\/checkout@v4/);
  assert.match(checkout, /ref: \$\{\{ github\.event_name == 'workflow_dispatch' && github\.event\.inputs\.tag \|\| github\.ref \}\}/);
  assert.match(checkout, /persist-credentials: false/);

  assert.match(job, /uses: pnpm\/action-setup@v4/);
  assert.match(job, /version: 12\.11\.2/);
  assert.match(job, /uses: actions\/setup-node@v4/);
  assert.match(job, /node-version: '24'/);
  assert.match(job, /pnpm install --frozen-lockfile/);

  const check = extractStep(job, 'Run docs gate and test suite');
  assert.match(check, /pnpm check/);
  assert.doesNotMatch(check, /npm publish|pnpm publish/);

  assertOrder(job, [
    'Check out release tag',
    'Set up pnpm',
    'Set up Node.js',
    'Install dependencies',
    'Validate release tag against package version',
    'Run docs gate and test suite',
    'Verify published registry tarball against tag',
    'Extract release notes from CHANGELOG',
    'Obtain exact registry tarball bytes',
    'Stage versioned and stable release assets',
    'Inspect existing GitHub Release for this tag',
    'Create GitHub Release with extracted notes and exact assets',
    'Verify GitHub Release assets and metadata',
  ]);
});

test('release validates the tag against the checked-out commit and package.json and derives prerelease/latest policy', () => {
  const job = extractJob(RELEASE, 'release');
  const meta = extractStep(job, 'Validate release tag against package version');
  assert.match(meta, /id: meta/);
  assert.match(meta, /import \{ parseReleaseTag \} from '\.\/tools\/release\/semver\.mjs'/);
  assert.match(meta, /const tag = process\.env\.RELEASE_TAG/);
  assert.match(meta, /parseReleaseTag\(tag\)/);
  assert.match(meta, /refs\/tags\/\$\{tag\}\^\{commit\}/);
  assert.match(meta, /if \(head !== taggedCommit\)/);
  assert.match(meta, /manifest\.version !== parsedTag\.version/);
  assert.match(meta, /const prerelease = parsedTag\.parsed\.isPrerelease === true/);
  assert.match(meta, /console\.log\(`tag=\$\{tag\}`\)/);
  assert.match(meta, /console\.log\(`package=\$\{manifest\.name\}`\)/);
  assert.match(meta, /console\.log\(`version=\$\{manifest\.version\}`\)/);
  assert.match(meta, /console\.log\(`prerelease=\$\{prerelease\}`\)/);
  assert.match(meta, /console\.log\(`make_latest=\$\{prerelease \? 'false' : 'true'\}`\)/);
  assert.doesNotMatch(RELEASE, /make_latest:\s*(?:true|false)\s*$/m);
});

test('release verifies the published registry tarball against the tag with check-tarball and fails closed', () => {
  const job = extractJob(RELEASE, 'release');
  const registry = extractStep(job, 'Verify published registry tarball against tag');
  assert.match(registry, /id: registry/);
  assert.match(registry, /RELEASE_PACKAGE: \$\{\{ steps\.meta\.outputs\.package \}\}/);
  assert.match(registry, /RELEASE_VERSION: \$\{\{ steps\.meta\.outputs\.version \}\}/);
  assert.match(registry, /node tools\/release\/check-tarball\.mjs --version "\$RELEASE_VERSION" --tag "\$RELEASE_TAG" --json > "\$RUNNER_TEMP\/registry-tarball\.json"/);
  assert.match(registry, /set \+e/);
  assert.match(registry, /status=\$\?/);
  assert.match(registry, /case "\$status" in/);
  assert.match(registry, /1\) echo "::error::[^\n]+refusing to create a GitHub Release"/);
  assert.match(registry, /2\) echo "::error::[^\n]+refusing to create a GitHub Release"/);
  assert.match(registry, /3\) echo "::error::[^\n]+refusing to create a GitHub Release"/);
  assert.match(registry, /\*\) echo "::error::Unexpected check-tarball exit code/);
  assert.match(registry, /check\.ok !== true \|\| check\.exitCode !== 0 \|\| check\.state !== 'match' \|\| check\.resumable !== true/);
  assert.match(registry, /check\.package !== packageName \|\| check\.version !== version/);
  assert.match(registry, /check\.tarball\?\.state !== 'available'/);
  assert.match(registry, /check\.tarball\?\.integrityVerified === false/);
  assert.match(registry, /const expected = check\.tarball\?\.sha256 \?\? check\.remote\?\.tarballSha256/);
  assert.match(registry, /check\.remote\?\.tarballSha256 && check\.remote\.tarballSha256 !== expected/);
  assert.match(registry, /console\.log\(`sha256=\$\{expected\}`\)/);
  assert.match(registry, /console\.log\(`bytes=\$\{bytes\}`\)/);
  assert.doesNotMatch(registry, /npm publish|pnpm publish/);
});

test('release derives GitHub Release notes from the CHANGELOG tool, never generated notes', () => {
  const job = extractJob(RELEASE, 'release');
  const notes = extractStep(job, 'Extract release notes from CHANGELOG');
  assert.match(notes, /RELEASE_VERSION: \$\{\{ steps\.meta\.outputs\.version \}\}/);
  assert.match(notes, /node tools\/release\/release-notes\.mjs --version "\$RELEASE_VERSION" > "\$RUNNER_TEMP\/release-notes\.md"/);
  assert.match(notes, /if \[ ! -s "\$RUNNER_TEMP\/release-notes\.md" \]; then/);
  assert.match(notes, /refusing to create a GitHub Release/);
  assert.doesNotMatch(notes, /git log|generate/i);

  const create = extractStep(job, 'Create GitHub Release with extracted notes and exact assets');
  assert.match(create, /body_path: \$\{\{ runner\.temp \}\}\/release-notes\.md/);
  assert.doesNotMatch(create, /generate_release_notes|gh release create/);
});

test('release obtains the exact registry tarball bytes with npm pack and rejects a rebuilt or mismatched archive', () => {
  const job = extractJob(RELEASE, 'release');
  const obtain = extractStep(job, 'Obtain exact registry tarball bytes');
  assert.match(obtain, /id: registry_asset/);
  assert.match(obtain, /RELEASE_PACKAGE: \$\{\{ steps\.meta\.outputs\.package \}\}/);
  assert.match(obtain, /RELEASE_VERSION: \$\{\{ steps\.meta\.outputs\.version \}\}/);
  assert.match(obtain, /REGISTRY_SHA256: \$\{\{ steps\.registry\.outputs\.sha256 \}\}/);
  assert.match(obtain, /REGISTRY_BYTES: \$\{\{ steps\.registry\.outputs\.bytes \}\}/);
  assert.match(obtain, /npm pack "\$\{RELEASE_PACKAGE\}@\$\{RELEASE_VERSION\}" --pack-destination "\$RUNNER_TEMP\/registry-asset" --ignore-scripts/);
  assert.doesNotMatch(obtain, /npm pack (?:\.|\s+--pack-destination)/);
  assert.match(obtain, /createHash\('sha256'\)\.update\(bytes\)\.digest\('hex'\)/);
  assert.match(obtain, /actualSha256 !== expectedSha256/);
  assert.match(obtain, /bytes\.length !== expectedBytes/);
  assert.match(obtain, /npm pack did not return the exact registry tarball verified by check-tarball; refusing to synthesize a GitHub asset/);
  assert.match(obtain, /console\.log\(`sha256=\$\{actualSha256\}`\)/);
  assert.match(obtain, /console\.log\(`path=\$\{file\}`\)/);
  assert.doesNotMatch(obtain, /npm publish|pnpm publish/);
});

test('release stages both the versioned asset and stable alias from the identical verified registry bytes', () => {
  const job = extractJob(RELEASE, 'release');
  const obtain = extractStep(job, 'Obtain exact registry tarball bytes');
  const stage = extractStep(job, 'Stage versioned and stable release assets');
  assert.ok(job.indexOf('Obtain exact registry tarball bytes') < job.indexOf('Stage versioned and stable release assets'));
  assert.match(stage, /id: release_asset/);
  assert.match(stage, /RELEASE_VERSION: \$\{\{ steps\.meta\.outputs\.version \}\}/);
  assert.match(stage, /REGISTRY_ASSET_SHA256: \$\{\{ steps\.registry_asset\.outputs\.sha256 \}\}/);
  assert.match(stage, /REGISTRY_ASSET_PATH: \$\{\{ steps\.registry_asset\.outputs\.path \}\}/);
  assert.ok(stage.includes('source="$REGISTRY_ASSET_PATH"'));
  assert.match(stage, /cp "\$source" "\$RUNNER_TEMP\/release-assets\/dsh-boost-teamwork-\$\{RELEASE_VERSION\}\.tgz"/);
  assert.match(stage, /cp "\$source" "\$RUNNER_TEMP\/release-assets\/dsh-boost-teamwork\.tgz"/);
  assert.match(stage, /if \[ -z "\$expected" \] \|\| \[ "\$actual" != "\$expected" \]/);
  assert.match(stage, /Staged GitHub Release assets do not match the selected registry tarball/);
  assert.match(stage, /echo "sha256=\$actual" >> "\$GITHUB_OUTPUT"/);
  assert.doesNotMatch(stage, /npm pack|npm publish|pnpm publish/);
  assert.doesNotMatch(obtain, /release-assets/);
});

test('release compares existing GitHub Release asset hashes, skips identical assets, and stops on mismatch or ambiguity without overwriting', () => {
  const job = extractJob(RELEASE, 'release');
  const inspect = extractStep(job, 'Inspect existing GitHub Release for this tag');
  assert.match(inspect, /id: gh_release/);
  assert.match(inspect, /GH_TOKEN: \$\{\{ github\.token \}\}/);
  assert.match(inspect, /GH_REPO: \$\{\{ github\.repository \}\}/);
  assert.match(inspect, /RELEASE_VERSION: \$\{\{ steps\.meta\.outputs\.version \}\}/);
  assert.match(inspect, /RELEASE_PRERELEASE: \$\{\{ steps\.meta\.outputs\.prerelease \}\}/);
  assert.match(inspect, /SELECTED_SHA256: \$\{\{ steps\.release_asset\.outputs\.sha256 \}\}/);

  assert.match(inspect, /gh release view "\$RELEASE_TAG" --json assets,isDraft,isPrerelease > "\$RUNNER_TEMP\/existing-release\.json" 2> "\$RUNNER_TEMP\/existing-release\.err"/);
  assert.match(inspect, /grep -qi 'release not found' "\$RUNNER_TEMP\/existing-release\.err"/);
  assert.match(inspect, /already_published=false/);
  assert.match(inspect, /Unable to determine whether GitHub Release \$RELEASE_TAG exists; operator action required/);

  assert.match(inspect, /if \(view\.isDraft !== false\) throw new Error\('Existing GitHub Release is a draft; refusing to modify, overwrite, or publish it automatically'\)/);
  assert.match(inspect, /if \(Boolean\(view\.isPrerelease\) !== expectedPrerelease\)/);
  assert.match(inspect, /const versionedNames = \(view\.assets \?\? \[\]\)\.map\(\(asset\) => asset\.name\)\.filter\(\(name\) => name\.startsWith\('dsh-boost-teamwork'\)\)/);
  assert.match(inspect, /if \(!expectedNames\.includes\(name\)\) throw new Error\(`Existing GitHub Release has an unexpected asset \$\{name\}; refusing to modify it`\)/);
  assert.match(inspect, /if \(versionedNames\.length === 0 \|\| !expectedNames\.every\(\(name\) => versionedNames\.includes\(name\)\)\)/);
  assert.match(inspect, /refusing to overwrite or repair automatically\. Inspect the release and repair it manually, then re-run/);

  assert.match(inspect, /gh release download "\$RELEASE_TAG" --pattern "dsh-boost-teamwork\*" --dir "\$dest"/);
  assert.match(inspect, /if \(!existsSync\(path\)\) throw new Error\(`Existing GitHub Release asset \$\{name\} could not be downloaded; refusing to overwrite`\)/);
  assert.match(inspect, /createHash\('sha256'\)\.update\(readFileSync\(path\)\)\.digest\('hex'\)/);
  assert.match(inspect, /if \(actual !== selected\)/);
  assert.match(inspect, /differs from the selected registry tarball \$\{selected\}; refusing to overwrite, delete, or move the release or tag/);
  assert.match(inspect, /console\.log\('already_published=true'\)/);
  assert.doesNotMatch(inspect, /gh release (?:delete|edit|upload)|--clobber|npm publish|pnpm publish/);
});

test('release creates a single non-draft release with extracted notes, stable latest, prerelease not latest, and both assets', () => {
  const job = extractJob(RELEASE, 'release');
  const create = extractStep(job, 'Create GitHub Release with extracted notes and exact assets');
  assert.match(create, /if: steps\.gh_release\.outputs\.already_published != 'true'/);
  assert.match(create, /uses: softprops\/action-gh-release@v2/);
  assert.match(create, /tag_name: \$\{\{ steps\.meta\.outputs\.tag \}\}/);
  assert.match(create, /name: \$\{\{ steps\.meta\.outputs\.tag \}\}/);
  assert.match(create, /body_path: \$\{\{ runner\.temp \}\}\/release-notes\.md/);
  assert.match(create, /draft: false/);
  assert.match(create, /prerelease: \$\{\{ steps\.meta\.outputs\.prerelease \}\}/);
  assert.match(create, /make_latest: \$\{\{ steps\.meta\.outputs\.make_latest \}\}/);
  assert.match(create, /files: \|/);
  assert.match(create, /\$\{\{ runner\.temp \}\}\/release-assets\/dsh-boost-teamwork-\$\{\{ steps\.meta\.outputs\.version \}\}\.tgz/);
  assert.match(create, /\$\{\{ runner\.temp \}\}\/release-assets\/dsh-boost-teamwork\.tgz/);
  assert.doesNotMatch(create, /generate_release_notes|gh release create|--clobber/);
  assert.equal((RELEASE.match(/softprops\/action-gh-release/g) ?? []).length, 1);
  assert.equal((RELEASE.match(/gh release view/g) ?? []).length, 2);
});

test('release verifies uploaded assets, hashes, prerelease/latest metadata, and CHANGELOG body after creation or reuse', () => {
  const job = extractJob(RELEASE, 'release');
  const verify = extractStep(job, 'Verify GitHub Release assets and metadata');
  assert.match(verify, /GH_TOKEN: \$\{\{ github\.token \}\}/);
  assert.match(verify, /GH_REPO: \$\{\{ github\.repository \}\}/);
  assert.match(verify, /RELEASE_VERSION: \$\{\{ steps\.meta\.outputs\.version \}\}/);
  assert.match(verify, /RELEASE_PRERELEASE: \$\{\{ steps\.meta\.outputs\.prerelease \}\}/);
  assert.match(verify, /SELECTED_SHA256: \$\{\{ steps\.release_asset\.outputs\.sha256 \}\}/);
  assert.match(verify, /for attempt in 1 2 3 4 5/);
  assert.match(verify, /gh release view "\$RELEASE_TAG" --json assets,isDraft,isPrerelease,body > "\$RUNNER_TEMP\/verify-release\.json"/);
  assert.match(verify, /gh release download "\$RELEASE_TAG" --pattern "dsh-boost-teamwork\*" --dir "\$dest"/);
  assert.match(verify, /if \(view\.isDraft !== false\) fail\('GitHub Release is a draft; expected a published release'\)/);
  assert.match(verify, /if \(Boolean\(view\.isPrerelease\) !== expectedPrerelease\) fail/);
  assert.match(verify, /if \(!names\.includes\(name\)\) fail\(`GitHub Release is missing asset \$\{name\}`\)/);
  assert.match(verify, /if \(actual !== selected\) fail\(`GitHub Release asset \$\{name\} hash \$\{actual\} differs from the selected registry tarball \$\{selected\}`\)/);
  assert.match(verify, /if \(typeof view\.body !== 'string' \|\| view\.body\.trim\(\) !== notes\.trim\(\)\) fail\('GitHub Release body does not match the CHANGELOG section extracted for this version'\)/);
  assert.match(verify, /echo "::error::GitHub Release assets or metadata do not match the selected registry tarball"/);
  assert.doesNotMatch(verify, /npm publish|pnpm publish|--clobber|gh release (?:delete|edit|upload)/);
});

test('release run blocks are strict bash, never interpolate expressions, and keep generated files under RUNNER_TEMP', () => {
  const job = extractJob(RELEASE, 'release');
  const blocks = runBlocks(job);
  assert.ok(blocks.length >= 9, `expected many release run blocks, got ${blocks.length}`);
  for (const block of blocks) {
    assert.equal(block.includes('${{'), false, 'run scripts must not contain GitHub expressions');
    assert.match(block, /set -euo pipefail/, 'every release run block must use strict mode');
  }
  for (const step of extractSteps(job)) {
    if (/^\s*run:\s*\|/m.test(step)) assert.match(step, /shell: bash/, 'multiline run block must declare shell: bash');
  }

  assert.match(RELEASE, /set \+e\n\s+node tools\/release\/check-tarball\.mjs/);
  for (const match of RELEASE.matchAll(/--json\s*>\s*("[^"]*"|\S+)/g)) {
    const target = match[1].replace(/^"|"$/g, '');
    assert.match(target, /^\$RUNNER_TEMP\//, `JSON output must be under RUNNER_TEMP: ${target}`);
  }
  assert.match(RELEASE, /--json > "\$RUNNER_TEMP\/registry-tarball\.json"/);
  assert.match(RELEASE, /--pack-destination "\$RUNNER_TEMP\/registry-asset"/);
  assert.doesNotMatch(RELEASE, /--pack-destination\s+release\b/);
  assert.doesNotMatch(RELEASE, />\s*"?release-notes\.md/);
  assert.doesNotMatch(RELEASE, /(?:^|\n)\s*release\/\s*$/m);
});

test('release workflow contains no publish, credential, tag-mutation, or forced-overwrite shortcuts', () => {
  assert.equal((RELEASE.match(/contents: write/g) ?? []).length, 1);
  assert.doesNotMatch(RELEASE, /id-token/i);
  assert.doesNotMatch(RELEASE, /secrets\./);
  assert.doesNotMatch(RELEASE, /--otp\b|--provenance/);
  assert.doesNotMatch(RELEASE, /\bgit\s+(?:push|tag)\b/);
  assert.doesNotMatch(RELEASE, /--force\b|--no-verify\b|--clobber\b/);
  assert.doesNotMatch(RELEASE, /\b(?:npm|pnpm)\s+publish\b/);
  assert.doesNotMatch(RELEASE, /gh release (?:delete|edit|upload)/);
  assert.doesNotMatch(RELEASE, /actions\/upload-artifact|actions\/download-artifact/);
});
