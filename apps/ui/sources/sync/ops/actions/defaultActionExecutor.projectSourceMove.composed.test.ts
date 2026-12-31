import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ARTIFACT_PLAIN_DATA_KEY_MARKER, encodePlainArtifactStoredContent } from '@happier-dev/protocol/storage/artifactStoredContent';
import { DEPLOYMENT_ENVIRONMENT_ARTIFACT_KIND_V1 } from '@happier-dev/deployment-protocol/v1';
import { createDeploymentEnvironmentDetailV1 } from '@happier-dev/deployment-protocol/testing/v1';
import { createActionExecutor } from '@happier-dev/protocol/actions/actionExecutor';
import { ActionApprovalRequestCreatedResultSchema } from '@happier-dev/protocol/actions/actionExecutionResult';
import { RPC_METHODS } from '@happier-dev/protocol/rpc/methods';
import { formatSharedSavedSecretRefV1 } from '@happier-dev/protocol/account/settings/savedSecretReferenceV1';

import { standardCleanup } from '@/dev/testkit/cleanup/standardCleanup';
import { createActionExecutorBoundaryFixture } from '@/dev/testkit/fixtures/actionExecutorBoundary';
import { createHomeGovernanceHarness, installHomeGovernanceBoundaries } from '@/dev/testkit/harness/homeGovernanceHarness';
import { loadSyncSingletonForTests } from '@/dev/testkit/harness/syncSingletonLoader';

vi.mock('react-native', async () => (await import('@/dev/testkit/mocks/reactNative')).createReactNativeWebMock());

const homes = createHomeGovernanceHarness();
installHomeGovernanceBoundaries(homes);
await loadSyncSingletonForTests();
const { createDefaultActionExecutor } = await import('./defaultActionExecutor');
const { createUiClientActionReverseHandler } = await import('./clientActionReverseDispatch');
const { createClientActionReverseDispatcher } = await import('../../../../../cli/src/session/actions/clientActionReverseDispatch');

const actionId = 'projects.sources.moveToTeam';
const account = { kind: 'account', accountId: 'alice' } as const;
const team = { kind: 'team', teamId: 'team-builders' } as const;
const sourcePath = '/v1/projects/sources/source-app';
const inventoryPath = '/v1/deployments/environments';
const machinePath = '/v1/machines/machine-a/access';
const artifactPath = '/v1/artifacts/artifact-environment/access/grants';
const homeIdentity = 'srv_move_source';
const usedSecretRef = formatSharedSavedSecretRefV1('deployment-secret');

