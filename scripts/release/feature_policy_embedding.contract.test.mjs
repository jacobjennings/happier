import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..', '..');

function parseJson(raw) {
  try {
    return JSON.parse(raw);
  } catch (error) {
    throw new Error(`Invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
}

test('feature-policy manifests exist and can generate embedded policy module', async () => {
  const policyDir = join(repoRoot, '.github', 'feature-policy');
  const previewPath = join(policyDir, 'preview.json');
  const productionPath = join(policyDir, 'production.json');

  const preview = parseJson(await readFile(previewPath, 'utf8'));
  const production = parseJson(await readFile(productionPath, 'utf8'));

  for (const [label, doc] of [
    ['preview', preview],
    ['production', production],
  ]) {
    assert.ok(doc && typeof doc === 'object', `${label} policy must be an object`);
    assert.ok(doc.buildPolicy && typeof doc.buildPolicy === 'object', `${label} policy must include buildPolicy`);
    assert.ok(Array.isArray(doc.buildPolicy.allow), `${label} buildPolicy.allow must be an array`);
    assert.ok(Array.isArray(doc.buildPolicy.deny), `${label} buildPolicy.deny must be an array`);
  }

  // Production may run in allowlist-mode (non-empty allow) or in "neutral" mode (empty allow+deny).
  // Both are valid: build policy is an optional ship-deny mechanism.

  const outDir = await mkdtemp(join(tmpdir(), 'happier-feature-policy-'));
  await mkdir(outDir, { recursive: true });
  const outPath = join(outDir, 'embeddedFeaturePolicies.generated.ts');

  const scriptPath = join(
    repoRoot,
    'packages',
    'protocol',
    'scripts',
    'generate-embedded-feature-policies.mjs',
  );

  const result = spawnSync(
    process.execPath,
    [scriptPath, '--policy-dir', policyDir, '--out', outPath],
    {
      env: {
        ...process.env,
        HAPPIER_EMBEDDED_POLICY_ENV: 'production',
      },
      encoding: 'utf8',
    },
  );

  assert.equal(
    result.status,
    0,
    result.stderr || result.stdout || `generator exited with status ${result.status}`,
  );

  const generated = await readFile(outPath, 'utf8');
  assert.match(generated, /DEFAULT_EMBEDDED_FEATURE_POLICY_ENV/, 'generated module must export default env');
  assert.match(generated, /production/, 'generated module should embed production as the default env');
  assert.match(generated, /EMBEDDED_FEATURE_BUILD_POLICY_RAW/, 'generated module must export embedded policy raw values');
});

test('feature-policy compiler-input check rejects stale output without rewriting it', async () => {
  const policyDir = join(repoRoot, '.github', 'feature-policy');
  const outDir = await mkdtemp(join(tmpdir(), 'happier-feature-policy-check-'));
  const outPath = join(outDir, 'embeddedFeaturePolicies.generated.ts');
  const staleSource = 'export const stale = true;\n';
  await writeFile(outPath, staleSource, 'utf8');

  const result = spawnSync(
    process.execPath,
    [
      join(repoRoot, 'packages', 'protocol', 'scripts', 'generate-embedded-feature-policies.mjs'),
      '--check',
      '--policy-dir', policyDir,
      '--out', outPath,
    ],
    {
      env: {
        ...process.env,
        HAPPIER_EMBEDDED_POLICY_ENV: 'production',
      },
      encoding: 'utf8',
    },
  );

  assert.notEqual(result.status, 0, result.stderr || result.stdout || 'stale compiler input must fail --check');
  assert.match(result.stderr || result.stdout, /generate-embedded-feature-policies\.mjs/);
  assert.equal(await readFile(outPath, 'utf8'), staleSource, '--check must not rewrite compiler input');
});

test('release web bundle delegates embedded feature policy generation to the finite captured owner', async () => {
  const releaseBuilder = await readFile(
    join(repoRoot, 'scripts', 'pipeline', 'release', 'build-ui-web-bundle.mjs'),
    'utf8',
  );
  const finiteOwner = await readFile(
    join(repoRoot, 'apps', 'stack', 'scripts', 'build', 'build_source_web_ui.mjs'),
    'utf8',
  );

  assert.equal(
    releaseBuilder.includes('generate-embedded-feature-policies.mjs'),
    false,
    'release web bundle must not generate embeddedFeaturePolicies.generated.ts in the live checkout before capture',
  );
  assert.match(
    releaseBuilder,
    /resolveEmbeddedPolicyForChannel\(channel\)/,
    'release web bundle must derive the default embedded policy env from the release channel',
  );
  assert.match(
    releaseBuilder,
    /HAPPIER_EMBEDDED_POLICY_ENV:/,
    'release web bundle must forward HAPPIER_EMBEDDED_POLICY_ENV into the finite export',
  );

  const withInputsIdx = finiteOwner.indexOf('export async function withSourceWebUiInputs(');
  assert.notEqual(withInputsIdx, -1, 'expected withSourceWebUiInputs export');
  const withInputsBody = finiteOwner.slice(withInputsIdx);
  const captureIdx = withInputsBody.indexOf('captureSourceWebBuildInputs(');
  const generateIdx = withInputsBody.indexOf('generateCapturedEmbeddedFeaturePolicies(');
  const pluginPrepIdx = withInputsBody.indexOf('prepareSourcePluginUiInventory(');
  assert.notEqual(captureIdx, -1, 'expected finite capture in withSourceWebUiInputs');
  assert.notEqual(generateIdx, -1, 'expected captured feature-policy generation in withSourceWebUiInputs');
  assert.notEqual(pluginPrepIdx, -1, 'expected plugin UI preparation in withSourceWebUiInputs');
  assert.ok(
    captureIdx < generateIdx && generateIdx < pluginPrepIdx,
    'captured feature policy module must be generated after capture and before plugin UI preparation and Metro',
  );
});
