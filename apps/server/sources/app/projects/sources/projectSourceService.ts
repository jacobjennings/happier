import { isDeepStrictEqual } from 'node:util';
import { createHash } from 'node:crypto';
import { z } from 'zod/mini';
import * as privacyKit from 'privacy-kit';
import { decodePlainArtifactStoredContent } from '@happier-dev/protocol/storage/artifactStoredContent';
import { createStoredReadSchema } from '@happier-dev/protocol/json/storedReadSchema';
import {
    ProjectSourceGrantV1Schema, ProjectSourceOwnerV1Schema, ProjectSourceV1StoredSchema, PROJECT_SOURCES_ACCOUNT_CHANGE_ENTITY_ID_V1,
    ProjectSourcesCreateInputV1Schema, ProjectSourcesReadInputV1Schema,
    ProjectSourcesUpdateInputV1Schema, ProjectSourcesDeleteInputV1Schema, ProjectSourcesListInputV1Schema,
    type ProjectSourceV1, type ProjectSourceOwnerV1, type ProjectSourceGrantV1, type SourceAttachmentV1,
    type ProjectSourceAttachmentIntentV1, type ProjectSourcesFailureV1,
    type ProjectSourcesReadOutputV1, type ProjectSourcesListOutputV1, type ProjectSourcesDeleteOutputV1,
} from '@happier-dev/protocol/projects/sources/projectSourceV1';
import { isProjectSourceAttachmentKindV1 } from '@happier-dev/protocol/projects/sources/projectSourceAttachmentAdmissionV1';
import { applyPromptStackIntentV1 } from '@happier-dev/protocol/prompts/library/promptStacksV1';
import { isTeamPrincipalRoleV1 } from '@happier-dev/protocol/teams';
import type { Prisma } from '@prisma/client';
import type { Tx } from '@/storage/inTx';
import { defaultRepeatKeyExpiresAt, fetchRepeatKey, saveRepeatKey } from '@/storage/queue/repeatKey';
import { readTransactionDatabaseTime } from '@/storage/transactionDatabaseTime';
import { markAccountsChanged } from '@/app/changes/markAccountChanged';
import { readArtifactHeaderForCallerInTx } from '@/app/artifacts/artifactAccessService';
import {
    resolveTeamActorContextsInTx, qualifyTeamOperationAuthenticationsInTx,
    type TeamOperationAuthenticationContext,
} from '@/app/teams/actorContext';
import { isEffectiveTeamMembership } from '@/app/teams/memberships/effectiveMembership';
import {
    resolveEffectiveTeamGroupIdsForAccountInTx, EFFECTIVE_TEAM_GROUP_MEMBERSHIP_WHERE,
} from '@/app/teams/groups/effectiveGroupMembership';

import { hasProjectSourceOwnerContinuityInTx } from './projectSourceOwnerContinuity';

const storedAudience = createStoredReadSchema(z.array(ProjectSourceGrantV1Schema));
type Authentication = Partial<TeamOperationAuthenticationContext>;
type SourceRow = NonNullable<Awaited<ReturnType<Tx['projectSource']['findUnique']>>>;
// Canonically admitted DTOs contain JSON only; remove optional undefined fields at the DB boundary.
const json = (value: unknown): Prisma.InputJsonValue => JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;
const unavailable = (): ProjectSourcesFailureV1 & { error: 'source_unavailable' } => ({ ok: false, error: 'source_unavailable' });
const invalid = (): ProjectSourcesFailureV1 & { error: 'source_invalid' } => ({ ok: false, error: 'source_invalid' });
const denied = (): ProjectSourcesFailureV1 & { error: 'source_access_denied' } => ({ ok: false, error: 'source_access_denied' });

function sourceOwnerFromRow(row: SourceRow) {
    return ProjectSourceOwnerV1Schema.safeParse(row.ownerAccountId !== null && row.ownerTeamId === null
        ? { kind: 'account', accountId: row.ownerAccountId }
        : row.ownerTeamId !== null && row.ownerAccountId === null
            ? { kind: 'team', teamId: row.ownerTeamId }
            : null);
}

function sourceOwnerWrite(owner: ProjectSourceOwnerV1) {
    return owner.kind === 'account'
        ? { ownerAccountId: owner.accountId, ownerTeamId: null }
        : { ownerAccountId: null, ownerTeamId: owner.teamId };
}

