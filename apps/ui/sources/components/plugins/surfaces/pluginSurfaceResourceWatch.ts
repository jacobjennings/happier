import type { createMachineServiceLogsTransport } from '@/sync/ops/machineServiceLogsResource';
import {
    PluginUiArtifactDigestV1Schema,
    PluginUiDisposeHostResourceRequestV1Schema,
    PluginUiResourceSubscriptionRequestV1Schema,
    type PluginUiJsonValueV1,
    type PluginUiResourceSubscriptionEventV1,
} from '@happier-dev/protocol/plugins/ui';

import {
    mapMachinePluginUiResourceTransportFailure,
    machinePluginUiResourceWatchClose,
    machinePluginUiResourceWatchNext,
    machinePluginUiResourceWatchOpen,
} from '@/sync/ops/machineContributionRegistryProjection';
import { mergeAbortSignals } from '@/utils/runtime/abortSignals';

import type { PluginUiResourceClient, PluginUiResourceStore } from '@happier-dev/plugin-ui/advanced';
import { PluginUiHostReadReferenceV1Schema } from '@happier-dev/protocol/plugins/ui/client';

import {
    readPluginSurfaceResourceReference,
    readPluginResourceStoreSnapshot,
    type PluginContextualResourceBinding,
    type PluginResourceHostRequest,
} from './pluginSurfaceResourceRead';
import {
    createPluginSurfaceHostApiError,
    type PluginSurfaceHostApiRequestOptions,
} from './createPluginSurfaceHostApi';

/**
 * The mounted `watchResource` / `disposeHostResource` handlers (§3.6, EU-4b).
 *
 * This module carries invalidation signals, never Resource values. Declared
 * resources keep the existing daemon watch lifecycle; admitted host reads
 * subscribe to the same Account Resource entry as host widgets. Both deliver
 * through the mount's existing subscription sink without a value cache or poll
 * loop for host reads.
 *
 * **Resynchronization** is this module's real responsibility. `open` answers
 * with the digest the daemon currently observes; the handler keeps that as the
 * subscription's last known good, and whenever the daemon-side subscription is
 * replaced — a reconnect after a transport outage, or a daemon that no longer
 * knows the id — it re-opens and publishes an invalidation when the digest
 * moved. An observer therefore converges on last-known-good plus one re-read
 * instead of a silent stale view.
 */

export type PluginSurfaceResourceWatchTransport = Readonly<{
    open: typeof machinePluginUiResourceWatchOpen;
    next: typeof machinePluginUiResourceWatchNext;
    close: typeof machinePluginUiResourceWatchClose;
}>;

/** Backoff after a transport outage, capped so a long outage costs one poll per interval. */
const RECONNECT_BACKOFF_MS = [250, 1_000, 2_500, 5_000] as const;

type JsonRecord = Readonly<Record<string, PluginUiJsonValueV1>>;
type PluginSurfaceResourceDigest = Extract<
    PluginUiResourceSubscriptionEventV1,
    { kind: 'invalidated' }
>['digest'];

function readJsonRecord(value: PluginUiJsonValueV1 | undefined): JsonRecord | null {
    return value && typeof value === 'object' && !Array.isArray(value)
        ? value as JsonRecord
        : null;
}

function errorPayload(
    code: 'unavailable' | 'invalid_payload',
    reason: string,
): PluginUiJsonValueV1 {
    return createPluginSurfaceHostApiError(code, [reason]);
}

function resourceAbortPayload(isCurrent: (() => boolean) | undefined): PluginUiJsonValueV1 {
    return errorPayload(
        'unavailable',
        isCurrent?.() === false ? 'plugin_surface_retired' : 'plugin_resource_aborted',
    );
}

function invalidatedEvent(
    subscriptionId: string,
    digest: PluginSurfaceResourceDigest,
): PluginUiResourceSubscriptionEventV1 {
    return { version: 1, subscriptionId, kind: 'invalidated', digest };
}

function terminalEvent(
    subscriptionId: string,
    code: 'unavailable' | 'denied' | 'stale_surface' | 'expired_resource',
    reason: string,
): PluginUiResourceSubscriptionEventV1 {
    return { version: 1, subscriptionId, kind: 'error', code, diagnostics: [reason] };
}

