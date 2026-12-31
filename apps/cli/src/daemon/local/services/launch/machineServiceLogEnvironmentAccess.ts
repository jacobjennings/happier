import type { RequesterAccountActionContext } from '@/daemon/sessionEncryption/requesterAccountActionContext';

type RequesterAccess = Pick<RequesterAccountActionContext,
    'retain' | 'subscribeEnvironmentAccess' | 'waitForEnvironmentAccessBaseline'>;

/** Resolve change hints through Home while the exact watch still has demand. */
export async function observeMachineServiceLogEnvironmentAccess(
    requester: RequesterAccess,
    environmentId: string,
    signal: AbortSignal,
    canRead: () => Promise<boolean>,
    retire: () => void,
): Promise<() => Promise<void>> {
    const release = requester.retain();
    let unsubscribe: (() => void) | undefined;
    let disposed = false;
    const dispose = async () => {
        disposed = true;
        unsubscribe?.();
        await release();
    };
    let baselineReady = false;
    let checking = false;
    let requested = false;
    const check = async () => {
        checking = true;
        try {
            while (requested && !disposed && !signal.aborted) {
                requested = false;
                if (!await canRead()) {
                    if (!disposed && !signal.aborted) retire();
                    return;
                }
            }
        } catch {
            if (!disposed && !signal.aborted) retire();
        } finally {
            checking = false;
        }
    };
    try {
        unsubscribe = requester.subscribeEnvironmentAccess(event => {
            if (disposed || signal.aborted) return;
            if (event.kind === 'retired' || baselineReady && event.kind === 'reset') {
                retire();
                return;
            }
            if (baselineReady && (event.kind === 'recheck'
                || event.kind === 'changes' && event.environmentIds.includes(environmentId))) {
                requested = true;
                if (!checking) void check();
            }
        });
        await requester.waitForEnvironmentAccessBaseline(signal);
        signal.throwIfAborted();
        baselineReady = true;
        return dispose;
    } catch (error) {
        await dispose();
        throw error;
    }
}