function sourceFromRow(row: SourceRow) {
    const owner = sourceOwnerFromRow(row);
    if (!owner.success) return owner;
    return ProjectSourceV1StoredSchema.safeParse({
        id: row.id, revision: row.revision, name: row.name, repository: row.repository,
        ...(row.defaultRef === null ? {} : { defaultRef: row.defaultRef }),
        ...(row.subdir === null ? {} : { subdir: row.subdir }),
        owner: owner.data, audience: row.audience, createdByAccountId: row.createdByAccountId, attachments: row.attachments,
    });
}

/** Current membership and credential owners decide; Home governance never grants Source management. */
async function admissionInTx(tx: Tx, actorAccountId: string, grants: readonly ProjectSourceGrantV1[], authentication: Authentication, owners: readonly ProjectSourceOwnerV1[] = []) {
    const account = await tx.account.findUnique({ where: { id: actorAccountId }, select: { status: true } });
    const active = account?.status === 'active';
    const teamIds = [...new Set([...grants.map(grant => grant.principal), ...owners].flatMap(principal => principal.kind === 'account' ? [] : [principal.teamId]))];
    const contexts = await resolveTeamActorContextsInTx(tx, { teamIds, actorAccountId });
    const qualified = await qualifyTeamOperationAuthenticationsInTx(tx, { contexts: [...contexts.values()], ...authentication });
    const groups = new Map(await Promise.all(teamIds.map(async teamId => [teamId,
        new Set(await resolveEffectiveTeamGroupIdsForAccountInTx(tx, { teamId, accountId: actorAccountId }))] as const)));
    const admittedTeam = (teamId: string) => {
        const context = qualified.get(teamId)?.ok === true ? contexts.get(teamId) : undefined;
        return context?.membership && isEffectiveTeamMembership({ accountStatus: context.accountStatus,
            membershipStatus: context.membership.status, teamArchivedAt: context.team.archivedAt }) ? context : undefined;
    };
    const canManageOwner = (owner: ProjectSourceOwnerV1) => active && (owner.kind === 'account'
        ? owner.accountId === actorAccountId : admittedTeam(owner.teamId)?.teamCapabilities.manageSettings === true);
    const canReadPrincipal = (principal: ProjectSourceGrantV1['principal']) => {
        if (principal.kind === 'account') return principal.accountId === actorAccountId;
        const context = admittedTeam(principal.teamId);
        if (context?.teamCapabilities.manageSettings === true) return true;
        if (!context?.membership) return false;
        return principal.kind === 'team' ? isTeamPrincipalRoleV1(context.membership.role)
            : groups.get(principal.teamId)?.has(principal.groupId) === true;
    };
    return {
        active, canManageOwner, admittedTeam,
        canManage(owner: ProjectSourceOwnerV1, audience: readonly ProjectSourceGrantV1[]) {
            return active && (canManageOwner(owner) || audience.some(({ principal }) => principal.kind !== 'account'
                && admittedTeam(principal.teamId)?.teamCapabilities.manageSettings === true));
        },
        canRead(owner: ProjectSourceOwnerV1, audience: readonly ProjectSourceGrantV1[]) {
            return active && (canReadPrincipal(owner) || audience.some(({ principal }) => canReadPrincipal(principal)));
        },
    };
}

async function validateAudienceInTx(tx: Tx, actorAccountId: string, audience: readonly ProjectSourceGrantV1[], authentication: Authentication): Promise<boolean> {
    const admission = await admissionInTx(tx, actorAccountId, audience, authentication);
    if (!admission.active) return false;
    for (const { principal } of audience) {
        if (principal.kind === 'account') {
            if (!(await tx.account.findFirst({ where: { id: principal.accountId, status: 'active' }, select: { id: true } }))) return false;
        } else {
            if (admission.admittedTeam(principal.teamId)?.teamCapabilities.manageSettings !== true) return false;
            if (principal.kind === 'group' && !(await tx.teamGroup.findFirst({ where: { id: principal.groupId, teamId: principal.teamId, archivedAt: null }, select: { id: true } }))) return false;
        }
    }
    return true;
}

