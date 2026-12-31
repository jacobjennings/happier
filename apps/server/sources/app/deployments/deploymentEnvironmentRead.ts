import {
    DeploymentEnvironmentGetResultV1Schema, type DeploymentEnvironmentGetInputV1,
    DeploymentEnvironmentListResultV1Schema, DeploymentReceiptListResultV1Schema, DeploymentDomainListResultV1Schema,
    deploymentInProgressStates,
} from '@happier-dev/protocol/deployments/deploymentActionsV1';
import type { RegistryAppUpdateAdmissionV1 } from '@happier-dev/protocol/registries';
import { readProjectSourceInTx } from '@/app/projects/sources/projectSourceService';
import { readCurrentServerIdentityId } from '@/app/serverIdentity/serverIdentity';
import type { TeamOperationAuthenticationContext } from '@/app/teams/actorContext';
import { inReadSnapshot, type Tx } from '@/storage/inTx';
import { portableQueryChunks } from '@/storage/portableQueryChunks';

import { ARTIFACT_LIST_PAGE_MAX_ITEMS_V1 } from '@happier-dev/protocol/artifacts/artifactListSelectionV1';
import type { ProjectSourceV1 } from '@happier-dev/protocol/projects/sources/projectSourceV1';
import type { DeploymentEnvironment } from '@prisma/client';
import { hasUnplacedRetainedDeploymentLink, readCompletedRetainedDeploymentLinkIdsInTx, readDeploymentAcceptedExecution, readDeploymentDomainPlacements } from './deploymentInventoryFacts';

export type Reader = Readonly<{ accountId: string; serverId: string; authentication: TeamOperationAuthenticationContext }>;
const invalidContent = { ok: false, error: 'deployment_content_unavailable' } as const;
const unavailable = { ok: false, error: 'deployment_unavailable' } as const;

function readSource(tx: Tx, reader: Reader, sourceId: string) {
    return readProjectSourceInTx(tx, reader.accountId, { serverId: reader.serverId, sourceId }, reader.authentication);
}

function contentReference(row: { contentArtifactId: string; contentHeaderVersion: number; contentBodyVersion: number }) {
    return { contentArtifactId: row.contentArtifactId, contentHeaderVersion: row.contentHeaderVersion,
        contentBodyVersion: row.contentBodyVersion };
}

function projectEnvironment(row: DeploymentEnvironment, source: ProjectSourceV1, serverId: string) {
    return {
        v: 1, id: row.id, serverId, projectSourceId: row.projectSourceId, revision: row.revision,
        owner: source.owner,
        protection: row.protection, purpose: row.purpose, deployerMode: row.deployerMode,
        controllerMachineId: row.controllerMachineId, buildMachineId: row.buildMachineId ?? undefined,
        ingress: row.edgeMachineId ? { kind: 'edgeCaddy', edgeMachineId: row.edgeMachineId } : undefined,
        runtimeTargetLinkId: row.runtimeTargetLinkId ?? undefined,
        previewTemplateEnvironmentId: row.previewTemplateEnvironmentId ?? undefined,
        previewRepositoryId: row.previewRepositoryId ?? undefined,
        previewPullRequestId: row.previewPullRequestId ?? undefined,
        previewTargetLinkId: row.previewTargetLinkId ?? undefined,
        contentArtifactId: row.contentArtifactId, contentHeaderVersion: row.contentHeaderVersion, contentBodyVersion: row.contentBodyVersion,
        capabilities: { role: 'reader', read: true, deploy: false, manage: false, manageBindings: false, manageTargets: false, delete: false },
        createdByAccountId: row.createdByAccountId, createdAtMs: row.createdAt.getTime(), updatedAtMs: row.updatedAt.getTime(),
        deletedAtMs: row.deletedAt?.getTime(),
    };
}

type Page = { cursor?: string; limit?: number };
const pageSize = (input: Page) => Math.min(input.limit ?? ARTIFACT_LIST_PAGE_MAX_ITEMS_V1, ARTIFACT_LIST_PAGE_MAX_ITEMS_V1);
const afterCursor = (input: Page) => input.cursor ? { id: { gt: input.cursor } } : {};
const nextCursor = (rows: readonly { id: string }[], size: number) => rows.length > size ? rows[size - 1]!.id : null;

