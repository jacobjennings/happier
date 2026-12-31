import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ARTIFACT_PLAIN_DATA_KEY_MARKER, encodePlainArtifactStoredContent } from '@happier-dev/protocol/storage/artifactStoredContent';
import { DEPLOYMENT_ENVIRONMENT_ARTIFACT_KIND_V1 } from '@happier-dev/deployment-protocol/v1';
import { createDeploymentEnvironmentDetailV1 } from '@happier-dev/deployment-protocol/testing/v1';

import { standardCleanup } from '@/dev/testkit/cleanup/standardCleanup';
import { createHomeGovernanceHarness, installHomeGovernanceBoundaries } from '@/dev/testkit/harness/homeGovernanceHarness';
import { loadSyncSingletonForTests } from '@/dev/testkit/harness/syncSingletonLoader';

vi.mock('react-native', async () => (await import('@/dev/testkit/mocks/reactNative')).createReactNativeWebMock());

const homes = createHomeGovernanceHarness();
installHomeGovernanceBoundaries(homes);
await loadSyncSingletonForTests();
const { createDefaultActionExecutor } = await import('./defaultActionExecutor');
const { createUiClientActionReverseHandler } = await import('./clientActionReverseDispatch');

const actionId = 'projects.sources.moveToTeam';
const account = { kind: 'account', accountId: 'alice' } as const;
const team = { kind: 'team', teamId: 'team-builders' } as const;
const sourcePath = '/v1/projects/sources/source-app';
const inventoryPath = '/v1/deployments/environments';
const machinePath = '/v1/machines/machine-a/access';
const artifactPath = '/v1/artifacts/artifact-environment/access/grants';
const homeIdentity = 'srv_move_source';

async function fixture(options: {
    sourceRevision?: number;
    revisionAfterReview?: number;
    inventoryCoverage?: 'complete' | 'partial' | null;
    grantsPending?: boolean;
    loseOwnerReceipt?: boolean;
} = {}) {
    const serverId = await homes.addHome({ name: 'Source Home', serverUrl: 'https://source-move.test',
        serverIdentityId: homeIdentity, accountId: account.accountId, teamsEnabled: true, currentAccount: true });
    const source = { id: 'source-app', name: 'App', revision: options.sourceRevision ?? 1, owner: account,
        createdByAccountId: account.accountId, audience: [] };
    const detail = createDeploymentEnvironmentDetailV1();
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
    homes.answer(serverId, `GET ${machinePath}`, { body: { machineId: 'machine-a', custodian, canManage: true, grants: [],
        ownDirectGrant: false, ownAccessSources: [], access: { custodian, role: 'manage', resourceMode: 'plain', accessState: 'ready' } } });
    homes.answer(serverId, `PUT ${machinePath}`, { select: input => {
        expect(input).toMatchObject({ principal: team, level: 'admin' });
        homeEffects.push('machine');
        return { body: { kind: 'saved', grant: { machineId: 'machine-a', principal: team, level: 'admin' },
            readiness: options.grantsPending ? 'key_pending' : 'ready', canPrepareKeys: false } };
    } });
    const seeded = await homes.artifacts(serverId).handle('/v1/artifacts', { method: 'POST', body: JSON.stringify({
        id: environment.contentArtifactId, dataEncryptionKey: ARTIFACT_PLAIN_DATA_KEY_MARKER,
        header: encodePlainArtifactStoredContent({ kind: DEPLOYMENT_ENVIRONMENT_ARTIFACT_KIND_V1, title: 'App' }),
        body: encodePlainArtifactStoredContent({ body: JSON.stringify(detail.content) }),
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
    return { serverId, homeEffects, input: { serverId, sourceId: source.id, expectedRevision: 1,
        teamId: team.teamId, requestKey: 'move-source' } };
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