/** Content-free AccountChange invalidation reuses the existing commit-boundary publisher. */
async function publishInTx(tx: Tx, sources: readonly ProjectSourceV1[]): Promise<void> {
    const accountIds = new Set<string>();
    for (const source of sources) for (const principal of [
        ...source.audience.map(grant => grant.principal), ...(source.owner ? [source.owner] : []),
    ]) {
        if (principal.kind === 'account') accountIds.add(principal.accountId);
        else if (principal.kind === 'team') {
            const members = await tx.teamMembership.findMany({ where: { teamId: principal.teamId, status: 'active', account: { status: 'active' }, team: { archivedAt: null } }, select: { accountId: true } });
            members.forEach(member => accountIds.add(member.accountId));
        } else {
            const members = await tx.teamGroupMembership.findMany({ where: { ...EFFECTIVE_TEAM_GROUP_MEMBERSHIP_WHERE, teamGroupId: principal.groupId, group: { teamId: principal.teamId, archivedAt: null } }, select: { teamMembership: { select: { accountId: true } } } });
            members.forEach(member => accountIds.add(member.teamMembership.accountId));
            const administrators = await tx.teamMembership.findMany({ where: { teamId: principal.teamId,
                status: 'active', role: { in: ['owner', 'admin'] }, account: { status: 'active' }, team: { archivedAt: null } }, select: { accountId: true } });
            administrators.forEach(member => accountIds.add(member.accountId));
        }
    }
    const existing = await tx.account.findMany({ where: { id: { in: [...accountIds] } }, select: { id: true } });
    await markAccountsChanged(tx, { accountIds: existing.map(account => account.id), entityId: PROJECT_SOURCES_ACCOUNT_CHANGE_ENTITY_ID_V1 });
}

async function loadInTx(tx: Tx, actorAccountId: string, sourceId: string, authentication: Authentication) {
    const row = await tx.projectSource.findUnique({ where: { id: sourceId } });
    if (!row) return { ok: false as const, failure: unavailable() };
    const audience = storedAudience.safeParse(row.audience);
    const grants = audience.success ? audience.data : [];
    const owner = sourceOwnerFromRow(row);
    if (!owner.success) return { ok: false as const, failure: unavailable() };
    const admission = await admissionInTx(tx, actorAccountId, grants, authentication, [owner.data]);
    if (!admission.canRead(owner.data, grants)) return { ok: false as const, failure: unavailable() };
    const parsed = sourceFromRow(row);
    if (!parsed.success) return { ok: false as const, failure: invalid() };
    return { ok: true as const, source: parsed.data, owner: owner.data, canManageOwner: admission.canManageOwner(owner.data), canManage: admission.canManage(owner.data, grants) };
}

function exactRef(a: SourceAttachmentV1, b: SourceAttachmentV1, serverId: string): boolean {
    if (a.purpose !== b.purpose) return false;
    if (a.purpose === 'context' && b.purpose === 'context') return a.entry.id === b.entry.id;
    if (a.purpose !== 'dashboard' || b.purpose !== 'dashboard') return false;
    return a.ref.artifactId === b.ref.artifactId && a.ref.kind === b.ref.kind
        && (a.ref.serverId ?? serverId) === (b.ref.serverId ?? serverId);
}

async function attachAdmissionInTx(tx: Tx, actorAccountId: string, sourceServerId: string, attachment: SourceAttachmentV1): Promise<ProjectSourcesFailureV1 | null> {
    if (attachment.purpose === 'context' && attachment.entry.placement !== 'system_append') return invalid();
    const ref = attachment.purpose === 'context' ? attachment.entry.ref : attachment.ref;
    // Qualified foreign refs are admitted by the canonical Account-side Artifact reader, like opaque E2EE kind semantics.
    // This transaction grants no document rights, and a local same-id Artifact is never a substitute for another Home.
    if (ref.serverId !== undefined && ref.serverId !== sourceServerId) return null;
    const opened = await readArtifactHeaderForCallerInTx(tx, { actorAccountId, artifactId: ref.artifactId });
    if (!opened.ok) return { ok: false, error: 'artifact_unavailable' };
    if (opened.artifact.encryptionMode === 'plain') {
        const header: unknown = decodePlainArtifactStoredContent(privacyKit.encodeBase64(opened.artifact.header));
        if (!isProjectSourceAttachmentKindV1(attachment.purpose, ref.kind, header)) return { ok: false, error: 'artifact_wrong_kind' };
    }
    // E2EE kind admission belongs to the Account-side Action client; recheck access and mode without opening ciphertext.
    return null;
}