async function fixture(options: {
    sourceRevision?: number;
    revisionAfterReview?: number;
    inventoryCoverage?: 'complete' | 'partial' | null;
    grantsPending?: boolean;
    loseOwnerReceipt?: boolean;
    needsBindingContinuity?: boolean;
} = {}) {
    const serverId = await homes.addHome({ name: 'Source Home', serverUrl: 'https://source-move.test',
        serverIdentityId: homeIdentity, accountId: account.accountId, teamsEnabled: true, currentAccount: true });
    const source = { id: 'source-app', name: 'App', revision: options.sourceRevision ?? 1, owner: account,
        createdByAccountId: account.accountId, audience: [] };
    const detail = createDeploymentEnvironmentDetailV1();
    const content = options.needsBindingContinuity ? { ...detail.content, bindings: [{
        purpose: 'variable', name: 'DEPLOYMENT_SECRET', phase: 'runtime',
        source: { kind: 'secret', ref: usedSecretRef, resourceRevision: 1 },
    }] } : detail.content;
    const environment = { ...detail.environment, serverId: homeIdentity, owner: account,
        controllerMachineId: 'machine-a', buildMachineId: 'machine-a', runtimeTargetLinkId: undefined };
    const environmentPath = `${inventoryPath}/${environment.id}`;
    const homeEffects: string[] = [];
    let sourceReads = 0;
    homes.answer(serverId, `GET ${sourcePath}`, { select: () => ({
        body: { ok: true, source: { ...source, revision: sourceReads++ === 0
            ? source.revision : options.revisionAfterReview ?? source.revision }, canManage: true },
    }) });
    homes.answer(serverId, `PATCH ${sourcePath}`, { select: input => {
        expect(input).toMatchObject({ expectedRevision: 1, patch: { owner: team } });
        homeEffects.push('source');
        return options.loseOwnerReceipt ? { dispatchThenFail: true }
            : { body: { ok: true, source: { ...source, owner: team, revision: 2 }, canManage: true } };
    } });
    const { inventoryCoverage = 'complete' } = options;
    homes.answer(serverId, `GET ${inventoryPath}`, { body: { ok: true, items: [environment], nextCursor: null,
        ...(inventoryCoverage === null ? {} : { coverage: inventoryCoverage }) } });
    homes.answer(serverId, `GET ${environmentPath}`, { body: { ok: true, environment, targetLinks: [],
        retainedTargetLinkCleanupCompleteIds: [] } });
    homes.answer(serverId, `GET ${environmentPath}/deployments`, { body: { ok: true, items: [], nextCursor: null } });
    homes.answer(serverId, `GET ${environmentPath}/domains`, { body: { ok: true, environmentId: environment.id, revision: environment.revision, domains: [], nextCursor: null } });
    homes.answer(serverId, '/v1/projects/source-app/deployment-defaults',
        { body: { ok: true, projectSourceId: source.id, sourceRevision: source.revision, revision: 0, content: null } });
    homes.answer(serverId, '/v1/auth/api-tokens/list', { body: { tokens: [] } });
    homes.answer(serverId, '/v3/automations', { body: { automations: [], nextCursor: null } });
    const custodian = { accountId: account.accountId, displayName: 'Alice' };
    let directGrantAdded = false;
    homes.answer(serverId, `GET ${machinePath}`, { select: () => {
        const currentCustodian = directGrantAdded ? { accountId: 'bob', displayName: 'Bob' } : custodian;
        return { body: { machineId: 'machine-a', custodian: currentCustodian, canManage: true, grants: [],
            ownDirectGrant: directGrantAdded, ownAccessSources: [],
            access: { custodian: currentCustodian, role: 'manage', resourceMode: 'plain', accessState: 'ready' } } };
    } });
    homes.answer(serverId, `PUT ${machinePath}`, { select: input => {
        expect(input).toMatchObject({ principal: team, level: 'admin' });
        homeEffects.push('machine');
        return { body: { kind: 'saved', grant: { machineId: 'machine-a', principal: team, level: 'admin' },
            readiness: options.grantsPending ? 'key_pending' : 'ready', canPrepareKeys: false } };
    } });
    const seeded = await homes.artifacts(serverId).handle('/v1/artifacts', { method: 'POST', body: JSON.stringify({
        id: environment.contentArtifactId, dataEncryptionKey: ARTIFACT_PLAIN_DATA_KEY_MARKER,
        header: encodePlainArtifactStoredContent({ kind: DEPLOYMENT_ENVIRONMENT_ARTIFACT_KIND_V1, title: 'App' }),
        body: encodePlainArtifactStoredContent({ body: JSON.stringify(content) }),
    }) });
    expect(seeded?.ok).toBe(true);
    const projection = { artifactId: environment.contentArtifactId, ownerAccountId: account.accountId, access: 'owner', grants: [] };
    homes.answer(serverId, `GET ${artifactPath}`, { body: projection });
    homes.answer(serverId, `PUT ${artifactPath}`, { select: input => {
        expect(input).toMatchObject({ principal: team, accessLevel: 'admin' });
        homeEffects.push('artifact');
        return { body: { ...projection, changed: true, grants: [{ principal: team, accessLevel: 'admin',
            createdByAccountId: account.accountId, createdAt: 1, display: { name: 'Builders' } }] } };
    } });
    return { serverId, homeEffects, addDirectGrant: () => { directGrantAdded = true; }, input: { serverId, sourceId: source.id, expectedRevision: 1,
        teamId: team.teamId, requestKey: 'move-source' } };
}

