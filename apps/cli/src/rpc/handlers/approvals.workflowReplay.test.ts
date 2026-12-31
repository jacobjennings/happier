import { Buffer } from 'node:buffer';

import axios, { AxiosError } from 'axios';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  ACCOUNT_API_TOKENS_LIST_HTTP_PATH_V1,
  API_TOKEN_FULL_GRANT_V1,
  CURRENT_ACCOUNT_STORED_CONTENT_PROTOCOL_VERSION,
  type AccountApiTokenSummaryV1,
  type ApprovalRequest,
  type WorkflowAcceptedAuthorizationV1,
} from '@happier-dev/protocol';
import { RPC_METHODS } from '@happier-dev/protocol/rpc';
import { actionSpecToActionDefinitionV1, freezeWorkflowActionContractV1 } from '@happier-dev/protocol/actions/actionCatalog';
import { getActionSpec } from '@happier-dev/protocol/actions/actionSpecs';
import { materializeWorkflowAcceptedSnapshotV1 } from '@happier-dev/protocol/workflows/materializeWorkflowAcceptedSnapshotV1';
import type { WorkflowAcceptedOriginV1 } from '@happier-dev/protocol/workflows/workflowDefinitionV1';
import { sealWorkflowAcceptedSnapshotStoredEnvelopeV1, serializeWorkflowStoredContentEnvelopeV1 } from '@happier-dev/protocol/workflows/workflowStoredContentV1';

import { configuration, reloadConfiguration } from '@/configuration';
import { resetServerFeaturesClientForTests } from '@/features/serverFeaturesClient';
import { bootstrapAccountSettingsContext, resetInMemoryAccountSettingsContextForTests } from '@/settings/accountSettings/bootstrapAccountSettingsContext';
import type { RpcHandlerContext } from '@/api/rpc/types';

// Only true system boundaries are replaced: the daemon's credential/settings
// files, the Account server's HTTP routes (Axios and `fetch`), and nothing else.
// The production approval RPC composition, the credential-backed executor, the
// real CLI approval Artifact store and codecs, the daemon currentness owner and
// the daemon's own Workflow accepted-authorization owner all run for real.
const files = vi.hoisted(() => ({
  readStoredCredentials: vi.fn(),
  readSettings: vi.fn(),
}));
vi.mock('@/persistence', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/persistence')>(),
  readStoredCredentials: files.readStoredCredentials,
  readSettings: files.readSettings,
}));

import { registerApprovalRpcHandlers } from './approvals';
import { createCliActionExecutorFromCredentials } from '@/session/actions/createCliActionExecutorFromCredentials';
import { createCliApprovalsArtifactStore } from '@/session/actions/approvals/artifactStore';
import { buildWorkflowActionContext, createProductionDaemonWorkflowRuntime } from '@/daemon/workflows/daemonRuntime';
import { createWorkflowRunStorageTestkit } from '@/daemon/workflows/workflowRunStorage.testkit';
import { WORKFLOW_RUN_STORAGE_HTTP_PATH } from '@/daemon/workflows/workflowRunStorageClient';

const HOME_URL = 'https://workflow-replay-home.example.test';
const ACCOUNT_ID = 'account-workflow-replay';
const MACHINE_ID = 'machine-workflow-replay';
const RUN_ID = 'workflow-run-1';
const SERVER_IDENTITY = 'srv_workflow_replay';
const requester = { serverId: SERVER_IDENTITY, accountId: ACCOUNT_ID };
const starter = { requestRef: 'signed-start', requester };
const attribution = {
  requestRef: 'admitted-session-request',
  requester,
  persona: { serverId: SERVER_IDENTITY, sessionId: 'origin-session' },
  origin: null,
};
const causalOrigin = { kind: 'direct', actionRequestAttributionV1: attribution } satisfies WorkflowAcceptedOriginV1;
const starterOrigin = { kind: 'direct', authenticatedStarterV1: starter } satisfies WorkflowAcceptedOriginV1;
const WORKFLOW_CREDENTIAL_ID = '22222222-2222-4222-8222-222222222222';
const POOL_ID = '33333333-3333-4333-8333-333333333333';