async function applyAttachmentInTx(tx: Tx, actorAccountId: string, serverId: string, source: ProjectSourceV1, intent: ProjectSourceAttachmentIntentV1) {
    const attachments = [...(source.attachments ?? [])];
    if (intent.kind === 'attach') {
        const failure = await attachAdmissionInTx(tx, actorAccountId, serverId, intent.attachment);
        if (failure) return { ok: false as const, failure };
        const existing = attachments.find(attachment => exactRef(attachment, intent.attachment, serverId));
        if (existing?.purpose === 'context' && !isDeepStrictEqual(existing, intent.attachment)) return { ok: false as const, failure: invalid() };
        if (!existing) attachments.push(intent.attachment);
    } else if (intent.kind === 'detach') {
        return { ok: true as const, attachments: attachments.filter(attachment => intent.purpose === 'context'
            ? !(attachment.purpose === 'context' && attachment.entry.id === intent.attachmentId)
            : !exactRef(attachment, { purpose: 'dashboard', ref: intent.ref }, serverId)) };
    } else {
        const index = attachments.findIndex(attachment => attachment.purpose === 'context' && attachment.entry.id === intent.attachmentId);
        const attachment = attachments[index];
        if (index < 0 || attachment?.purpose !== 'context') return { ok: false as const, failure: invalid() };
        if (intent.kind === 'budget' || intent.kind === 'set_enabled') {
            const applied = applyPromptStackIntentV1({ promptStack: [attachment.entry] }, intent.kind === 'budget'
                ? { kind: 'set_budget', entryId: intent.attachmentId, maxChars: intent.maxChars }
                : { kind: 'set_enabled', entryId: intent.attachmentId, enabled: intent.enabled });
            if (!applied.ok) return { ok: false as const, failure: invalid() };
            attachments[index] = { ...attachment, entry: applied.row.promptStack[0]! };
        } else {
            if (intent.beforeId === intent.attachmentId) return { ok: true as const, attachments };
            if (intent.beforeId !== null && !attachments.some(item => item.purpose === 'context' && item.entry.id === intent.beforeId)) return { ok: false as const, failure: invalid() };
            attachments.splice(index, 1);
            const destination = intent.beforeId === null ? attachments.length : attachments.findIndex(item => item.purpose === 'context' && item.entry.id === intent.beforeId);
            attachments.splice(destination, 0, attachment);
        }
    }
    return { ok: true as const, attachments };
}

/** Create metadata once per actor's intent; replay reads current admitted state, never duplicates an unavailable row. */
export async function createProjectSourceInTx(tx: Tx, actorAccountId: string, input: unknown, authentication: Authentication = {}): Promise<ProjectSourcesReadOutputV1> {
    const parsed = ProjectSourcesCreateInputV1Schema.safeParse(input);
    if (!parsed.success || !parsed.data.repository) return invalid();
    const audience = parsed.data.audience ?? [];
    const actor = await tx.account.findUnique({ where: { id: actorAccountId }, select: { status: true } });
    if (actor?.status !== 'active') return denied();
    const owner = parsed.data.owner ?? { kind: 'account' as const, accountId: actorAccountId };
    if (owner.kind === 'account' ? owner.accountId !== actorAccountId
        : !(await admissionInTx(tx, actorAccountId, [], authentication, [owner])).canManageOwner(owner)) return denied();
    const requestKey = `projects.sources.create:${actorAccountId}:${parsed.data.requestKey}`;
    const digest = createHash('sha256').update(JSON.stringify([parsed.data.serverId, parsed.data.name,
        parsed.data.repository, parsed.data.defaultRef ?? null, parsed.data.subdir ?? null, audience, ...(owner.kind === 'team' ? [owner] : [])])).digest('base64url');
    const now = await readTransactionDatabaseTime(tx);
    const recorded = await fetchRepeatKey(tx, requestKey, now);
    if (recorded !== null) {
        const [recordedDigest, sourceId] = recorded.split(':');
        if (recordedDigest !== digest || !sourceId) return { ok: false, error: 'source_conflict' };
        const replay = await loadInTx(tx, actorAccountId, sourceId, authentication);
        return replay.ok ? { ok: true, source: replay.source, canManage: replay.canManage }
            : { ok: false, error: 'source_conflict' };
    }
    if (!(await validateAudienceInTx(tx, actorAccountId, audience, authentication))) return denied();
    const row = await tx.projectSource.create({ data: { createdByAccountId: actorAccountId, ...sourceOwnerWrite(owner),
        name: parsed.data.name, repository: json(parsed.data.repository), defaultRef: parsed.data.defaultRef,
        subdir: parsed.data.subdir, audience: json(audience), attachments: [] } });
    const source = sourceFromRow(row);
    if (!source.success) throw new Error('Canonical Source write failed stored admission');
    await saveRepeatKey(tx, requestKey, `${digest}:${row.id}`, defaultRepeatKeyExpiresAt(now));
    await publishInTx(tx, [source.data]);
    return { ok: true, source: source.data, canManage: true };
}