/** Inventory coverage is Source-scoped and includes every retained row for a Source manager. */
export function listSourceDeploymentEnvironments(input: Page & { projectSourceId: string; includeDeleted?: true }, reader: Reader) {
    return inReadSnapshot(async tx => {
        if (await readCurrentServerIdentityId(process.env, tx) !== reader.serverId) return unavailable;
        const source = await readSource(tx, reader, input.projectSourceId);
        if (!source.ok || (input.includeDeleted && !source.canManage)) return unavailable;
        const size = pageSize(input);
        const rows = await tx.deploymentEnvironment.findMany({ where: { projectSourceId: input.projectSourceId,
            ...(input.includeDeleted ? {} : { deletedAt: null }), ...afterCursor(input) },
            orderBy: { id: 'asc' }, take: size + 1 });
        const result = DeploymentEnvironmentListResultV1Schema.safeParse({
            ok: true, items: rows.slice(0, size).map(row => projectEnvironment(row, source.source, reader.serverId)),
            nextCursor: nextCursor(rows, size), coverage: 'complete',
        });
        return result.success ? result.data : invalidContent;
    });
}

async function loadInventoryEnvironment(tx: Tx, reader: Reader, environmentId: string, includeRetained: boolean) {
    if (await readCurrentServerIdentityId(process.env, tx) !== reader.serverId) return null;
    const row = await tx.deploymentEnvironment.findUnique({ where: {
        id: environmentId, ...(includeRetained ? {} : { deletedAt: null }),
    } });
    if (!row) return null;
    const source = await readSource(tx, reader, row.projectSourceId);
    if (!source.ok || (includeRetained && !source.canManage)) return null;
    return { row, source: source.source };
}

export function listDeploymentReceipts(input: Page & { environmentId: string; inProgressOnly?: true }, reader: Reader) {
    return inReadSnapshot(async tx => {
        if (!await loadInventoryEnvironment(tx, reader, input.environmentId, true)) return unavailable;
        const size = pageSize(input);
        const rows = await tx.deployment.findMany({ where: { environmentId: input.environmentId, ...afterCursor(input),
            ...(input.inProgressOnly ? { state: { in: deploymentInProgressStates() } } : {}) },
            orderBy: { id: 'asc' }, take: size + 1 });
        const active = new Set(deploymentInProgressStates());
        const page = rows.slice(0, size).map(row => ({ row, execution: readDeploymentAcceptedExecution(row) }));
        if (page.some(({ row, execution }) => active.has(row.state) && !execution)) return invalidContent;
        const result = DeploymentReceiptListResultV1Schema.safeParse({
            ok: true, nextCursor: nextCursor(rows, size),
            items: page.map(({ row, execution }) => ({
                v: 1, id: row.id, environmentId: row.environmentId, targetLinkId: row.targetLinkId, revision: row.revision,
                operation: row.operation, state: row.state, requestKey: row.requestKey, requestedByAccountId: row.requestedByAccountId,
                actionOperationId: row.actionOperationId, acceptedExecution: execution ?? undefined,
                predecessorDeploymentId: row.predecessorDeploymentId ?? undefined,
                rollbackOfDeploymentId: row.rollbackOfDeploymentId ?? undefined, promotedFromDeploymentId: row.promotedFromDeploymentId ?? undefined,
                approvalId: row.approvalId ?? undefined, cancelRequestedAtMs: row.cancelRequestedAt?.getTime(),
                requestedAtMs: row.requestedAt.getTime(), startedAtMs: row.startedAt?.getTime(), settledAtMs: row.settledAt?.getTime(),
                ...contentReference(row),
            })),
        });
        return result.success ? result.data : invalidContent;
    });
}

export function listDeploymentDomains(input: Page & { environmentId: string }, reader: Reader) {
    return inReadSnapshot(async tx => {
        const loaded = await loadInventoryEnvironment(tx, reader, input.environmentId, true);
        if (!loaded) return unavailable;
        const size = pageSize(input);
        const rows = await tx.deploymentDomain.findMany({ where: { environmentId: input.environmentId, ...afterCursor(input) },
            orderBy: { id: 'asc' }, take: size + 1 });
        const domains = [];
        for (const row of rows.slice(0, size)) {
            const placements = readDeploymentDomainPlacements(row, reader.serverId);
            if (!placements) return invalidContent;
            domains.push({
                v: 1, id: row.id, environmentId: row.environmentId, targetLinkId: row.targetLinkId, revision: row.revision,
                state: row.state, ...contentReference(row), createdByAccountId: row.createdByAccountId, placements,
                observedAtMs: row.observedAt?.getTime(), createdAtMs: row.createdAt.getTime(), updatedAtMs: row.updatedAt.getTime(),
                deletedAtMs: row.deletedAt?.getTime(),
            });
        }
        const result = DeploymentDomainListResultV1Schema.safeParse({
            ok: true, environmentId: loaded.row.id, revision: loaded.row.revision, nextCursor: nextCursor(rows, size), domains,
        });
        return result.success ? result.data : invalidContent;
    });
}

