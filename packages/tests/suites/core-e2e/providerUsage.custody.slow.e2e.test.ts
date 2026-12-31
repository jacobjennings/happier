import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';

import { deriveSettingsSecretsKeyV1, sealSecretsDeepV1 } from '@happier-dev/protocol';
import {
  bindExternalActionExecutionAuthorizationHttpPathV1,
  EXTERNAL_ACTION_HTTP_PATH_PREFIX_V1,
  ExternalActionExecutionAuthorizationV1Schema,
  ExternalActionSignedAuthenticationV1Schema,
} from '@happier-dev/protocol/actions/externalActionApi';
import {
  openExternalActionResponseV2,
  sealExternalActionRequestV2,
} from '@happier-dev/protocol/actions/externalActionEncryption';
import { ProviderContributionV1Schema } from '@happier-dev/protocol/providers/contributions';
import { DaemonProviderUsageRefreshResponseV1Schema } from '@happier-dev/protocol/rpc/providers';
import { expect, it } from 'vitest';

import { decodeJwtPayload, readAccountIdFromToken } from '../../../../apps/cli/src/cloud/decodeJwtPayload';
import { upsertEncryptedAccountSettingsV2 } from '../../src/testkit/accountSettings';
import { createTestAuth, type TestAuth } from '../../src/testkit/auth';
import { seedCliAuthForTestAccount } from '../../src/testkit/cliAuth';
import { startTestDaemon, type StartedDaemon } from '../../src/testkit/daemon/daemon';
import {
  applyTrustedLocalPluginFixture,
  reloadTrustedLocalPluginFixture,
} from '../../src/testkit/externalSessionLiveLifecycleFixture';
import { fetchJson } from '../../src/testkit/http';
import { startServerLight, type StartedServer } from '../../src/testkit/process/serverLight';
import { createRunDirs } from '../../src/testkit/runDir';
import { waitFor } from '../../src/testkit/timing';
import { runCliJson } from '../../src/testkit/uiE2e/cliJson';

const run = createRunDirs({ runLabel: 'core' });
const pluginId = 'fixture.provider-usage';
const providerId = 'usage-fixture';
const billingSlot = 'billing';
const parserId = 'usage-meter';
const actionId = 'providers.usage.refresh';

async function writeUsageFixture(root: string, baseUrl: string): Promise<void> {
  const definition = ProviderContributionV1Schema.parse({
    v: 1, id: providerId, name: 'Usage fixture', kind: 'local',
    endpointTemplates: [{
      id: 'chat', protocol: 'openai-chat', baseUrl,
      capabilities: {
        streaming: 'supported', toolRoundTrips: 'unknown',
        statefulResponses: 'unknown', reasoningControls: 'unknown',
      },
    }],
    catalog: { source: 'static', manualModelPolicy: 'allowed', staticModels: [{ id: 'fixture-model', name: 'Fixture model' }] },
    usageSources: [
      { id: 'spend', endpointTemplateId: 'chat', path: '/spend', parser: parserId },
      {
        id: 'credits', endpointTemplateId: 'chat', path: '/credits', parser: parserId,
        billingCredential: { slotId: billingSlot, destination: { kind: 'httpHeader', name: 'Authorization', format: 'bearer' } },
      },
    ],
  });
  await mkdir(join(root, '.happier-plugin'), { recursive: true });
  await Promise.all([
    writeFile(join(root, '.happier-plugin', 'plugin.json'), JSON.stringify({
      schemaVersion: 2, id: pluginId, version: '1.0.0', displayName: 'Usage fixture',
      engines: { happier: '^0.2.0' }, runtime: { apiVersion: 1 },
      entrypoints: { daemon: './daemon.mjs' }, contributes: { providers: [definition] },
    })),
    writeFile(join(root, 'package.json'), JSON.stringify({ name: pluginId, version: '1.0.0', private: true, type: 'module' })),
    writeFile(join(root, 'daemon.mjs'), `
      export function activate(api) {
        api.providers.registerUsageParser(${JSON.stringify(providerId)}, ${JSON.stringify(parserId)}, body => ({
          meters: [{
            meterId: 'usage', label: 'Usage', used: body.used, limit: null, unit: 'usd',
            utilizationPct: null, resetsAt: null, status: 'ok', source: 'provider_api',
            confidence: 'exact', details: {},
          }],
        }));
      }
    `),
  ]);
}

function prepareRefresh(auth: TestAuth, serverIdentityId: string, machineId: string, connectionId: string) {
  const accountId = readAccountIdFromToken(auth.token);
  if (!accountId) throw new Error('Missing requester Account ID');
  const claims = decodeJwtPayload(auth.token);
  const extras = claims?.extras;
  const authentication = ExternalActionSignedAuthenticationV1Schema.parse({
    kind: 'account',
    tokenEpoch: claims?.tokenEpoch ?? (extras && typeof extras === 'object' && 'tokenEpoch' in extras ? extras.tokenEpoch : undefined),
  });
  const binding = { serverIdentityId, accountId, authentication, actionId,
    requestId: randomUUID(), target: { kind: 'machine' as const, machineId } };
  const material = { type: 'dataKey' as const, machineKey: auth.accountMachineKey };
  const envelope = sealExternalActionRequestV2({
    binding, material, input: { machineId, connectionId }, randomBytes,
  });
  return { binding, material, envelope };
}

