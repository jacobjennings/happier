import type { SharedSavedSecretRevealInputV1 } from '@happier-dev/protocol/account/settings/savedSecretResourceActionsV1';

import { readSavedSecretReferenceInContext } from '@/sync/api/account/apiSavedSecretCatalog';
import { recordSavedSecretRevealInContext } from '@/sync/api/account/apiSavedSecretRevealHistory';
import type { LazyActionAccountContext } from '@/sync/ops/actions/actionAccountContext';

/** Keep material in the mounted client. The Home receives only reveal lifecycle facts. */
export async function openSavedSecretReveal(
    account: LazyActionAccountContext,
    input: SharedSavedSecretRevealInputV1,
    signal: AbortSignal,
    isCurrent: () => boolean,
): Promise<Readonly<{ value: string; historyEntryId?: string }> | Readonly<{ historyEntryId: string }> | null> {
    const requested = await recordSavedSecretRevealInContext(account, { ...input, outcome: 'requested' }, signal);
    if (!isCurrent() || requested.status === 'unavailable') return null;

    const material = await readSavedSecretReferenceInContext(account, input.ref, signal, input);
    if (!isCurrent() || !account.accountLifetime.isCurrent()) return null;
    if (requested.status === 'unsupported') return material.ok ? { value: material.value } : null;

    const settled = await recordSavedSecretRevealInContext(account, {
        ...input, historyEntryId: requested.historyEntryId, outcome: material.ok ? 'displayed' : 'refused',
    }, signal);
    if (!isCurrent() || !account.accountLifetime.isCurrent()) return null;
    return material.ok && settled.status === 'recorded'
        ? { value: material.value, historyEntryId: requested.historyEntryId }
        : { historyEntryId: requested.historyEntryId };
}
