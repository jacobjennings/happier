import { createRegistryHostV1, RegistryFetchErrorV1,
    RegistryFetchRequestV1Schema, RegistryFetchResponseV1Schema, REGISTRY_ACTION_INPUT_SCHEMAS_V1, REGISTRY_ACTION_OUTPUT_SCHEMAS_V1,
    type RegistrySourceDescriptorV1, type RegistrySourcesRecordV1, type RegistryFetchRequestV1, type RegistryActionIdV1, type RegistryContentRefV1,
} from '@happier-dev/protocol/registries';
import { readPromptLibraryCatalogRecordV1, updatePromptLibraryRegistrySourcesV1,
    type PromptLibraryStackActionPortV1 } from '@happier-dev/protocol/prompts/library/promptLibraryCatalogV1';
import type { ActionExecutorContext, ActionExecutorDeps } from '@happier-dev/protocol/actions/executor/types';
import type { ActionId } from '@happier-dev/protocol/actions/actionIds';
import { withActionAccountRequestSignal, type LazyActionAccountContext } from '@/sync/ops/actions/actionAccountContext';
import { createUiRegistryHttpV1 } from './registryHttpV1';
import { projectPluginRegistrySources, projectRegistrySourceSnapshot, registryReadSourceRevision } from './pluginRegistrySources';
import { readCurrentAppShellPluginUiProjection } from '@/components/appShell/plugins/committedPluginUiProjection';
import { invalidatePromptLibraryCatalogAfterAcknowledgedMutation } from '@/sync/engine/settings/promptLibraryCatalogEngine';
import type { ServerAccountScope } from '@/sync/domains/scope/serverAccountScope';
import { resolveUiAccountActionFallbackMachineId } from '@/sync/ops/actions/accountActionDeps';

/** Prefer the pin's materialization while it is still advertised. After replacement,
 * only Machines supplying the same packaged source can check its upstream catalog. */
export function resolveUiPackagedAppSupplier(scope: ServerAccountScope,
    input: Readonly<{ sourceId: string; ref: Extract<RegistryContentRefV1, { kind: 'packageContent' }> }>) {
    const { sources, packageSupplies } = projectPluginRegistrySources(
        readCurrentAppShellPluginUiProjection({ scope, declarationsOnly: true }));
    const source = sources.find(candidate => candidate.id === input.sourceId && 'packageContent' in candidate);
    if (!source || !('packageContent' in source) || source.packageContent.pluginId !== input.ref.pluginId) return null;
    const pinned = packageSupplies[source.id]?.filter(([, materializationId, occurrenceId]) =>
        (materializationId ?? occurrenceId) === input.ref.occurrenceId);
    return resolveUiAccountActionFallbackMachineId(scope, {
        candidateMachineIds: pinned?.length ? pinned.map(([machineId]) => machineId) : source.origin.suppliers,
        allowUnreachableFallback: true,
    });
}

type RegistryReadMemo = {
    actionId: 'registries.items.list' | 'registries.items.read';
    input: Parameters<typeof registryReadSourceRevision>[2];
    sourceRevision: string;
    value?: unknown;
    pending?: Readonly<{ account: LazyActionAccountContext; signal?: AbortSignal; promise: Promise<unknown> }>;
};
type RegistrySessionMemo = {
    reads: Map<string, RegistryReadMemo>;
    refreshReads: Set<string>;
    rateLimitedUntil: Map<string, number>;
};
const sessionMemos = new Map<string, RegistrySessionMemo>();
let currentScope: string | null = null;

function memoFor(account: Pick<LazyActionAccountContext, 'serverId' | 'accountId'>): RegistrySessionMemo {
    const key = JSON.stringify([account.serverId, account.accountId]);
    if (currentScope !== key) { sessionMemos.clear(); currentScope = key; }
    let memo = sessionMemos.get(key);
    if (!memo) { memo = { reads: new Map(), refreshReads: new Set(), rateLimitedUntil: new Map() }; sessionMemos.set(key, memo); }
    return memo;
}

function registryReadKey(actionId: RegistryActionIdV1, input: Record<string, unknown>, machineId?: string) {
    const key = JSON.stringify([actionId, Object.fromEntries(Object.entries(input).filter(([key]) => key !== 'refresh'))]);
    return machineId === undefined ? key : `${key}:${JSON.stringify(machineId)}`;
}

