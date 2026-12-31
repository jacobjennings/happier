import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { join } from 'node:path';

import { deriveSettingsSecretsKeyV1, sealSecretsDeepV1 } from '@happier-dev/protocol';
import { DaemonProviderUsageRefreshResponseV1Schema } from '@happier-dev/protocol/rpc/providers';
import { expect, it } from 'vitest';

import { upsertEncryptedAccountSettingsV2 } from '../../src/testkit/accountSettings';
import { createTestAuth } from '../../src/testkit/auth';
import { seedCliAuthForTestAccount } from '../../src/testkit/cliAuth';
import { startTestDaemon } from '../../src/testkit/daemon/daemon';
import { fetchJson } from '../../src/testkit/http';
import { repoRootDir } from '../../src/testkit/paths';
import { ensureCliDistSnapshotEntrypoint } from '../../src/testkit/process/cliDist';
import { startServerLight } from '../../src/testkit/process/serverLight';
import { createRunDirs } from '../../src/testkit/runDir';
import { waitFor } from '../../src/testkit/timing';
import { runCliJson } from '../../src/testkit/uiE2e/cliJson';
import { resolveVitestGlobalSetupPaths } from '../../src/testkit/vitest/globalSetupPaths';

const run = createRunDirs({ runLabel: 'core' });
const refreshAction = 'providers.usage.refresh';
const bindAction = 'providers.connections.secrets.bind';
const usageCases = [
  {
    id: 'deepseek', endpoints: ['deepseek-openai-chat', 'deepseek-anthropic'],
    path: '/user/balance', source: 'balance', meter: { meterId: 'balance-CNY', remaining: 110, currency: 'CNY' },
  },
  {
    id: 'zai', endpoints: ['zai-anthropic', 'zai-openai-chat'],
    path: '/api/monitor/usage/quota/limit', source: 'coding-plan-quota',
    meter: { meterId: 'coding-plan-5-hour', utilizationPct: 42 },
  },
  {
    id: 'openrouter', endpoints: ['openrouter-openai-chat', 'openrouter-openai-responses'],
    path: '/api/v1/key', source: 'key-usage', meter: { meterId: 'key-spend-daily', used: 7 },
  },
] as const;