type ActiveWatch = {
    readonly subscriptionId: string;
    readonly resourceId: string;
    readonly deliver: (event: PluginUiResourceSubscriptionEventV1) => void;
    readonly controller: AbortController;
    lastDigest: PluginSurfaceResourceDigest | null;
    closed: boolean;
    releaseStore?: () => void;
};

type WatchOpenResult =
    | Readonly<{ ok: true; digest: PluginSurfaceResourceDigest }>
    | Readonly<{ ok: false; terminal: boolean; reason: string }>;

/**
 * A reconnect wait belongs to the watch lifetime just like its long poll. The
 * default clears its actual timer synchronously on retirement; injected test
 * delays receive the same signal so they cannot model an uncancellable branch.
 */
function waitForReconnectBackoff(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise<void>((resolve) => {
        if (signal.aborted) {
            resolve();
            return;
        }
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | null = null;
        const settle = (): void => {
            if (settled) return;
            settled = true;
            if (timer !== null) clearTimeout(timer);
            signal.removeEventListener('abort', settle);
            resolve();
        };
        timer = setTimeout(settle, ms);
        signal.addEventListener('abort', settle, { once: true });
        // The signal could have retired between the first check and listener
        // installation. Resolve through the same cleanup path in that case.
        if (signal.aborted) settle();
    });
}

type ContextualResourceWatchOwner = Readonly<{
    open(params: Readonly<{
        subscriptionId: string;
        resourceId: string;
        deliver: (event: PluginUiResourceSubscriptionEventV1) => void;
        signal?: AbortSignal;
    }>): Promise<WatchOpenResult>;
    retire(subscriptionId: string): void;
    dispose(): void;
}>;

/**
 * The common mounted/contextual Resource watch lifecycle. It keeps the one
 * transport/reconnect owner while callers choose only their input adapter:
 * a Surface envelope or a host-stamped contextual Resource binding.
 */
