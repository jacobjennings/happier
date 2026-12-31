import * as React from 'react';
import { describe, expect, it } from 'vitest';
import { act, renderSettingsView } from '@/dev/testkit';
import { invokeScopeAction } from '@/sync/ops/actions/scopeActionFamily';
import { PluginSurfaceFocusEligibilityProvider } from '@/components/ui/presentation/PluginSurfaceFocusEligibility';
import type { ServerAccountScopeLifetime } from '@/sync/domains/scope/serverAccountScope';
import { useSettingsColumnFilter, useSettingsColumnSearch } from './useSettingsColumnFilter';
import { defineSettingsCollectionAdapter } from './settingsCollectionAdapter';

const scope = { serverId: 'home-a', accountId: 'account-a' };
const lifetime: ServerAccountScopeLifetime = {
    scope, isCurrent: () => true, onRetire: () => ({ dispose() {} }),
};
const cases = [
    ['connected-services', 'service'],
    ['skills', 'source'],
    ['agents', 'machine'],
    ['providers', 'source'],
    ['plugins', 'status'],
    ['store', 'category'],
] as const;

describe('mounted Settings column Action drafts', () => {
    it.each(cases)('reads, sets and clears the %s draft through Scope Actions', async (column, field) => {
        const adapter = defineSettingsCollectionAdapter([field]);
        const rows = [
            { key: 'known', fields: { [field]: ['wanted'] } },
            { key: 'different', fields: { [field]: ['other'] } },
            { key: 'unknown', fields: {} },
        ];
        const nextLifetime: ServerAccountScopeLifetime = { ...lifetime, scope: { ...scope, accountId: 'account-b' } };
        function Column({ account }: Readonly<{ account: ServerAccountScopeLifetime }>) {
            const [query, setQuery] = useSettingsColumnSearch(account);
            useSettingsColumnFilter({
                lifetime: account, column, adapter, facts: rows,
                search: { value: query, set: setQuery },
            });
            return null;
        }
        function Surface(props: { active: boolean; duplicate?: boolean; account?: ServerAccountScopeLifetime }) {
            const account = props.account ?? lifetime;
            return <PluginSurfaceFocusEligibilityProvider active={props.active}>
                <Column account={account} />
                {props.duplicate ? <Column account={account} /> : null}
            </PluginSurfaceFocusEligibilityProvider>;
        }
        const screen = await renderSettingsView(<Surface active />);
        const target = { ...scope, column };
        const get = () => invokeScopeAction('settings.column.filter.get', target);
        const filters = { [field]: { include: ['wanted'], exclude: [] } };
        expect(await get()).toMatchObject({ filters: {}, searchQuery: '', matchedCount: 3, coverage: 'complete' });
        await act(async () => {
            expect(await invokeScopeAction('settings.column.filter.set', { ...target, filters, searchQuery: 'kept' }))
                .toEqual({ ok: true });
        });
        expect(await get()).toMatchObject({ filters, searchQuery: 'kept', matchedCount: 1, coverage: 'partial' });
        expect(await invokeScopeAction('settings.column.filter.set', {
            ...target, filters: { unsupported: { include: ['wanted'], exclude: [] } }, searchQuery: 'rejected',
        })).toMatchObject({ errorCode: 'client_control_unavailable' });
        await act(async () => {
            expect(await invokeScopeAction('settings.column.filter.clear', target)).toEqual({ ok: true });
        });
        expect(await get()).toMatchObject({ filters: {}, searchQuery: 'kept', matchedCount: 3, coverage: 'complete' });
        const unavailable = { ok: false, errorCode: 'client_surface_unavailable' };
        expect(await invokeScopeAction('settings.column.filter.get', { ...target, accountId: 'other' })).toMatchObject(unavailable);
        expect(await invokeScopeAction('settings.column.filter.get', target, { runtimeAccountId: 'other' })).toMatchObject(unavailable);
        const wrongHome = { ...target, serverId: 'other-home' };
        expect(await invokeScopeAction('settings.column.filter.set', { ...wrongHome, filters, searchQuery: 'wrong home' }))
            .toMatchObject(unavailable);
        expect(await invokeScopeAction('settings.column.filter.clear', { ...target, accountId: 'other' }))
            .toMatchObject(unavailable);
        expect(await get()).toMatchObject({ filters: {}, searchQuery: 'kept' });
        await screen.update(<Surface active={false} />);
        expect(await get()).toMatchObject(unavailable);
        await screen.update(<Surface active duplicate />);
        expect(await get()).toMatchObject(unavailable);
        await screen.update(<Surface active account={nextLifetime} />);
        expect(await get()).toMatchObject(unavailable);
        expect(await invokeScopeAction('settings.column.filter.get', { ...nextLifetime.scope, column }))
            .toMatchObject({ filters: {}, searchQuery: '' });
        await screen.unmount();
    });
});
