import type { RequesterAccountActionContext } from '@/daemon/sessionEncryption/requesterAccountActionContext';

type RequesterAccess = Pick<RequesterAccountActionContext,
    'retain' | 'subscribeEnvironmentAccess' | 'waitForEnvironmentAccessBaseline'>;

/** The Account feed withdraws the exact Environment read fact held by this watch. */
export async function observeMachineServiceLogEnvironmentAccess(
    requester: RequesterAccess,
    environmentId: string,
    signal: AbortSignal,
    retire: () => void,
): Promise<() => Promise<void>> {
    const release = requester.retain();
    let unsubscribe: (() => void) | undefined;
    const dispose = async () => {
        unsubscribe?.();
        await release();
    };
    let baselineReady = false;
    try {
        unsubscribe = requester.subscribeEnvironmentAccess(event => {
            if (event.kind === 'retired' || baselineReady
                && (event.kind === 'reset' || event.environmentIds.includes(environmentId))) retire();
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