function postAction(baseUrl: string, token: string, path: string, body: unknown) {
  return fetchJson<unknown>(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    timeoutMs: 60_000,
  });
}

it('reads Provider usage with Home-admitted requester custody and spends only the currently bound billing secret', async () => {
  const testDir = run.testDir('provider-usage-custody');
  const cliHome = join(testDir, 'daemon-home');
  const pluginRoot = join(testDir, 'plugin');
  const secretId = `secret_${randomUUID()}`;
  const billingValue = `fixture-billing-${randomUUID()}`;
  const requests: string[] = [];
  const provider = createServer((request, response) => {
    if (request.method === 'GET' && request.url === '/spend' && request.headers.authorization === undefined) {
      requests.push('spend');
      response.setHeader('Content-Type', 'application/json');
      response.end('{"used":7}');
    } else if (request.method === 'GET' && request.url === '/credits' && request.headers.authorization === `Bearer ${billingValue}`) {
      requests.push('credits');
      response.setHeader('Content-Type', 'application/json');
      response.end('{"used":19}');
    } else {
      requests.push('unexpected');
      response.writeHead(401).end();
    }
  });
  let home: StartedServer | undefined;
  let daemon: StartedDaemon | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      provider.once('error', reject);
      provider.listen(0, '127.0.0.1', resolve);
    });
    const address = provider.address();
    if (!address || typeof address === 'string') throw new Error('Missing fixture Provider address');
    await writeUsageFixture(pluginRoot, `http://127.0.0.1:${address.port}`);

    home = await startServerLight({
      testDir, dbProvider: 'sqlite',
      extraEnv: {
        HAPPIER_FEATURE_PROVIDERS__ENABLED: '1',
        HAPPIER_FEATURE_ENCRYPTION__DEFAULT_ACCOUNT_MODE: 'e2ee',
      },
    });
    const baseUrl = home.baseUrl;
    const [owner, outsider] = await Promise.all([createTestAuth(baseUrl), createTestAuth(baseUrl)]);
    const { machineId } = await seedCliAuthForTestAccount({ cliHome, serverUrl: baseUrl, auth: owner, mode: 'legacy' });
    const now = Date.now();
    await upsertEncryptedAccountSettingsV2({
      baseUrl, token: owner.token, secret: owner.accountSigningSeed,
      settings: sealSecretsDeepV1({
        schemaVersion: 7,
        // This Account has already opted in to these fixture Actions. Machine
        // admission and requester custody still go through Home.
        actionsSettingsV1: {
          v: 1, actions: {},
          approvalWaivedSurfaces: {
            [actionId]: ['ui', 'rpc'],
            'providers.connections.create_contribution': ['cli'],
            'providers.connections.enabled.set': ['cli'],
            'providers.connections.secrets.bind': ['cli'],
          },
        },
        secrets: [{
          id: secretId, name: 'Fixture billing key', kind: 'apiKey' as const,
          encryptedValue: { _isSecretValue: true as const, value: billingValue },
          createdAt: now, updatedAt: now,
        }],
      }, deriveSettingsSecretsKeyV1(owner.accountSigningSeed), randomBytes),
    });
    const env = {
      ...process.env, CI: '1', HAPPIER_VARIANT: 'dev', HAPPIER_DISABLE_CAFFEINATE: '1',
      HAPPIER_HOME_DIR: cliHome, HAPPIER_SERVER_URL: baseUrl, HAPPIER_WEBAPP_URL: baseUrl,
      HAPPIER_E2E_CLI_SNAPSHOT_NODE_MODULES_MODE: 'symlink',
    };
    daemon = await startTestDaemon({ testDir, happyHomeDir: cliHome, env });
    // Capture the installation Home published before asking the CLI to target it.
    let installationId = '';
    await waitFor(async () => {
      const inventory = await fetchJson<Array<{ id: string; installationId: string | null }>>(`${baseUrl}/v1/machines`, {
        headers: { Authorization: `Bearer ${owner.token}` },
      });
      if (inventory.status !== 200 || !Array.isArray(inventory.data)) return false;
      installationId = inventory.data.find(row => row.id === machineId)?.installationId ?? '';
      return installationId.length > 0;
    }, { timeoutMs: 60_000, intervalMs: 250, context: 'Provider Machine installation published to Home' });

    const pluginTarget = { daemonPort: daemon.state.httpPort, controlToken: daemon.state.controlToken, pluginRoot, pluginId };
    await applyTrustedLocalPluginFixture({ ...pluginTarget, interactionId: 'provider-usage-install' });
    await reloadTrustedLocalPluginFixture({ ...pluginTarget, changedPaths: ['daemon.mjs'] });
    const cli = (label: string, args: string[]) => runCliJson({
      testDir, cliHomeDir: cliHome, serverUrl: baseUrl, webappUrl: baseUrl, env, label,
      args: [...args, '--json'],
      launchOptions: { preferSourceEntrypoint: true, skipSourceFreshnessCheck: true },
    });
    const created = await cli('add-provider', ['providers', 'add', `${pluginId}/${providerId}`]);
    expect(created).toMatchObject({ ok: true, kind: 'providers_add', data: { created: true } });
    const data = created.data;
    if (!data || typeof data !== 'object' || !('connectionId' in data) || typeof data.connectionId !== 'string') {
      throw new Error('Missing fixture Provider connection ID');
    }
    const connectionId = data.connectionId;
    await expect(cli('enable-provider', ['providers', 'enable', connectionId])).resolves.toMatchObject({
      ok: true, kind: 'providers_enable', data: { machineId, scope: 'machine' },
    });

    const features = await fetchJson<{ capabilities?: { serverIdentity?: { serverIdentityId?: string } } }>(`${baseUrl}/v1/features`);
    const serverIdentityId = features.data?.capabilities?.serverIdentity?.serverIdentityId;
    if (!serverIdentityId) throw new Error('Missing Home server identity');

    const mintPath = bindExternalActionExecutionAuthorizationHttpPathV1(actionId);
    const dispatchPath = `${EXTERNAL_ACTION_HTTP_PATH_PREFIX_V1}${actionId}`;
    const refresh = async () => {
      // Use the signed root even for the installed Account. The daemon's
      // ordinary Machine admission path does not exercise its private reader.
      const { envelope, binding, material } = prepareRefresh(owner, serverIdentityId, machineId, connectionId);
      const minted = await postAction(baseUrl, owner.token, mintPath, { v: 1, machineId, envelope });
      expect(minted.status).toBe(200);
      const executionAuthorization = ExternalActionExecutionAuthorizationV1Schema.parse(minted.data);
      expect(executionAuthorization.binding).toMatchObject({
        serverIdentityId, installationId, accountEncryptionMode: 'e2ee',
        accountId: binding.accountId, custodianAccountId: binding.accountId,
        authentication: binding.authentication, actionId, machineId, requestId: binding.requestId, target: binding.target,
      });
      const dispatched = await postAction(baseUrl, owner.token, dispatchPath, { v: 1, machineId, envelope, executionAuthorization });
      expect(dispatched.status).toBe(200);
      const execution = openExternalActionResponseV2({ envelope: dispatched.data, request: envelope, binding, material });
      expect(execution).toMatchObject({ ok: true });
      if (!execution?.ok) throw new Error('Signed Provider refresh did not execute');
      const serialized = JSON.stringify(execution.result);
      expect(serialized.includes(billingValue)).toBe(false);
      expect(serialized.includes(secretId)).toBe(false);
      return DaemonProviderUsageRefreshResponseV1Schema.parse(execution.result);
    };
    const spend = { sourceId: 'spend', status: 'ok', snapshot: { providerId, meters: [{ used: 7 }] } };
    const unconfigured = { status: 'success', sources: [spend, { sourceId: 'credits', status: 'not_configured' }] };
    await expect(refresh()).resolves.toMatchObject(unconfigured);
    expect(requests).toEqual(['spend']);

    const setBilling = (savedSecretId: string | null) => cli(savedSecretId ? 'bind-billing' : 'clear-billing', [
      'actions', 'invoke', 'providers.connections.secrets.bind', '--input-json',
      JSON.stringify({ action: 'bindSecret', connectionId, machineId, scope: 'machine', credentialSlotId: billingSlot, savedSecretId }),
    ]);
    await expect(setBilling(secretId)).resolves.toMatchObject({ ok: true, data: { status: 'success' } });
    await expect(refresh()).resolves.toMatchObject({
      status: 'success',
      sources: [spend, { sourceId: 'credits', status: 'ok', snapshot: { providerId, meters: [{ used: 19 }] } }],
    });
    expect(requests).toEqual(['spend', 'spend', 'credits']);

    const foreign = prepareRefresh(outsider, serverIdentityId, machineId, connectionId);
    const refused = await postAction(baseUrl, outsider.token, mintPath, { v: 1, machineId, envelope: foreign.envelope });
    expect(refused.status).toBe(409);
    expect(refused.data).toMatchObject({ error: 'invalid_request', code: 'target_unavailable', requestId: foreign.binding.requestId });
    expect(requests).toEqual(['spend', 'spend', 'credits']);

    await expect(setBilling(null)).resolves.toMatchObject({ ok: true, data: { status: 'success' } });
    await expect(refresh()).resolves.toMatchObject(unconfigured);
    expect(requests).toEqual(['spend', 'spend', 'credits', 'spend']);
  } finally {
    try {
      await daemon?.stop();
    } finally {
      try {
        await home?.stop();
      } finally {
        provider.closeAllConnections();
        await new Promise<void>(resolve => provider.close(() => resolve()));
      }
    }
  }
}, 300_000);