function createContextualResourceWatchOwner(input: Readonly<{
    isCurrent?: () => boolean;
    /** Injected only so the pump's backoff is deterministic in tests. */
    delayMs?: (ms: number, signal: AbortSignal) => Promise<void>;
} & (
    | { pluginId: string; resource: PluginContextualResourceBinding; transport?: Partial<PluginSurfaceResourceWatchTransport> }
    | { host: ReturnType<typeof createMachineServiceLogsTransport> }
)>): ContextualResourceWatchOwner {
    const binding = 'pluginId' in input ? input.resource : null;
    const daemon = 'host' in input ? { ...input.host, open: (id: string, _resourceId: string, signal?: AbortSignal) => input.host.open(id, signal) } : {
        open: (subscriptionId: string, resourceId: string, signal?: AbortSignal) =>
            (input.transport?.open ?? machinePluginUiResourceWatchOpen)(input.resource.machineId, {
                serverId: input.resource.serverId ?? null,
                expectedCallerOccurrenceId: input.resource.expectedCallerOccurrenceId,
                callerPluginId: input.pluginId,
                subscriptionId,
                resource: { pluginId: input.pluginId, localId: resourceId },
                ...(input.resource.context === undefined ? {} : { context: input.resource.context }),
                ...(input.resource.timeoutMs === undefined ? {} : { timeoutMs: input.resource.timeoutMs }),
                ...(signal === undefined ? {} : { signal }),
            }),
        next: (subscriptionId: string, signal: AbortSignal) =>
            (input.transport?.next ?? machinePluginUiResourceWatchNext)(input.resource.machineId, {
                serverId: input.resource.serverId ?? null,
                expectedCallerOccurrenceId: input.resource.expectedCallerOccurrenceId,
                callerPluginId: input.pluginId, subscriptionId, signal,
            }),
        close: (subscriptionId: string) =>
            (input.transport?.close ?? machinePluginUiResourceWatchClose)(input.resource.machineId, {
                serverId: input.resource.serverId ?? null,
                callerPluginId: input.pluginId, subscriptionId,
                ...(input.resource.timeoutMs === undefined ? {} : { timeoutMs: input.resource.timeoutMs }),
            }),
    };
    const delay = input.delayMs ?? waitForReconnectBackoff;
    const watches = new Map<string, ActiveWatch>();
    let disposed = false;

    const isCurrent = (): boolean => !disposed && input.isCurrent?.() !== false;

    async function openAtDaemon(
        subscriptionId: string,
        resourceId: string,
        signal?: AbortSignal,
    ): Promise<WatchOpenResult> {
        const outcome = await daemon.open(subscriptionId, resourceId, signal);
        if (!outcome.supported) {
            const transportFailure = mapMachinePluginUiResourceTransportFailure(outcome.reason);
            return {
                ok: false,
                terminal: !transportFailure.retryable,
                reason: transportFailure.code,
            };
        }
        if (!outcome.result.ok) {
            return {
                ok: false,
                // A declaration or generation failure is settled: re-opening
                // would ask the same question and get the same answer.
                terminal: outcome.result.reason !== 'unavailable',
                reason: outcome.result.code,
            };
        }
        return { ok: true, digest: outcome.result.digest };
    }

    /**
     * The long-poll pump for one subscription. It is the only place that decides
     * whether an outcome is a change, a retry or the end of the subscription.
     */
    function pump(watch: ActiveWatch): void {
        void (async () => {
            let consecutiveFailures = 0;
            while (!watch.closed && isCurrent()) {
                const outcome = await daemon.next(watch.subscriptionId, watch.controller.signal);
                if (watch.closed || !isCurrent()) return;
                if (binding?.store) { retireOrdinaryWatches(); return; }

                if (outcome.supported && outcome.result.ok) {
                    consecutiveFailures = 0;
                    if (outcome.result.status === 'idle') continue;
                    const event = outcome.result.event;
                    if (event.kind === 'invalidated') {
                        watch.lastDigest = event.digest;
                        watch.deliver(event);
                        continue;
                    }
                    watch.closed = true;
                    watches.delete(watch.subscriptionId);
                    watch.deliver(event);
                    return;
                }
                if (outcome.supported && !outcome.result.ok && outcome.result.reason === 'stale_occurrence') {
                    watch.closed = true;
                    watches.delete(watch.subscriptionId);
                    watch.deliver(terminalEvent(watch.subscriptionId, 'expired_resource', outcome.result.code));
                    return;
                }
                if (!outcome.supported) {
                    const transportFailure = mapMachinePluginUiResourceTransportFailure(outcome.reason);
                    if (!transportFailure.retryable) {
                        watch.closed = true;
                        watches.delete(watch.subscriptionId);
                        watch.deliver(terminalEvent(watch.subscriptionId, 'unavailable', transportFailure.code));
                        return;
                    }
                }

                // Everything else — a transport outage, or a daemon that no
                // longer knows this subscription — is a RESYNCHRONIZATION, not a
                // failure: re-open and tell the observer only when the digest it
                // last held actually moved.
                await delay(
                    RECONNECT_BACKOFF_MS[
                        Math.min(consecutiveFailures, RECONNECT_BACKOFF_MS.length - 1)
                    ]!,
                    watch.controller.signal,
                );
                consecutiveFailures += 1;
                if (watch.closed || !isCurrent()) return;
                if (binding?.store) { retireOrdinaryWatches(); return; }
                const reopened = await openAtDaemon(
                    watch.subscriptionId,
                    watch.resourceId,
                    watch.controller.signal,
                );
                if (watch.closed || !isCurrent()) return;
                if (binding?.store) { retireOrdinaryWatches(); return; }
                if (!reopened.ok) {
                    if (!reopened.terminal) continue;
                    watch.closed = true;
                    watches.delete(watch.subscriptionId);
                    watch.deliver(terminalEvent(watch.subscriptionId, 'unavailable', reopened.reason));
                    return;
                }
                consecutiveFailures = 0;
                if (reopened.digest !== watch.lastDigest) {
                    watch.lastDigest = reopened.digest;
                    watch.deliver(invalidatedEvent(watch.subscriptionId, reopened.digest));
                }
            }
        })().catch(() => {
            if (watch.closed || !isCurrent()) return;
            retire(watch.subscriptionId);
            watch.deliver(terminalEvent(watch.subscriptionId, 'unavailable', 'plugin_resource_unavailable'));
        });
    }

    function retire(subscriptionId: string): void {
        const watch = watches.get(subscriptionId);
        if (!watch) return;
        watch.closed = true;
        // A daemon `next` may remain parked for its full long-poll budget.
        // Closing the remote subscription alone cannot release that local RPC;
        // this watch-owned controller does so synchronously on every retire.
        watch.controller.abort();
        watches.delete(subscriptionId);
        if (watch.releaseStore) { watch.releaseStore(); return; }
        void daemon.close(subscriptionId).catch(() => {});
    }

    function retireOrdinaryWatches(): void {
        for (const watch of [...watches.values()]) {
            if (watch.releaseStore) continue;
            retire(watch.subscriptionId);
            watch.deliver(terminalEvent(watch.subscriptionId, 'unavailable', 'plugin_resource_not_found'));
        }
    }
    const releaseNamespaceAdmission = binding?.onDeclaredNamespaceAdmission?.(retireOrdinaryWatches);

    return Object.freeze({
        async open(params): Promise<WatchOpenResult> {
            if (!isCurrent()) {
                return { ok: false, terminal: true, reason: 'plugin_surface_retired' };
            }
            // Re-establishing an id retires the predecessor first, so one
            // client never runs two pumps for one Resource subscription.
            retire(params.subscriptionId);
            if ('pluginId' in input && binding?.store) {
                let entry;
                try { entry = binding.store.getEntry({ pluginId: input.pluginId, localId: params.resourceId }); }
                catch (error) {
                    return { ok: false, terminal: true, reason: error && typeof error === 'object'
                        && 'code' in error && typeof error.code === 'string' ? error.code : 'plugin_resource_unavailable' };
                }
                const watch: ActiveWatch = { subscriptionId: params.subscriptionId, resourceId: params.resourceId,
                    deliver: params.deliver, controller: new AbortController(), lastDigest: null, closed: false };
                let established = false;
                const changed = (): void => {
                    if (!established || watch.closed || !isCurrent()) return;
                    const snapshot = entry.getSnapshot();
                    if (snapshot.pending !== 'idle') return;
                    if (snapshot.error) {
                        watch.deliver(terminalEvent(watch.subscriptionId, 'unavailable', snapshot.error.code ?? 'plugin_resource_unavailable'));
                        retire(watch.subscriptionId);
                    } else {
                        // The generic store admits opaque digests; this strict Protocol crossing does not.
                        const digest = PluginUiArtifactDigestV1Schema.safeParse(snapshot.digest);
                        if (!digest.success) {
                            watch.deliver(terminalEvent(watch.subscriptionId, 'unavailable', 'plugin_resource_digest_invalid'));
                            retire(watch.subscriptionId);
                        } else if (watch.lastDigest !== digest.data) {
                            watch.lastDigest = digest.data;
                            watch.deliver(invalidatedEvent(watch.subscriptionId, digest.data));
                        }
                    }
                };
                watch.releaseStore = entry.subscribe(changed, true);
                watches.set(params.subscriptionId, watch);
                try {
                    await readPluginResourceStoreSnapshot(entry, params.signal);
                    const snapshot = entry.getSnapshot();
                    if (!isCurrent() || params.signal?.aborted || snapshot.error || !snapshot.value) {
                        retire(params.subscriptionId);
                        return { ok: false, terminal: true, reason: snapshot.error?.code ?? 'plugin_resource_unavailable' };
                    }
                    const digest = PluginUiArtifactDigestV1Schema.safeParse(snapshot.digest);
                    if (!digest.success) {
                        retire(params.subscriptionId);
                        return { ok: false, terminal: true, reason: 'plugin_resource_digest_invalid' };
                    }
                    watch.lastDigest = digest.data;
                    established = true;
                    return { ok: true, digest: digest.data };
                } catch {
                    retire(params.subscriptionId);
                    return { ok: false, terminal: true, reason: 'plugin_resource_aborted' };
                }
            }
            let opened: WatchOpenResult;
            try {
                opened = await openAtDaemon(params.subscriptionId, params.resourceId, params.signal);
            } catch (error) {
                if (params.signal?.aborted) {
                    return { ok: false, terminal: true, reason: 'plugin_resource_aborted' };
                }
                throw error;
            }
            if (params.signal?.aborted || binding?.store) {
                if (opened.ok) {
                    void daemon.close(params.subscriptionId).catch(() => {});
                }
                return { ok: false, terminal: true, reason: 'plugin_resource_aborted' };
            }
            if (!opened.ok) return opened;
            if (!isCurrent()) {
                void daemon.close(params.subscriptionId).catch(() => {});
                return { ok: false, terminal: true, reason: 'plugin_surface_retired' };
            }
            const watch: ActiveWatch = {
                subscriptionId: params.subscriptionId,
                resourceId: params.resourceId,
                deliver: params.deliver,
                controller: new AbortController(),
                lastDigest: opened.digest,
                closed: false,
            };
            watches.set(params.subscriptionId, watch);
            pump(watch);
            return opened;
        },
        retire,
        dispose: (): void => {
            if (disposed) return;
            disposed = true;
            releaseNamespaceAdmission?.();
            for (const subscriptionId of [...watches.keys()]) retire(subscriptionId);
        },
    });
}

