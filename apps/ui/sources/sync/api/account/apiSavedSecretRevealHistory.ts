import { z } from 'zod/mini';
import {
    SAVED_SECRET_REVEAL_ACTIVITY_PATH,
    SAVED_SECRET_REVEAL_HISTORY_PATH,
    SavedSecretRevealActivityReceiptV1Schema,
    SavedSecretRevealHistoryV1Schema,
    type SavedSecretRevealActivityInputV1,
} from '@happier-dev/protocol/account/settings/savedSecretResourceActionsV1';

import { requestHomeDomain } from '@/sync/api/home/homeServerActionTransport';
import type { LazyActionAccountContext } from '@/sync/ops/actions/actionAccountContext';

// Distinguish a current Home's missing resource from an older Home's missing route.
const missingCode = z.enum(['resource_not_found', 'Not found']);

export async function recordSavedSecretRevealInContext(
    account: LazyActionAccountContext, input: SavedSecretRevealActivityInputV1, signal: AbortSignal,
) {
    const result = await requestHomeDomain({
        scope: account, path: SAVED_SECRET_REVEAL_ACTIVITY_PATH, effect: 'history-write',
        input, schema: SavedSecretRevealActivityReceiptV1Schema, errorSchema: missingCode,
        requestAuthority: account, signal,
    });
    if (result.ok) return { status: 'recorded', historyEntryId: result.value.historyEntryId } as const;
    if (result.failure.httpStatus === 404 && result.failure.code === 'Not found') return { status: 'unsupported' } as const;
    return { status: 'unavailable' } as const;
}

export async function readSavedSecretRevealHistoryInContext(
    account: LazyActionAccountContext, input: Readonly<{ ref: string; cursor?: string }>, signal: AbortSignal,
) {
    return requestHomeDomain({
        scope: account, path: SAVED_SECRET_REVEAL_HISTORY_PATH, effect: 'read',
        input, schema: SavedSecretRevealHistoryV1Schema,
        requestAuthority: account, signal,
    });
}