/** Read disclosure is admitted from current Account, Team and Group lifetimes. */
export async function readProjectSourceInTx(tx: Tx, actorAccountId: string, input: unknown, authentication: Authentication = {}): Promise<Extract<ProjectSourcesReadOutputV1, { ok: true }> | (ProjectSourcesFailureV1 & { error: 'source_invalid' | 'source_unavailable' })> {
    const parsed = ProjectSourcesReadInputV1Schema.safeParse(input);
    if (!parsed.success) return invalid();
    const loaded = await loadInTx(tx, actorAccountId, parsed.data.sourceId, authentication);
    return loaded.ok ? { ok: true, source: loaded.source, canManage: loaded.canManage } : loaded.failure;
}

/** Revision CAS protects metadata and exact attachment intents, never document rights or bytes. */
export async function updateProjectSourceInTx(tx: Tx, actorAccountId: string, input: unknown, authentication: Authentication = {}): Promise<ProjectSourcesReadOutputV1> {
    const parsed = ProjectSourcesUpdateInputV1Schema.safeParse(input);
    if (!parsed.success) return invalid();
    const loaded = await loadInTx(tx, actorAccountId, parsed.data.sourceId, authentication);
    if (!loaded.ok) return loaded.failure;
    if (!loaded.canManage) return denied();
    const source = loaded.source;
    if (source.revision !== parsed.data.expectedRevision) return { ok: false, error: 'source_conflict', current: source };
    const patch = parsed.data.patch;
    if (patch.repository === null) return invalid();
    const owner = patch.owner ?? loaded.owner;
    const ownerChanged = !isDeepStrictEqual(owner, loaded.owner);
    if (ownerChanged && (!loaded.canManageOwner || loaded.owner.kind !== 'account' || owner.kind !== 'team'
        || (authentication.authenticationAuthority !== undefined && authentication.authenticationAuthority !== 'present_user')
        || Object.keys(patch).length !== 1)) return denied();
    const nextAdmission = ownerChanged || patch.audience
        ? await admissionInTx(tx, actorAccountId, patch.audience ?? source.audience, authentication, [owner])
        : null;
    if (ownerChanged && !nextAdmission?.canManageOwner(owner)) return denied();
    if (patch.audience && !(await validateAudienceInTx(tx, actorAccountId, patch.audience, authentication))) return denied();
    const next: ProjectSourceV1 = { ...source, owner, ...(patch.name === undefined ? {} : { name: patch.name }),
        ...(patch.repository === undefined ? {} : { repository: patch.repository }),
        ...(patch.audience === undefined ? {} : { audience: patch.audience }) };
    if (patch.defaultRef !== undefined) { delete next.defaultRef; if (patch.defaultRef !== null) next.defaultRef = patch.defaultRef; }
    if (patch.subdir !== undefined) { delete next.subdir; if (patch.subdir !== null) next.subdir = patch.subdir; }
    if (patch.attachment) {
        const applied = await applyAttachmentInTx(tx, actorAccountId, parsed.data.serverId, source, patch.attachment);
        if (!applied.ok) return applied.failure;
        next.attachments = applied.attachments;
    }
    if (ownerChanged && owner.kind === 'team' && !await hasProjectSourceOwnerContinuityInTx(tx, {
        actorAccountId, serverId: parsed.data.serverId, source: next, owner,
    })) return { ok: false, error: 'source_backend_unavailable' };
    const changed = !isDeepStrictEqual(source, next);
    const result = await tx.projectSource.updateMany({ where: { id: source.id, revision: source.revision }, data: {
        name: next.name, ...(ownerChanged ? sourceOwnerWrite(owner) : {}), repository: json(next.repository), defaultRef: next.defaultRef ?? null,
        subdir: next.subdir ?? null, audience: json(next.audience), attachments: json(next.attachments ?? []),
        ...(changed ? { revision: { increment: 1 } } : {}),
    } });
    if (result.count !== 1) {
        const current = await loadInTx(tx, actorAccountId, source.id, authentication);
        return current.ok ? { ok: false, error: 'source_conflict', current: current.source } : current.failure;
    }
    if (changed) { next.revision++; await publishInTx(tx, [source, next]); }
    return { ok: true, source: next, canManage: nextAdmission?.canManage(owner, next.audience) ?? loaded.canManage };
}