/** Native Machine logs share the mounted Resource watch pump and its retirement. */
export async function openMachineServiceLogsWatch(input: Readonly<{
    transport: ReturnType<typeof createMachineServiceLogsTransport>;
    subscriptionId: string;
    isCurrent: () => boolean;
    signal: AbortSignal;
    onEvent: (event: PluginUiResourceSubscriptionEventV1) => void;
}>) {
    const owner = createContextualResourceWatchOwner({ host: input.transport, isCurrent: input.isCurrent });
    const retire = () => owner.dispose();
    input.signal.addEventListener('abort', retire, { once: true });
    let watching = false;
    try {
        const result = await owner.open({
            subscriptionId: input.subscriptionId,
            resourceId: 'machines.services.logs',
            signal: input.signal,
            deliver: input.onEvent,
        });
        watching = result.ok && !input.signal.aborted;
        return result;
    } finally {
        if (!watching) {
            input.signal.removeEventListener('abort', retire);
            retire();
        }
    }
}

function resourceClientFailure(
    code: string,
    message: string,
    options?: Readonly<{ retryable?: boolean }>,
): never {
    throw Object.assign(new Error(message), {
        code,
        ...(options?.retryable === undefined ? {} : { retryable: options.retryable }),
    });
}

/**
 * Bind the canonical daemon watch lifecycle to one host-owned contextual
 * Resource client. The prefix is an ephemeral mount identity only; it is not
 * a resource cache, Session registry, or plugin-visible Activity id.
 */
