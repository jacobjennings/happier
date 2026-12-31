import * as React from 'react';
import type { SettingsColumnFilterColumn, SettingsColumnFilterV1 } from '@happier-dev/protocol/actions/scopeActionFamily';
import { compileEntityListFilterV1, type EntityListFilterResultV1 } from '@happier-dev/protocol/collections/filter/entityListFilterV1';
import { getUnsupportedEntityFilterFieldsV1, type EntityFilterRegistryV1 } from '@happier-dev/protocol/collections/filter/fieldRegistryV1';

import { useLayoutPresentationActive } from '@/components/ui/presentation/PluginSurfaceFocusEligibility';
import { useOptionalScreenIsFocused } from '@/utils/navigation/useOptionalScreenIsFocused';
import type { ServerAccountScopeLifetime } from '@/sync/domains/scope/serverAccountScope';
import { registerSettingsColumnFilterScopeActionOwner, type SettingsColumnFilterScopeActionController } from '@/sync/ops/actions/scopeActionFamily';
import type { SettingsCollectionRowFacts } from './settingsCollectionAdapter';

export const EMPTY_SETTINGS_COLUMN_FILTER: SettingsColumnFilterV1 = Object.freeze({});

/** The presented Account owns its transient search text as well as its conditions. */
export function useSettingsColumnSearch(lifetime: ServerAccountScopeLifetime | null | undefined) {
    const [draft, setDraft] = React.useState(() => ({ lifetime, query: '' }));
    if (draft.lifetime !== lifetime) {
        setDraft({ lifetime, query: '' });
    }
    const setQuery = React.useCallback((query: string) => {
        setDraft(current => current.lifetime === lifetime && current.query !== query ? { lifetime, query } : current);
    }, [lifetime]);
    return [draft.lifetime === lifetime ? draft.query : '', setQuery] as const;
}

export function useSettingsColumnFilterDraft(lifetime: ServerAccountScopeLifetime | null | undefined, seed?: SettingsColumnFilterV1) {
    const [draft, setDraft] = React.useState(() => ({ lifetime, seed, filters: seed ?? EMPTY_SETTINGS_COLUMN_FILTER }));
    if (draft.lifetime !== lifetime || draft.seed !== seed) {
        setDraft({ lifetime, seed, filters: seed ?? EMPTY_SETTINGS_COLUMN_FILTER });
    }
    const setFilters = React.useCallback((filters: SettingsColumnFilterV1) => {
        setDraft(current => ({ ...current, filters }));
    }, []);
    return { filters: draft.filters, setFilters };
}

/** Scope Actions read and update the same draft that determines the rendered rows. */
export function useSettingsColumnFilter<Field extends string>(input: Readonly<{
    column: SettingsColumnFilterColumn;
    lifetime: ServerAccountScopeLifetime | null | undefined;
    presented?: boolean;
    adapter: EntityFilterRegistryV1<SettingsColumnFilterV1, SettingsCollectionRowFacts<Field>>;
    facts: readonly SettingsCollectionRowFacts<Field>[];
    coverage?: EntityListFilterResultV1['coverage'];
    search: Readonly<{ value: string; set(query: string): void }>;
    draft?: ReturnType<typeof useSettingsColumnFilterDraft>;
}>) {
    const layoutPresented = useLayoutPresentationActive();
    const screenFocused = useOptionalScreenIsFocused();
    const local = useSettingsColumnFilterDraft(input.draft ? null : input.lifetime);
    const { filters, setFilters } = input.draft ?? local;
    const active = Object.values(filters).some(selection => selection.include.length > 0 || selection.exclude.length > 0);
    const projection = React.useMemo(() => {
        if (!active) return { keys: null, matchedCount: input.facts.length, unknown: false };
        const match = compileEntityListFilterV1(input.adapter, filters);
        const keys = new Set<string>();
        let unknown = false;
        for (const row of input.facts) {
            const verdict = match(row);
            if (verdict === 'match') keys.add(row.key);
            else if (verdict === 'unavailable') unknown = true;
        }
        return { keys, matchedCount: keys.size, unknown };
    }, [active, filters, input.adapter, input.facts]);
    const matches = React.useCallback((key: string) => projection.keys?.has(key) ?? true, [projection.keys]);
    const clear = React.useCallback(() => setFilters(EMPTY_SETTINGS_COLUMN_FILTER), [setFilters]);

    const owner = React.useRef<SettingsColumnFilterScopeActionController | null>(null);
    React.useLayoutEffect(() => {
        owner.current = input.lifetime && layoutPresented && screenFocused && input.presented !== false ? {
            column: input.column,
            lifetime: input.lifetime,
            presented: true,
            filters,
            searchQuery: input.search.value,
            result: {
                matchedCount: projection.matchedCount,
                coverage: input.coverage === 'unavailable' ? 'unavailable'
                    : input.coverage === 'partial' || projection.unknown ? 'partial' : 'complete',
            },
            set(next, query) {
                if (getUnsupportedEntityFilterFieldsV1(input.adapter, next, 'list').length > 0) return false;
                setFilters(next);
                if (query !== undefined) input.search.set(query);
                return true;
            },
            clear,
        } : null;
    });
    React.useLayoutEffect(() => registerSettingsColumnFilterScopeActionOwner(() => owner.current), []);

    return { active, filters, setFilters, clear, matches };
}
