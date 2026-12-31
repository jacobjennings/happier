import { act } from 'react-test-renderer';
import { expect } from 'vitest';
import type { SettingsColumnFilterColumn, SettingsColumnFilterV1 } from '@happier-dev/protocol/actions/scopeActionFamily';
import type { ServerAccountScope } from '@/sync/domains/scope/serverAccountScope';

export async function createSettingsColumnFilterActions(scope: ServerAccountScope, column: SettingsColumnFilterColumn) {
    const { invokeScopeAction } = await import('@/sync/ops/actions/scopeActionFamily');
    const target = { ...scope, column };
    const context = { serverId: scope.serverId, runtimeAccountId: scope.accountId };
    return {
        get: () => invokeScopeAction('settings.column.filter.get', target, context),
        async set(filters: SettingsColumnFilterV1, searchQuery: string) {
            await act(async () => expect(await invokeScopeAction('settings.column.filter.set', { ...target, filters, searchQuery }, context))
                .toEqual({ ok: true }));
        },
        async clear() {
            await act(async () => expect(await invokeScopeAction('settings.column.filter.clear', target, context)).toEqual({ ok: true }));
        },
    };
}