export function createPluginContextualResourceWatchClient(input: Readonly<{
    pluginId: string;
    resource: PluginContextualResourceBinding;
    subscriptionIdPrefix: string;
    isCurrent?: () => boolean;
    transport?: Partial<PluginSurfaceResourceWatchTransport>;
    delayMs?: (ms: number, signal: AbortSignal) => Promise<void>;
}>): Readonly<{
    watchResource: NonNullable<PluginUiResourceClient['watchResource']>;
}> {
    const owner = createContextualResourceWatchOwner(input);
    let nextSubscription = 0;
    return Object.freeze({
        async watchResource(resource, listener, options) {
            const reference = readPluginSurfaceResourceReference(input.pluginId, resource);
            if (!reference) {
                return resourceClientFailure('plugin_resource_request_invalid', 'Resource reference is invalid');
            }
            if (reference.pluginId !== input.pluginId) {
                return resourceClientFailure('plugin_resource_not_found', 'Resource is not declared for this plugin');
            }
            if (typeof listener !== 'function') {
                return resourceClientFailure('plugin_resource_options_invalid', 'Resource watch listener is invalid');
            }
            const signal = options?.signal;
            if (signal?.aborted) {
                return resourceClientFailure('plugin_resource_aborted', 'Resource watch was aborted');
            }
            if (input.isCurrent?.() === false) {
                return resourceClientFailure('plugin_surface_retired', 'Resource surface is retired');
            }
            const subscriptionId = `${input.subscriptionIdPrefix}:${++nextSubscription}`;
            const onAbort = (): void => { owner.retire(subscriptionId); };
            signal?.addEventListener('abort', onAbort, { once: true });
            const opened = await owner.open({
                subscriptionId,
                resourceId: reference.localId,
                deliver: listener,
                ...(signal === undefined ? {} : { signal }),
            });
            if (!opened.ok) {
                signal?.removeEventListener('abort', onAbort);
                return resourceClientFailure(
                    opened.reason,
                    opened.reason,
                    { retryable: !opened.terminal },
                );
            }
            if (signal?.aborted || input.isCurrent?.() === false) {
                signal?.removeEventListener('abort', onAbort);
                owner.retire(subscriptionId);
                return resourceClientFailure('plugin_resource_aborted', 'Resource watch was aborted');
            }
            let disposed = false;
            return Object.freeze({
                // The daemon open response is the canonical current digest at
                // this admission boundary. The generic Resource owner uses it
                // only to prove an in-flight snapshot read already converged;
                // it never treats this signal as Resource bytes.
                admittedDigest: opened.digest,
                dispose(): void {
                    if (disposed) return;
                    disposed = true;
                    signal?.removeEventListener('abort', onAbort);
                    owner.retire(subscriptionId);
                },
            });
        },
    } satisfies Readonly<{
        watchResource: NonNullable<PluginUiResourceClient['watchResource']>;
    }>);
}