it('loads the bundled Provider usage parsers from CLI dist and sends OpenRouter credits only the bound management key', async () => {
  const testDir = run.testDir('provider-usage-bundled');
  const cliHome = join(testDir, 'daemon-home');
  const inference = { id: `secret_${randomUUID()}`, value: `fixture-inference-${randomUUID()}` };
  const management = { id: `secret_${randomUUID()}`, value: `fixture-management-${randomUUID()}` };
  const usageResponses = new Map<string, { authorization: string; body: object }>([
    ['/user/balance', { authorization: `Bearer ${inference.value}`, body: {
      is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '110.00' }],
    } }],
    ['/api/monitor/usage/quota/limit', { authorization: inference.value, body: {
      code: 200, data: { limits: [{ type: 'TOKENS_LIMIT', percentage: 42 }] },
    } }],
    ['/api/v1/key', { authorization: `Bearer ${inference.value}`, body: { data: { usage_daily: 7 } } }],
    ['/api/v1/credits', { authorization: `Bearer ${management.value}`, body: { data: { total_credits: 50, total_usage: 19 } } }],
  ]);
  const usageRequests: { path: string; correctCredential: boolean }[] = [];
  const upstream = createServer((request, response) => {
    const path = request.url ?? '';
    response.setHeader('Content-Type', 'application/json');
    // Enable can refresh models. Keep those requests on the same fixture origin.
    if (request.method === 'GET' && (path === '/api/v1/models' || path === '/v1/models')) {
      response.end('{"data":[{"id":"fixture-model"}]}');
      return;
    }
    const fixture = usageResponses.get(path);
    const correctCredential = request.method === 'GET' && fixture !== undefined
      && fixture.authorization === request.headers.authorization;
    usageRequests.push({ path, correctCredential });
    if (!fixture || !correctCredential) {
      response.writeHead(401).end();
      return;
    }
    response.end(JSON.stringify(fixture.body));
  });

  let home: Awaited<ReturnType<typeof startServerLight>> | undefined;
  let daemon: Awaited<ReturnType<typeof startTestDaemon>> | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      upstream.once('error', reject);
      upstream.listen(0, '127.0.0.1', resolve);
    });
    const address = upstream.address();
    if (!address || typeof address === 'string') throw new Error('Missing fixture Provider address');
    const fixtureOrigin = `http://127.0.0.1:${address.port}`;
    home = await startServerLight({ testDir, dbProvider: 'sqlite', extraEnv: {
      HAPPIER_FEATURE_PROVIDERS__ENABLED: '1', HAPPIER_FEATURE_ENCRYPTION__DEFAULT_ACCOUNT_MODE: 'e2ee',
    } });
    const baseUrl = home.baseUrl;
    const owner = await createTestAuth(baseUrl);
    const { machineId } = await seedCliAuthForTestAccount({ cliHome, serverUrl: baseUrl, auth: owner, mode: 'legacy' });
    const now = Date.now();
    await upsertEncryptedAccountSettingsV2({
      baseUrl, token: owner.token, secret: owner.accountSigningSeed,
      settings: sealSecretsDeepV1({
        schemaVersion: 7,
        actionsSettingsV1: { v: 1, actions: {}, approvalWaivedSurfaces: {
          [refreshAction]: ['cli', 'rpc'],
          [bindAction]: ['cli'],
          'providers.connections.create_contribution': ['cli'],
          'providers.connections.endpoint.set': ['cli'],
          'providers.connections.enabled.set': ['cli'],
        } },
        secrets: [inference, management].map(secret => ({
          id: secret.id, name: secret.id, kind: 'apiKey' as const, createdAt: now, updatedAt: now,
          encryptedValue: { _isSecretValue: true as const, value: secret.value },
        })),
      }, deriveSettingsSecretsKeyV1(owner.accountSigningSeed), randomBytes),
    });
    const env = {
      ...process.env, CI: '1', HAPPIER_VARIANT: 'dev', HAPPIER_DISABLE_CAFFEINATE: '1',
      HAPPIER_HOME_DIR: cliHome, HAPPIER_SERVER_URL: baseUrl, HAPPIER_WEBAPP_URL: baseUrl,
    };
    // The general launch resolver can fall back to source when CLI dist fails.
    const { snapshotDir, lockPath } = resolveVitestGlobalSetupPaths({ rootDir: repoRootDir(), lane: 'core-slow', env });
    const entrypoint = await ensureCliDistSnapshotEntrypoint({
      testDir, env: { ...env, HAPPIER_E2E_CLI_SNAPSHOT_NODE_MODULES_MODE: 'symlink' },
    }, { snapshotDir, lockPath, skipDistIntegrityCheck: true, skipSourceFreshnessCheck: true });
    const cliLaunchSpec = { command: process.execPath, args: ['--preserve-symlinks', entrypoint] };
    daemon = await startTestDaemon({ testDir, happyHomeDir: cliHome, env, cliLaunchSpec });
    await waitFor(async () => {
      const machines = await fetchJson<Array<{ id: string; installationId: string | null }>>(`${baseUrl}/v1/machines`, {
        headers: { Authorization: `Bearer ${owner.token}` },
      });
      return machines.status === 200 && Array.isArray(machines.data)
        && machines.data.some(machine => machine.id === machineId && Boolean(machine.installationId));
    }, { timeoutMs: 60_000, intervalMs: 250, context: 'Bundled Provider Machine installation published to Home' });

    const cli = (label: string, args: string[]) => runCliJson({
      testDir, cliHomeDir: cliHome, serverUrl: baseUrl, webappUrl: baseUrl, env, cliLaunchSpec, label,
      args: [...args, '--json'],
    });
    const invoke = (label: string, actionId: string, input: Record<string, unknown>) =>
      cli(label, ['actions', 'invoke', actionId, '--input-json', JSON.stringify(input)]);

    for (const entry of usageCases) {
      const { id } = entry;
      const created = await cli(`${id}-add`, ['providers', 'add', `happier.provider.${id}/${id}`, '--saved-secret-id', inference.id]);
      expect(created).toMatchObject({ ok: true, kind: 'providers_add', data: { created: true } });
      const data = created.data;
      if (!data || typeof data !== 'object' || !('connectionId' in data) || typeof data.connectionId !== 'string') {
        throw new Error(`Missing ${id} connection ID`);
      }
      const { connectionId } = data;
      for (const endpoint of entry.endpoints) {
        await expect(cli(`${endpoint}-override`, [
          'providers', 'edit', connectionId, '--scope', 'machine', '--endpoint-template', endpoint,
          '--base-url', `${fixtureOrigin}/${endpoint}`,
        ])).resolves.toMatchObject({ ok: true, kind: 'providers_edit' });
      }
      await expect(cli(`${id}-enable`, ['providers', 'enable', connectionId])).resolves.toMatchObject({ ok: true });

      const refresh = async (label: string) => {
        const result = await invoke(`${id}-${label}`, refreshAction, { machineId, connectionId });
        expect(result).toMatchObject({ ok: true });
        const serialized = JSON.stringify(result.data);
        for (const secret of [inference, management]) {
          expect(serialized.includes(secret.value) || serialized.includes(secret.id)).toBe(false);
        }
        return DaemonProviderUsageRefreshResponseV1Schema.parse(result.data);
      };
      const keySource = { sourceId: entry.source, status: 'ok', snapshot: {
        providerId: id, state: 'loaded_data', meters: expect.arrayContaining([expect.objectContaining(entry.meter)]),
      } };
      const requestsBeforeRefresh = usageRequests.length;
      const unbound = { sourceId: 'account-credits', status: 'not_configured' };
      const baseSources = id === 'openrouter' ? [keySource, unbound] : [keySource];
      await expect(refresh('initial')).resolves.toMatchObject({ status: 'success', sources: baseSources });
      const keyRequest = { path: entry.path, correctCredential: true };
      expect(usageRequests.slice(requestsBeforeRefresh)).toEqual([keyRequest]);

      if (id === 'openrouter') {
        const setManagementKey = (savedSecretId: string | null) => invoke(savedSecretId ? 'bind-management' : 'clear-management', bindAction, {
          action: 'bindSecret', machineId, connectionId, scope: 'machine', credentialSlotId: 'managementKey', savedSecretId,
        });
        await expect(setManagementKey(management.id)).resolves.toMatchObject({ ok: true, data: { status: 'success' } });
        await expect(refresh('bound')).resolves.toMatchObject({ status: 'success', sources: [keySource, {
          sourceId: 'account-credits', status: 'ok', snapshot: { providerId: id, state: 'loaded_data', meters: [
            { meterId: 'account-credits', used: 19, remaining: 31, limitScope: 'account' },
          ] },
        }] });
        await expect(setManagementKey(null)).resolves.toMatchObject({ ok: true, data: { status: 'success' } });
        await expect(refresh('cleared')).resolves.toMatchObject({ status: 'success', sources: baseSources });
        expect(usageRequests.slice(requestsBeforeRefresh)).toEqual([
          keyRequest, keyRequest, { path: '/api/v1/credits', correctCredential: true }, keyRequest,
        ]);
      }
    }
  } finally {
    try {
      await daemon?.stop();
    } finally {
      try {
        await home?.stop();
      } finally {
        upstream.closeAllConnections();
        await new Promise<void>(resolve => upstream.close(() => resolve()));
      }
    }
  }
}, 300_000);