/** Removing metadata never invokes daemon, filesystem, setup, or Artifact deletion. */
export async function deleteProjectSourceInTx(tx: Tx, actorAccountId: string, input: unknown, authentication: Authentication = {}): Promise<Extract<ProjectSourcesDeleteOutputV1, { ok: true }> | (ProjectSourcesFailureV1 & { error: 'source_invalid' | 'source_unavailable' | 'source_access_denied' | 'source_conflict' })> {
    const parsed = ProjectSourcesDeleteInputV1Schema.safeParse(input);
    if (!parsed.success) return invalid();
    const loaded = await loadInTx(tx, actorAccountId, parsed.data.sourceId, authentication);
    if (!loaded.ok) return loaded.failure;
    if (!loaded.canManage) return denied();
    if (loaded.source.revision !== parsed.data.expectedRevision) return { ok: false, error: 'source_conflict', current: loaded.source };
    const result = await tx.projectSource.deleteMany({ where: { id: loaded.source.id, revision: parsed.data.expectedRevision } });
    if (result.count !== 1) {
        const current = await loadInTx(tx, actorAccountId, loaded.source.id, authentication);
        return current.ok ? { ok: false, error: 'source_conflict', current: current.source } : current.failure;
    }
    await publishInTx(tx, [loaded.source]);
    return { ok: true, sourceId: loaded.source.id, revision: loaded.source.revision };
}

/** Search and coverage are over admitted metadata, not an unfiltered database page. */
export async function listProjectSourcesInTx(tx: Tx, actorAccountId: string, input: unknown, authentication: Authentication = {}): Promise<Extract<ProjectSourcesListOutputV1, { ok: true }> | (ProjectSourcesFailureV1 & { error: 'source_invalid' | 'source_unavailable' })> {
    const parsed = ProjectSourcesListInputV1Schema.safeParse(input);
    if (!parsed.success) return invalid();
    const rows = await tx.projectSource.findMany({ orderBy: { id: 'asc' }, ...(parsed.data.cursor ? { where: { id: { gt: parsed.data.cursor } } } : {}) });
    const entries = rows.flatMap(row => {
        const owner = sourceOwnerFromRow(row);
        const audience = storedAudience.safeParse(row.audience);
        return owner.success ? [{ row, owner: owner.data, grants: audience.success ? audience.data : [] }] : [];
    });
    const admission = await admissionInTx(tx, actorAccountId, entries.flatMap(entry => entry.grants),
        authentication, entries.map(entry => entry.owner));
    if (!admission.active) return unavailable();
    const admitted: ProjectSourceV1[] = [];
    for (const { row, owner, grants } of entries) {
        if (!admission.canRead(owner, grants)) continue;
        const source = sourceFromRow(row);
        if (!source.success) return invalid();
        admitted.push(source.data);
    }
    const query = parsed.data.query?.trim().toLocaleLowerCase();
    const sources = admitted.filter(source => (!parsed.data.audience || isDeepStrictEqual(source.owner, parsed.data.audience)
            || source.audience.some(grant => isDeepStrictEqual(grant.principal, parsed.data.audience)))
        && (!query || [source.name, source.repository?.repository.nameWithOwner, source.defaultRef, source.subdir].some(value => value?.toLocaleLowerCase().includes(query))));
    const page = parsed.data.limit === undefined ? sources : sources.slice(0, parsed.data.limit);
    const complete = page.length === sources.length;
    return { ok: true, sources: page, coverage: { complete, nextCursor: complete ? null : page.at(-1)?.id ?? null } };
}