export function createPluginSurfaceResourceWatchHandlers(input: Readonly<{
    pluginId: string;
    resource?: PluginContextualResourceBinding;
    hostResourceStore?: PluginUiResourceStore;
    isDaemonAvailable?: () => boolean;
    /** Publishes one event into the mount's existing subscription registry. */
    deliver: (event: PluginUiResourceSubscriptionEventV1) => void;
    isCurrent?: () => boolean;
    /** The bound controller's one mount lifetime; absent for direct unit composition. */
    lifetimeSignal?: AbortSignal;
    transport?: Partial<PluginSurfaceResourceWatchTransport>;
    /** Injected only so the pump's backoff is deterministic in tests. */
    delayMs?: (ms: number, signal: AbortSignal) => Promise<void>;
}>) {
    let resource = input.resource;
    const createOwner = (binding: PluginContextualResourceBinding | undefined) => binding
        ? createContextualResourceWatchOwner({ ...input, resource: binding }) : null;
    let owner = createOwner(resource);
    const hostWatches = new Map<string, () => void>();
    return Object.freeze({
        updateResource(next: PluginContextualResourceBinding | undefined): void {
            if (next === resource) return;
            owner?.dispose();
            resource = next;
            owner = createOwner(next);
        },
        watchResource: async (
            request: PluginResourceHostRequest,
            options?: PluginSurfaceHostApiRequestOptions,
        ): Promise<PluginUiJsonValueV1> => {
            const payload = readJsonRecord(request.payload);
            const parsed = payload
                ? PluginUiResourceSubscriptionRequestV1Schema.safeParse(payload)
                : null;
            if (!parsed?.success) {
                return errorPayload('invalid_payload', 'plugin_surface_resource_subscription_payload_invalid');
            }
            const hostReference = PluginUiHostReadReferenceV1Schema.safeParse(parsed.data.resource);
            if (hostReference.success && input.hostResourceStore) {
                const { subscriptionId } = parsed.data;
                hostWatches.get(subscriptionId)?.();
                const merged = mergeAbortSignals([input.lifetimeSignal, options?.signal]);
                const signal = merged.signal;
                if (signal?.aborted || input.isCurrent?.() === false) { merged.dispose(); return resourceAbortPayload(input.isCurrent); }
                const entry = input.hostResourceStore.getEntry(hostReference.data);
                let lastDigest: PluginSurfaceResourceDigest | undefined;
                let established = false;
                let release = () => {};
                const close = () => {
                    release(); merged.dispose(); signal?.removeEventListener('abort', close);
                    if (hostWatches.get(subscriptionId) === close) hostWatches.delete(subscriptionId);
                };
                hostWatches.set(subscriptionId, close);
                release = entry.subscribe(() => {
                    if (!established || signal?.aborted || input.isCurrent?.() === false) return;
                    const snapshot = entry.getSnapshot();
                    if (!snapshot.value && snapshot.error) {
                        input.deliver(terminalEvent(subscriptionId, 'denied', snapshot.error.code ?? 'plugin_resource_unavailable'));
                        close();
                    } else if (snapshot.value) {
                        const digest = PluginUiArtifactDigestV1Schema.safeParse(snapshot.digest);
                        if (!digest.success) {
                            input.deliver(terminalEvent(subscriptionId, 'unavailable', 'plugin_resource_digest_invalid'));
                            close();
                        } else if (digest.data !== lastDigest) {
                            lastDigest = digest.data;
                            input.deliver(invalidatedEvent(subscriptionId, digest.data));
                        }
                    }
                }, true);
                signal?.addEventListener('abort', close, { once: true });
                try {
                    const snapshot = await readPluginResourceStoreSnapshot(entry, signal);
                    if (signal?.aborted || input.isCurrent?.() === false) { close(); return resourceAbortPayload(input.isCurrent); }
                    if (!snapshot.value) { close(); return errorPayload('unavailable', snapshot.error?.code ?? 'plugin_resource_unavailable'); }
                    const digest = PluginUiArtifactDigestV1Schema.safeParse(snapshot.digest);
                    if (!digest.success) { close(); return errorPayload('unavailable', 'plugin_resource_digest_invalid'); }
                    lastDigest = digest.data;
                    established = true;
                    return { subscriptionId, digest: digest.data };
                } catch (error) {
                    close();
                    return errorPayload('unavailable', error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
                        ? error.code : 'plugin_resource_unavailable');
                }
            }
            const reference = readPluginSurfaceResourceReference(
                input.pluginId,
                parsed.data.resource as PluginUiJsonValueV1,
            );
            if (!reference) {
                return errorPayload('invalid_payload', 'plugin_surface_resource_subscription_payload_invalid');
            }
            if (reference.pluginId !== input.pluginId) {
                return errorPayload('unavailable', 'plugin_resource_not_found');
            }
            // One issued watch retains its admitted owner across awaits. A
            // committed binding update may retire it, never redirect it.
            const admittedOwner = owner;
            if (!admittedOwner || input.isDaemonAvailable?.() === false) return errorPayload('unavailable', 'plugin_resource_transport_unavailable');
            if (input.isCurrent?.() === false) {
                return errorPayload('unavailable', 'plugin_surface_retired');
            }
            const mergedSignal = mergeAbortSignals([input.lifetimeSignal, options?.signal]);
            const signal = mergedSignal.signal;
            try {
                if (signal?.aborted) return resourceAbortPayload(input.isCurrent);
                const subscriptionId = parsed.data.subscriptionId;
                const opened = await admittedOwner.open({
                    subscriptionId,
                    resourceId: reference.localId,
                    deliver: input.deliver,
                    ...(signal === undefined ? {} : { signal }),
                });
                if (signal?.aborted) return resourceAbortPayload(input.isCurrent);
                if (!opened.ok) return errorPayload('unavailable', opened.reason);
                if (input.isCurrent?.() === false) {
                    admittedOwner.retire(subscriptionId);
                    return resourceAbortPayload(input.isCurrent);
                }
                // The establishment result is the resynchronization baseline the
                // author can compare against its own last read.
                return { subscriptionId, digest: opened.digest };
            } finally {
                // The established watch pumps on its own controller, so this
                // composition is only live while `owner.open` awaits the daemon.
                // Releasing it here keeps one long-lived mount lifetime from
                // accumulating a listener per author subscription.
                mergedSignal.dispose();
            }
        },
        disposeHostResource: async (request: PluginResourceHostRequest): Promise<PluginUiJsonValueV1> => {
            const parsed = PluginUiDisposeHostResourceRequestV1Schema.safeParse(readJsonRecord(request.payload));
            if (!parsed.success) {
                return errorPayload('invalid_payload', 'plugin_surface_resource_subscription_payload_invalid');
            }
            owner?.retire(parsed.data.subscriptionId);
            hostWatches.get(parsed.data.subscriptionId)?.();
            // This is a transport-control operation, not an author-visible
            // result. The hosted wire acknowledges it separately.
            return null;
        },
        dispose: () => { owner?.dispose(); for (const close of [...hostWatches.values()]) close(); },
    });
}