function remoteCaller(serverId: string) {
    const receive = createUiClientActionReverseHandler({ serverId, accountId: account.accountId, isCurrent: () => true });
    return createActionExecutor(createActionExecutorBoundaryFixture({
        clientActionExecute: createClientActionReverseDispatcher(() => ({
            hasConnectedClientRpcHandler: method => method === RPC_METHODS.UI_ACTION_EXECUTE,
            callConnectedClientRpc: async (method, payload, options) => {
                expect(method).toBe(RPC_METHODS.UI_ACTION_EXECUTE);
                expect(options.answeringClient).toEqual({ clientId: 'answering-app', requireSingle: true });
                options.onIssued();
                return { ok: true, result: await receive(payload, { signal: options.signal ?? new AbortController().signal }) };
            },
        })),
    }));
}

describe('Project Source Move in the answering client', () => {
    beforeEach(async () => { await homes.reset(); });
    afterEach(() => { standardCleanup(); });

    it('uses reviewed child Actions to grant destination access before committing the exact owner update', async () => {
        const { serverId, input, homeEffects } = await fixture();
        const result = await createDefaultActionExecutor().executeConfirmed(actionId, input, { serverId });
        expect(result, JSON.stringify(result)).toMatchObject({ ok: true,
            result: { kind: 'completed', source: { id: input.sourceId, owner: team, revision: 2 }, childOperations: [] } });
        expect(homeEffects).toEqual(['machine', 'artifact', 'source']);
    });

    it('returns a stale Source revision before deployment reads or child effects', async () => {
        const { serverId, input, homeEffects } = await fixture({ sourceRevision: 2 });
        const result = await createDefaultActionExecutor().executeConfirmed(actionId, input, { serverId });
        expect(result).toMatchObject({ ok: false, errorCode: 'source_conflict' });
        expect(homes.requests.some(({ path }) => path.split('?')[0] === inventoryPath)).toBe(false);
        expect(homeEffects).toEqual([]);
    });

    it('refuses a Source edit between inventory and dispatch before the first grant', async () => {
        const { serverId, input, homeEffects } = await fixture({ revisionAfterReview: 2 });
        const result = await createDefaultActionExecutor().executeConfirmed(actionId, input, { serverId });
        expect(result).toMatchObject({ ok: true, result: { ok: false, error: 'source_conflict', current: { revision: 2 } } });
        expect(homeEffects).toEqual([]);
    });

    it.each(['partial', null] as const)('refuses deployment inventory with coverage %s', async inventoryCoverage => {
        const { serverId, input, homeEffects } = await fixture({ inventoryCoverage });
        const result = await createDefaultActionExecutor().executeConfirmed(actionId, input, { serverId });
        expect(result).toMatchObject({ ok: false, errorCode: 'deployment_content_unavailable' });
        expect(homeEffects).toEqual([]);
    });

    it('refuses an answering-client invocation without its reviewed parent custody', async () => {
        const { serverId, input, homeEffects } = await fixture();
        const reverse = createUiClientActionReverseHandler({ serverId, accountId: account.accountId, isCurrent: () => true });
        const result = await reverse({ v: 1, actionId, input, context: { surface: 'cli', authority: 'account_automation' } },
            { signal: new AbortController().signal });
        expect(result.execution).toMatchObject({ ok: true, result: { kind: 'held', childOperations: [] } });
        expect(homeEffects).toEqual([]);
    });

    it.each(['cli', 'mcp', 'agent'] as const)('reviews the %s proposal on the answering client before running its children', async surface => {
        const { serverId, input, homeEffects } = await fixture();
        const pending = await remoteCaller(serverId).execute(actionId, { ...input, clientId: 'answering-app' },
            { serverId, surface, defaultSessionId: 'background-session',
                authority: surface === 'cli' ? 'present_user' : 'account_automation',
                ...(surface === 'cli' ? { externalActionTarget: { kind: 'machine', machineId: 'daemon' } } : {}) });
        expect(pending, JSON.stringify(pending)).toMatchObject({ ok: true });
        if (!pending.ok) throw new Error(pending.errorCode);
        const { artifactId } = ActionApprovalRequestCreatedResultSchema.parse(pending.result);
        expect(homeEffects).toEqual([]);
        const stored = homes.artifacts(serverId).readPlainBody(artifactId);
        expect(JSON.parse(stored ?? 'null')).toMatchObject({ preview: { hostReviewedChildren: { children: expect.arrayContaining([
            { action: 'projects.sources.update', role: 'source-owner',
                input: { serverId, sourceId: input.sourceId, expectedRevision: 1, patch: { owner: team } } },
        ]) } } });
        const decided = await createDefaultActionExecutor().execute('approval.request.decide', { artifactId, decision: 'approve' }, { serverId });
        expect(decided, JSON.stringify(decided)).toMatchObject({ ok: true, result: { status: 'executed',
            execution: { ok: true, result: { kind: 'completed', source: { owner: team, revision: 2 } } } } });
        expect(homeEffects).toEqual(['machine', 'artifact', 'source']);
    });

    it('refuses the retained approval if its personal access withdrawal has changed', async () => {
        const { serverId, input, homeEffects, addDirectGrant } = await fixture();
        const pending = await remoteCaller(serverId).execute(actionId, { ...input, clientId: 'answering-app' },
            { serverId, surface: 'cli', authority: 'present_user' });
        if (!pending.ok) throw new Error(pending.errorCode);
        const { artifactId } = ActionApprovalRequestCreatedResultSchema.parse(pending.result);
        addDirectGrant();
        const result = await createDefaultActionExecutor().execute('approval.request.decide', { artifactId, decision: 'approve' }, { serverId });
        expect(result).toMatchObject({ ok: true, result: { status: 'failed', execution: { ok: false, errorCode: 'approval_stale' } } });
        expect(homeEffects).toEqual([]);
    });

    it('holds an answered Move that still depends on a Saved Secret binding', async () => {
        const { serverId, input, homeEffects } = await fixture({ needsBindingContinuity: true });
        const pending = await remoteCaller(serverId).execute(actionId, { ...input, clientId: 'answering-app' },
            { serverId, surface: 'mcp', authority: 'account_automation' });
        if (!pending.ok) throw new Error(pending.errorCode);
        const { artifactId } = ActionApprovalRequestCreatedResultSchema.parse(pending.result);
        const stored = homes.artifacts(serverId).readPlainBody(artifactId);
        expect(JSON.parse(stored ?? 'null')).toMatchObject({ preview: { moveToTeam: {
            usedSecrets: [{ ref: usedSecretRef, resourceRevision: 1 }],
        } } });
        const result = await createDefaultActionExecutor().execute('approval.request.decide', { artifactId, decision: 'approve' }, { serverId });
        expect(result).toMatchObject({ ok: true, result: { status: 'executed',
            execution: { ok: true, result: { kind: 'held', source: { owner: account, revision: 1 } } } } });
        expect(homeEffects).toEqual([]);
    });

    it('reports a partial transfer when the granted Machine still needs recipient keys', async () => {
        const { serverId, input, homeEffects } = await fixture({ grantsPending: true });
        const result = await createDefaultActionExecutor().executeConfirmed(actionId, input, { serverId });
        expect(result).toMatchObject({ ok: true, result: { kind: 'partial', source: { owner: account, revision: 1 }, childOperations: [] } });
        expect(homeEffects).toEqual(['machine']);
    });

    it('keeps a lost owner acknowledgement uncertain after the destination grants', async () => {
        const { serverId, input, homeEffects } = await fixture({ loseOwnerReceipt: true });
        const result = await createDefaultActionExecutor().executeConfirmed(actionId, input, { serverId });
        expect(result).toMatchObject({ ok: true, result: { kind: 'outcome_unknown', childOperations: [] } });
        expect(homeEffects).toEqual(['machine', 'artifact', 'source']);
    });
});