/** The Home owns live Environment selection and projects the existing v0.3 read contract. */
export function readDeploymentEnvironment(input: DeploymentEnvironmentGetInputV1, reader: Reader, expectedRevision?: number) {
    return inReadSnapshot(async tx => {
        if (expectedRevision !== undefined && input.includeRetainedTargetLinkCleanup) return unavailable;
        const includeRetained = input.includeRetainedTargetLinkCleanup === true;
        const loaded = await loadInventoryEnvironment(tx, reader, input.environmentId, includeRetained);
        if (!loaded) return unavailable;
        const { row, source } = loaded;
        if (expectedRevision !== undefined && row.revision !== expectedRevision) return { ok: false, error: 'deployment_conflict' } as const;

        // The finite check consumes only the Environment pin. Ordinary metadata reads include link headers.
        const links = expectedRevision === undefined ? await tx.deploymentTargetLink.findMany({
            where: { environmentId: row.id }, include: { machines: { orderBy: { position: 'asc' } } },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        }) : [];
        const receipts = includeRetained ? await tx.deployment.findMany({ where: { environmentId: row.id } }) : [];
        const completed = includeRetained ? await readCompletedRetainedDeploymentLinkIdsInTx(tx, row, links, receipts) : [];
        if (includeRetained && hasUnplacedRetainedDeploymentLink(links, row.deletedAt, new Set(completed))) return invalidContent;
        const result = DeploymentEnvironmentGetResultV1Schema.safeParse({
            ok: true,
            environment: projectEnvironment(row, source, reader.serverId),
            ...(includeRetained ? { retainedTargetLinkCleanupCompleteIds: completed } : {}),
            targetLinks: links.map(link => ({
                v: 1, id: link.id, environmentId: link.environmentId, revision: link.revision, role: link.role,
                source: link.sourceKind === 'plugin'
                    ? { kind: 'plugin', contribution: { pluginId: link.pluginId, localId: link.contributionLocalId } }
                    : { kind: 'host', id: link.hostTargetId },
                targetKind: link.targetKind,
                // The fork's V1 wire records a detached link through the disposition timestamps.
                state: link.state === 'detached' && (link.detachedAt || link.deletedAt) ? 'none' : link.state,
                machines: link.machines.map(member => member.machineId),
                members: link.machines.map(({ machineId, installationId, state }) => ({ machineId, installationId, state })),
                machineId: link.machineId ?? undefined, installationId: link.installationId ?? undefined,
                activeDeploymentId: link.activeDeploymentId ?? undefined, predecessorTargetLinkId: link.predecessorTargetLinkId ?? undefined,
                contentArtifactId: link.contentArtifactId, contentHeaderVersion: link.contentHeaderVersion, contentBodyVersion: link.contentBodyVersion,
                createdByAccountId: link.createdByAccountId, createdAtMs: link.createdAt.getTime(), updatedAtMs: link.updatedAt.getTime(),
                deletedAtMs: link.deletedAt?.getTime(), detachedAtMs: link.detachedAt?.getTime(),
            })),
        });
        return result.success ? result.data : invalidContent;
    });
}

/** A signed update can open only an exact current content reference of a readable selected Environment. */
export async function readRegistryAppArtifactRevisionInTx(
    tx: Tx, reader: Reader, admission: RegistryAppUpdateAdmissionV1, artifactId: string,
): Promise<Readonly<{ headerVersion: number; bodyVersion: number }> | undefined> {
    for (const demands of portableQueryChunks({ values: admission.environments, bindingsPerValue: 2, fixedBindings: 1 })) {
        const candidates = await tx.deploymentEnvironment.findMany({
            where: { deletedAt: null, contentArtifactId: artifactId,
                OR: demands.map(({ environmentId, expectedRevision }) => ({ id: environmentId, revision: expectedRevision })) },
            select: { projectSourceId: true, contentHeaderVersion: true, contentBodyVersion: true,
                contentArtifact: { select: { headerVersion: true, bodyVersion: true } } },
        });
        for (const candidate of candidates) {
            const { headerVersion, bodyVersion } = candidate.contentArtifact;
            if (headerVersion !== candidate.contentHeaderVersion || bodyVersion !== candidate.contentBodyVersion) continue;
            if ((await readSource(tx, reader, candidate.projectSourceId)).ok) return { headerVersion, bodyVersion };
        }
    }
}