function syntheticAccountToken(accountId: string): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${encode({ alg: 'none', typ: 'JWT' })}.${encode({ sub: accountId })}.signature`;
}

const credentials = {
  token: syntheticAccountToken(ACCOUNT_ID),
  encryption: null,
  credentialProvenance: 'stored_session' as const,
};

// Use a revocable credential for the causal-requester fixture.
const principal: WorkflowAcceptedAuthorizationV1['principal'] = {
  kind: 'api',
  accountId: ACCOUNT_ID,
  principalId: ACCOUNT_ID,
  credentialId: WORKFLOW_CREDENTIAL_ID,
};

let runStorage: ReturnType<typeof createWorkflowRunStorageTestkit> | undefined;
let runReads = 0;

async function retainRun(origin: WorkflowAcceptedOriginV1) {
  const result = await materializeWorkflowAcceptedSnapshotV1({
    definition: { version: 1, defaults: {}, inputs: [], blocks: [{
      kind: 'action', id: 'delete-pool', actionId: 'machines.pools.delete', input: {
        poolId: { kind: 'literal', value: POOL_ID },
        expectedRevision: { kind: 'literal', value: 3 },
      },
    }] },
    context: { source: { kind: 'inline' }, machineId: MACHINE_ID, inputs: {},
      executionTarget: { kind: 'detached_run' }, workspaceTarget: { project: {
        machineId: MACHINE_ID, directory: '/repo', checkoutRootPath: '/repo',
      } }, origin, authorization: { principal: origin.actionRequestAttributionV1 ? principal : { kind: 'host' } } },
    admission: { kind: 'user' },
    effects: { resolveTargetAvailability: async () => true,
      readActionContract: async () => freezeWorkflowActionContractV1(actionSpecToActionDefinitionV1(getActionSpec('machines.pools.delete'))) },
  });
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  const accepted = result.snapshot;
  runStorage = createWorkflowRunStorageTestkit({
    runId: RUN_ID, machineId: MACHINE_ID, accountId: ACCOUNT_ID, origin: { kind: 'direct' }, state: 'running',
    acceptedEnvelope: serializeWorkflowStoredContentEnvelopeV1(sealWorkflowAcceptedSnapshotStoredEnvelopeV1({
      mode: 'plain', binding: { v: 1, purpose: 'accepted_snapshot', accountId: ACCOUNT_ID, runId: RUN_ID },
      acceptedSnapshot: accepted,
    })),
  });
  return accepted;
}

const rows = new Map<string, Record<string, unknown>>();
let currentTokens: unknown[] = [];
const poolDeletes: unknown[] = [];

function tokenSummary(tokenId: string): AccountApiTokenSummaryV1 {
  return {
    tokenId,
    label: 'Workflow token',
    displayPrefix: 'hap_v1_22222222',
    createdAt: '2026-09-01T00:00:00.000Z',
    lastUsedAt: null,
    expiresAt: null,
    hasEncryptionAccess: false,
    hasUnattendedTeamAccess: false,
    grant: API_TOKEN_FULL_GRANT_V1,
    parentTokenId: null,
    activeChildCount: 0,
    embedConfig: null,
  };
}

function installAccountServer(): void {
  vi.spyOn(axios, 'get').mockImplementation(async (url: string) => {
    if (url === `${HOME_URL}/v1/account/profile`) {
      return { status: 200, data: { id: ACCOUNT_ID } };
    }
    if (url === `${HOME_URL}/v2/account/settings`) {
      return { status: 200, data: { content: { t: 'plain', v: {} }, version: 1 } };
    }
    if (url === `${HOME_URL}/v1/account/encryption`) {
      return { status: 200, data: { mode: 'plain', updatedAt: 1 } };
    }
    if (url === `${HOME_URL}/v1/account/encryption/currentness`) {
      return { status: 200, data: { mode: 'plain', version: 1, signingKeyFingerprint: null, contentKeyFingerprint: null, updatedAt: 1 } };
    }
    const artifactPrefix = `${HOME_URL}/v1/artifacts/`;
    if (url.startsWith(artifactPrefix)) {
      const id = decodeURIComponent(url.slice(artifactPrefix.length));
      return { status: rows.has(id) ? 200 : 404, data: rows.get(id) };
    }
    throw Object.assign(new Error(`unexpected GET ${url}`), { code: 'ENOTFOUND' });
  });
  vi.spyOn(axios, 'post').mockImplementation(async (url: string, raw: unknown) => {
    const body = raw as Record<string, unknown>;
    if (url === HOME_URL + WORKFLOW_RUN_STORAGE_HTTP_PATH && body.operation === 'get') {
      runReads++;
      if (!runStorage || body.runId !== RUN_ID) {
        throw Object.assign(new AxiosError('Workflow Run not found'), {
          response: { status: 404, data: { error: 'run_not_found' } },
        });
      }
      return { status: 200, data: await runStorage.execute({ operation: 'get', runId: RUN_ID }) };
    }
    if (url === `${HOME_URL}/v1/artifacts`) {
      rows.set(String(body.id), { ...body, ownerAccountId: ACCOUNT_ID, access: 'owner', encryptionMode: 'plain',
        headerVersion: 1, bodyVersion: 1, seq: 1, createdAt: 1, updatedAt: 1 });
      return { status: 200, data: { id: body.id, headerVersion: 1, bodyVersion: 1 } };
    }
    const artifactPrefix = `${HOME_URL}/v1/artifacts/`;
    if (!url.startsWith(artifactPrefix)) {
      throw Object.assign(new Error(`unexpected POST ${url}`), { code: 'ENOTFOUND' });
    }
    const id = decodeURIComponent(url.slice(artifactPrefix.length));
    const existing = rows.get(id)!;
    // The Account server's versioned Artifact CAS contract.
    if (
      (body.expectedHeaderVersion !== undefined && body.expectedHeaderVersion !== existing.headerVersion)
      || (body.expectedBodyVersion !== undefined && body.expectedBodyVersion !== existing.bodyVersion)
    ) {
      return { status: 200, data: { success: false, error: 'version-mismatch' } };
    }
    const headerVersion = Number(existing.headerVersion) + (body.header === undefined ? 0 : 1);
    const bodyVersion = Number(existing.bodyVersion) + (body.body === undefined ? 0 : 1);
    rows.set(id, {
      ...existing,
      ...(body.header === undefined ? {} : { header: body.header }),
      ...(body.body === undefined ? {} : { body: body.body }),
      headerVersion,
      bodyVersion,
    });
    return { status: 200, data: { success: true, headerVersion, bodyVersion } };
  });
  vi.spyOn(axios, 'request').mockImplementation(async (config) => {
    const { url, data } = config as { url?: string; data?: unknown };
    if (url === `${HOME_URL}${ACCOUNT_API_TOKENS_LIST_HTTP_PATH_V1}`) {
      return { status: 200, data: { tokens: currentTokens } };
    }
    if (url === `${HOME_URL}/v1/machines/pools/delete`) {
      poolDeletes.push(data);
      return { status: 200, data: { poolId: POOL_ID, deleted: true } };
    }
    throw Object.assign(new Error(`unexpected request ${url}`), { code: 'ENOTFOUND' });
  });
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
    features: {},
    capabilities: {
      serverIdentity: { serverIdentityId: SERVER_IDENTITY },
      accountStoredContentCompatibility: {
        v: 1,
        minimumProtocolVersion: 2,
        currentProtocolVersion: CURRENT_ACCOUNT_STORED_CONTENT_PROTOCOL_VERSION,
        declarationTransport: 'http-header-and-socket-auth-v1',
      },
    },
  }), { status: 200, headers: { 'content-type': 'application/json' } })));
}

let originalServerUrl: string | undefined;

beforeAll(() => {
  originalServerUrl = process.env.HAPPIER_SERVER_URL;
  process.env.HAPPIER_SERVER_URL = HOME_URL;
  reloadConfiguration();
});

afterAll(() => {
  if (originalServerUrl === undefined) delete process.env.HAPPIER_SERVER_URL;
  else process.env.HAPPIER_SERVER_URL = originalServerUrl;
  reloadConfiguration();
});

beforeEach(async () => {
  rows.clear();
  runStorage = undefined;
  runReads = 0;
  poolDeletes.length = 0;
  currentTokens = [tokenSummary(WORKFLOW_CREDENTIAL_ID)];
  resetInMemoryAccountSettingsContextForTests();
  resetServerFeaturesClientForTests();
  files.readStoredCredentials.mockResolvedValue(credentials);
  files.readSettings.mockResolvedValue({ machineId: MACHINE_ID });
  installAccountServer();
  await bootstrapAccountSettingsContext({ credentials, mode: 'blocking', refresh: 'force' });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  resetInMemoryAccountSettingsContextForTests();
  resetServerFeaturesClientForTests();
});

/**
 * The daemon's Workflow accepted-authorization owner for the Workflow-side
 * executor. The approval RPC production composition reconstructs the same
 * owner from stored credentials and settings when replay begins.
 */
function daemonWorkflowCurrentness() {
  return createProductionDaemonWorkflowRuntime({
    credentials,
    accountId: ACCOUNT_ID,
    serverId: configuration.activeServerId,
  }).isAcceptedAuthorizationCurrent;
}

/**
 * A Workflow Run's leaf asks for a dangerous Action through the same executor
 * composition the Workflow coordinator uses; the Action policy defers it to a
 * durable approval. A present user then approves it through the one approval
 * transition owner, as the UI approval writer does.
 */
async function createApprovedWorkflowApproval(
  workflowAcceptedAuthorizationCurrentness: ReturnType<typeof daemonWorkflowCurrentness>,
  origin?: WorkflowAcceptedOriginV1,
): Promise<string> {
  const { artifactId, open } = await createOpenWorkflowApproval(workflowAcceptedAuthorizationCurrentness, origin);
  const store = createCliApprovalsArtifactStore({ credentials });
  const approved = await store.approvalsUpdate({
    artifactId,
    serverId: null,
    request: {
      ...open,
      status: 'approved',
      updatedAtMs: open.updatedAtMs + 1,
      decision: { kind: 'approve', authority: 'present_user', decidedAtMs: open.updatedAtMs + 1 },
    } as ApprovalRequest,
  });
  expect(approved).toEqual({ ok: true });
  return artifactId;
}

async function createOpenWorkflowApproval(
  workflowAcceptedAuthorizationCurrentness: ReturnType<typeof daemonWorkflowCurrentness>,
  origin: WorkflowAcceptedOriginV1 = causalOrigin,
): Promise<Readonly<{ artifactId: string; open: ApprovalRequest }>> {
  const accepted = await retainRun(origin);
  const { authorization } = accepted;
  const workflowExecutor = createCliActionExecutorFromCredentials({
    credentials,
    machineId: MACHINE_ID,
    workflowAcceptedAuthorizationCurrentness,
  });
  const admitted = await workflowExecutor.execute(
    'machines.pools.delete',
    { poolId: POOL_ID, expectedRevision: 3 },
    {
      ...buildWorkflowActionContext({ runId: RUN_ID, authorization, origin: accepted.origin }),
      actionRequestId: `${RUN_ID}:delete-pool`,
    },
  );
  expect(admitted, JSON.stringify(admitted)).toMatchObject({ ok: true, result: { kind: 'approval_request_created' } });
  expect(poolDeletes).toHaveLength(0);
  const artifactId = String((admitted as { result: { artifactId: string } }).result.artifactId);

  const store = createCliApprovalsArtifactStore({ credentials });
  const open = await store.approvalsGet({ artifactId, serverId: null }) as ApprovalRequest;
  expect(open).toMatchObject({
    v: 2,
    status: 'open',
    executionOriginV1: { caller: { kind: 'workflowRun', authorization } },
  });
  return { artifactId, open };
}

function registerProductionApprovalHandlerMap() {
  const handlers = new Map<string, (input: unknown, context?: RpcHandlerContext) => Promise<unknown>>();
  registerApprovalRpcHandlers({
    rpcHandlerManager: {
      registerHandler(method, handler) {
        handlers.set(method, handler);
      },
    },
  });
  return handlers;
}

function getReplayHandler() {
  const replay = registerProductionApprovalHandlerMap().get(RPC_METHODS.APPROVAL_REQUEST_REPLAY_APPROVED);
  if (!replay) throw new Error('approval replay handler was not registered');
  return replay;
}

describe('machine RPC replay of a deferred Workflow-origin approval', () => {
  const presentUser = { callerAuthority: 'present_user', signal: new AbortController().signal } satisfies RpcHandlerContext;

  it.each([['causal requester', causalOrigin], ['authenticated starter', starterOrigin]] as const)(
    'replays the exact %s once and returns settled history after Run custody is gone', async (_scenario, origin) => {
      const workflowAcceptedAuthorizationCurrentness = daemonWorkflowCurrentness();
      const artifactId = await createApprovedWorkflowApproval(workflowAcceptedAuthorizationCurrentness, origin);
      const replay = getReplayHandler();

      const firstReplay = await replay({ artifactId }, presentUser);
      expect(firstReplay, JSON.stringify(firstReplay)).toMatchObject({
        ok: true,
        result: { status: 'executed' },
      });
      const readsBeforeSettlementObservation = runReads;
      expect(readsBeforeSettlementObservation).toBeGreaterThan(0);
      runStorage = undefined;
      await expect(replay({ artifactId }, presentUser)).resolves.toMatchObject({
        ok: true,
        result: { status: 'executed' },
      });

      expect(runReads).toBe(readsBeforeSettlementObservation);
      expect(poolDeletes).toEqual([{ poolId: POOL_ID, expectedRevision: 3 }]);
      const store = createCliApprovalsArtifactStore({ credentials });
      await expect(store.approvalsGet({ artifactId, serverId: null })).resolves.toMatchObject({
        status: 'executed',
        execution: { ok: true },
      });
    },
  );

  it.each(['different starter', 'different causal requester reference', 'missing requester custody', 'missing Run'] as const)(
    'refuses an unsettled approval with %s before performing its effect', async variant => {
      const artifactId = await createApprovedWorkflowApproval(daemonWorkflowCurrentness(),
        variant === 'different causal requester reference' ? causalOrigin : starterOrigin);
      if (variant === 'different starter') {
        await retainRun({ kind: 'direct', authenticatedStarterV1: { ...starter, requestRef: 'another-start' } });
      } else if (variant === 'different causal requester reference') {
        await retainRun({ kind: 'direct', actionRequestAttributionV1: { ...attribution, requestRef: 'another-request' } });
      } else if (variant === 'missing requester custody') {
        await retainRun({ kind: 'direct' });
      } else {
        runStorage = undefined;
      }

      const replay = getReplayHandler();
      await expect(replay({ artifactId }, presentUser)).resolves.toMatchObject({
        ok: true,
        result: { status: 'failed', execution: { errorCode: 'approval_stale', effectAttempted: false } },
      });
      expect(poolDeletes).toHaveLength(0);
    },
  );

  it('refuses the effect once the accepted authorization credential is revoked before replay', async () => {
    const workflowAcceptedAuthorizationCurrentness = daemonWorkflowCurrentness();
    const artifactId = await createApprovedWorkflowApproval(workflowAcceptedAuthorizationCurrentness);
    const replay = getReplayHandler();

    // Revoking the Workflow's API credential leaves the daemon Account itself
    // authenticated; only the Run's accepted authorization is no longer current.
    currentTokens = [];

    await expect(replay({ artifactId }, presentUser)).resolves.toMatchObject({
      ok: true,
      result: { status: 'failed' },
    });
    expect(poolDeletes).toHaveLength(0);
    const store = createCliApprovalsArtifactStore({ credentials });
    await expect(store.approvalsGet({ artifactId, serverId: null })).resolves.toMatchObject({
      status: 'failed',
      execution: { ok: false, errorCode: 'approval_stale' },
    });
  });

  it('grants the private replay method no decision authority over an open approval', async () => {
    const { artifactId } = await createOpenWorkflowApproval(daemonWorkflowCurrentness());
    const handlers = registerProductionApprovalHandlerMap();

    // The machine RPC decide path is an automation surface; only a present
    // user decides an approval.
    await expect(handlers.get(RPC_METHODS.APPROVAL_REQUEST_DECIDE)?.({
      artifactId,
      decision: 'approve',
    })).resolves.toMatchObject({ ok: false, errorCode: 'present_user_required' });
    // Replay consumes only an already-approved Artifact.
    await expect(handlers.get(RPC_METHODS.APPROVAL_REQUEST_REPLAY_APPROVED)?.({
      artifactId,
      decision: 'approve',
      authority: 'present_user',
    })).resolves.not.toMatchObject({ ok: true, result: { status: 'executed' } });

    expect(poolDeletes).toHaveLength(0);
    const store = createCliApprovalsArtifactStore({ credentials });
    await expect(store.approvalsGet({ artifactId, serverId: null })).resolves.toMatchObject({
      status: 'open',
    });
  });
});