/** Explicit item refresh is an owner-local memo operation, not an unapproved wire field. */
export function invalidateUiRegistryItemMemoV1(scope: Readonly<{ serverId: string; accountId: string }>, input: unknown) {
    const memo = sessionMemos.get(JSON.stringify([scope.serverId, scope.accountId]));
    if (!memo) return;
    const key = registryReadKey('registries.items.read', REGISTRY_ACTION_INPUT_SCHEMAS_V1['registries.items.read'].parse(input));
    for (const candidate of memo.reads.keys()) {
        if (candidate === key || candidate.startsWith(`${key}:`)) memo.reads.delete(candidate);
    }
    memo.refreshReads.add(key);
}

/** Compose the protocol registry owner with the captured Account's existing row CAS and Machine transport. */
export async function createUiRegistryHostV1(account: LazyActionAccountContext, port: PromptLibraryStackActionPortV1,
    context: ActionExecutorContext, options?: Readonly<{ explicitRefresh?: boolean }>) {
    const [{ Platform }, { runtimeFetch }] = await Promise.all([import('react-native'), import('@/utils/system/runtimeFetch')]);
    const memo = memoFor(account);
    const projectSources = (record: RegistrySourcesRecordV1) => projectRegistrySourceSnapshot(record,
        readCurrentAppShellPluginUiProjection({ scope: account, declarationsOnly: true }));
    const readSourceSnapshot = async () => {
        account.assertCurrent(); context.signal?.throwIfAborted();
        const projection = await port.readCatalog(context.signal, 'registry-sources');
        account.assertCurrent(); context.signal?.throwIfAborted();
        const read = readPromptLibraryCatalogRecordV1({ ...projection, key: 'registry-sources' });
        if (read.status !== 'ready' || read.record.key !== 'registry-sources') throw new RegistryFetchErrorV1({ state: 'invalid_source' });
        return projectSources(read.record.value);
    };
    const readSources = async () => (await readSourceSnapshot()).sources;
    const executeOnMachine = async (machineId: string, actionId: ActionId, input: unknown) => {
        const [{ executeOriginalAccountMachineAction }, { randomUUID }] = await Promise.all([
            import('@/sync/api/externalActionAccountTransport'), import('@/platform/randomUUID'),
        ]);
        account.assertCurrent(); context.signal?.throwIfAborted();
        return executeOriginalAccountMachineAction({ account, machineId, actionId, input,
            requestId: context.actionRequestId ?? randomUUID(), authority: context.authority,
            actionCaller: context.actionCaller, signal: context.signal });
    };
    const carrierForSource = (source?: RegistrySourceDescriptorV1 | null) => {
        const machineId = resolveUiAccountActionFallbackMachineId(account, {
            candidateMachineIds: source?.origin.kind === 'plugin' ? source.origin.suppliers : undefined,
            target: context.externalActionTarget, allowUnreachableFallback: options?.explicitRefresh,
        });
        return source && 'packageContent' in source && (!machineId || !source.origin.suppliers.includes(machineId))
            ? null : machineId;
    };
    const executeActionForSource = async (sourceId: string, actionId: ActionId, input: unknown) => {
        const source = (await readSources()).find(source => source.id === sourceId);
        if (!source) throw new RegistryFetchErrorV1({ state: 'invalid_source' });
        const machineId = carrierForSource(source);
        if (!machineId) throw new RegistryFetchErrorV1({ state: 'needs_machine' });
        return executeOnMachine(machineId, actionId, input);
    };
    const http = createUiRegistryHttpV1(runtimeFetch, context.signal, Date.now, memo.rateLimitedUntil);
    const createHost = (readSources: () => Promise<readonly RegistrySourceDescriptorV1[]>) => createRegistryHostV1({
        host: Platform.OS === 'web' ? 'web' : 'native', signal: context.signal, http, readSources,
        mutateSources: mutation => updatePromptLibraryRegistrySourcesV1({ ...port,
            writeRecord: async (input, signal) => {
                const result = await port.writeRecord(input, signal);
                if (result.status === 'updated' && input.record.key === 'registry-sources' && memo.reads.size > 0) {
                    // A disabled source can be re-enabled before its next read. Retire stale entries at the write.
                    const snapshot = projectSources(input.record.value);
                    for (const [key, entry] of memo.reads) {
                        if (entry.sourceRevision !== registryReadSourceRevision(snapshot, entry.actionId, entry.input)) {
                            memo.reads.delete(key);
                        }
                    }
                }
                return result;
            },
        }, mutation, context.signal),
        updates: async filter => {
            account.assertCurrent(); context.signal?.throwIfAborted();
            const machineId = carrierForSource();
            if (!machineId) throw new RegistryFetchErrorV1({ state: 'needs_machine' });
            const result = await executeOnMachine(machineId, 'registries.updates.check', filter ?? {});
            account.assertCurrent(); context.signal?.throwIfAborted();
            if (!result.ok) throw Object.assign(new Error(result.error), { code: result.errorCode, details: result.details });
            return REGISTRY_ACTION_OUTPUT_SCHEMAS_V1['registries.updates.check'].parse(result.result);
        },
        createSourceOnDaemon: async input => {
            account.assertCurrent();context.signal?.throwIfAborted();
            const machineId=carrierForSource();
            if(!machineId)throw new RegistryFetchErrorV1({state:'needs_machine'});
            const result=await executeOnMachine(machineId,'registries.sources.create',input);
            if(!result.ok)throw Object.assign(new Error(result.error),{code:result.errorCode,details:result.details});
            const created=REGISTRY_ACTION_OUTPUT_SCHEMAS_V1['registries.sources.create'].parse(result.result);
            // The daemon wrote the Account row; a write from this client revalidates its own copy, this one must too.
            await invalidatePromptLibraryCatalogAfterAcknowledgedMutation({serverId:account.serverId,accountId:account.accountId},()=>account.assertCurrent());
            return created;
        },
        daemonFetch: async request => {
            account.assertCurrent(); context.signal?.throwIfAborted();
            const [sources, { machineRpcWithServerScope }] = await Promise.all([
                readSources(), import('@/sync/runtime/orchestration/serverScopedRpc/serverScopedMachineRpc'),
            ]);
            const source = 'sourceId' in request ? sources.find(source => source.id === request.sourceId) : null;
            const machineId = carrierForSource(source);
            if (!machineId) return { op: 'error', status: { state: 'needs_machine' } };
            if (source && !('packageContent' in source) && source.token && (request.op === 'list' || request.op === 'read')) {
                // A raw shared-Machine request has custodian custody. The
                // incumbent Action carrier admits this exact requester's Home.
                const actionId = request.op === 'list' ? 'registries.items.list' : 'registries.items.read';
                const input = request.op === 'list' ? { kind: request.kind, sourceIds: [request.sourceId],
                    ...(request.query === undefined ? {} : { query: request.query }), ...(request.cursor === undefined ? {} : { cursor: request.cursor }) }
                    : { kind: request.kind, sourceId: request.sourceId, itemId: request.itemId,
                        ...(request.version === undefined ? {} : { version: request.version }) };
                const result = await executeOnMachine(machineId, actionId, input);
                account.assertCurrent(); context.signal?.throwIfAborted();
                if (!result.ok) throw Object.assign(new Error(result.error), { code: result.errorCode, details: result.details });
                if (actionId === 'registries.items.list') {
                    const page = REGISTRY_ACTION_OUTPUT_SCHEMAS_V1[actionId].parse(result.result).pages.find(page => page.sourceId === request.sourceId);
                    if (!page) throw new RegistryFetchErrorV1({ state: 'invalid_source' });
                    return { op: 'list', page: { ...page, machineId } };
                }
                return { op: 'read', item: REGISTRY_ACTION_OUTPUT_SCHEMAS_V1[actionId].parse(result.result).item };
            }
            if (request.op === 'files') {
                const { downloadRegistrySkillFiles } = await import('@/sync/domains/transfers/runtime/transferRuntime/families/registryTransfers');
                const downloaded = await downloadRegistrySkillFiles(machineId, { kind: 'skill', sourceId: request.sourceId,
                    itemId: request.itemId, version: request.version }, { serverId: account.serverId, signal: context.signal });
                account.assertCurrent(); context.signal?.throwIfAborted();
                if (!downloaded.ok) throw new Error(downloaded.error);
                return { op: 'files', files: downloaded.payload };
            }
            const payload: RegistryFetchRequestV1 = RegistryFetchRequestV1Schema.parse(request);
            const response = await withActionAccountRequestSignal(account, context.signal, signal => machineRpcWithServerScope<unknown, RegistryFetchRequestV1>({ machineId,
                serverId: account.serverId, accountId: account.accountId, preferScoped: true, method: 'daemon.registries.fetch', payload,
                authorization: context.rpcSessionAuthorization, signal, operationTimeoutMs: null,
                requestId: context.actionRequestId ?? undefined, onDispatched: account.assertCurrent }));
            account.assertCurrent(); context.signal?.throwIfAborted();
            const parsed = RegistryFetchResponseV1Schema.parse(response);
            return parsed.op === 'list' ? { ...parsed, page: { ...parsed.page, machineId } } : parsed;
        },
    });
    const host = createHost(readSources);
    const execute = async (actionId: RegistryActionIdV1, input: unknown): Promise<unknown> => {
        const admitted = REGISTRY_ACTION_INPUT_SCHEMAS_V1[actionId].parse(input);
        const read = actionId === 'registries.items.read' || actionId === 'registries.items.list';
        const args = admitted as Record<string, unknown>;
        const cacheable = read && (actionId === 'registries.items.read' || !args.cursor && !args.query);
        const key = registryReadKey(actionId, args,
            context.externalActionTarget?.kind === 'machine' ? context.externalActionTarget.machineId : undefined);
        let entry: RegistryReadMemo | undefined;
        let readHost = host;
        if (cacheable && 'kind' in admitted) {
            const snapshot = await readSourceSnapshot();
            const sourceRevision = registryReadSourceRevision(snapshot, actionId, admitted);
            const prior = memo.reads.get(key);
            const matching = prior?.sourceRevision === sourceRevision ? prior : undefined;
            const refresh = args.refresh === true;
            if (!refresh && matching?.value !== undefined) {
                account.assertCurrent(); context.signal?.throwIfAborted();
                return matching.value;
            }
            const pending = matching?.pending;
            // Only callers with the initiating transport's cancellation lifetime can coalesce.
            if (pending?.account === account && pending.signal === context.signal) {
                const result = await pending.promise;
                account.assertCurrent(); context.signal?.throwIfAborted();
                return result;
            }
            entry = !refresh && matching ? matching : { actionId, input: admitted, sourceRevision, value: matching?.value };
            memo.reads.set(key, entry);
            // Execute against the same inventory that identified the memo entry.
            readHost = createHost(async () => snapshot.sources);
        }
        const readEntry = entry;
        const run = readHost.execute(actionId, admitted).then(output => {
            const parsed = REGISTRY_ACTION_OUTPUT_SCHEMAS_V1[actionId].parse(output);
            if (readEntry && memo.reads.get(key) === readEntry
                && (actionId !== 'registries.items.list' || REGISTRY_ACTION_OUTPUT_SCHEMAS_V1[actionId].parse(parsed).pages.every(page => page.status.state === 'ok'))) {
                readEntry.value = parsed;
            }
            return parsed;
        }).finally(() => {
            if (readEntry?.pending?.promise !== run) return;
            delete readEntry.pending;
            if (readEntry.value === undefined && memo.reads.get(key) === readEntry) memo.reads.delete(key);
        });
        if (readEntry) readEntry.pending = { account, signal: context.signal, promise: run };
        const result = await run;
        // A received source-row mutation ACK survives caller cancellation. Only a
        // read disclosure requires the original caller still to be current here.
        if (read || actionId === 'registries.sources.list' || actionId === 'registries.sources.detect') {
            account.assertCurrent(); context.signal?.throwIfAborted();
        }
        return result;
    };
    return { ...host, execute, executeActionForSource, executeOnMachine };
}

export function createUiRegistryActionExecuteV1(account: LazyActionAccountContext,
    port: PromptLibraryStackActionPortV1): NonNullable<ActionExecutorDeps['registryActionExecute']> {
    return async ({ actionId, input, context }) => {
        const admitted = REGISTRY_ACTION_INPUT_SCHEMAS_V1[actionId].parse(input);
        const memo = memoFor(account), key = registryReadKey(actionId, admitted);
        const itemRefresh = memo.refreshReads.delete(key);
        return (await createUiRegistryHostV1(account, port, context, {
            explicitRefresh: itemRefresh || actionId === 'registries.updates.check'
                || actionId === 'registries.items.list' && REGISTRY_ACTION_INPUT_SCHEMAS_V1['registries.items.list'].parse(admitted).refresh === true,
        })).execute(actionId, admitted);
    };
}
