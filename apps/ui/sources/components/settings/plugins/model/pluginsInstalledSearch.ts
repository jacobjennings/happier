import { useCallback } from 'react';
import { create } from 'zustand';

import type { ServerAccountScopeLifetime } from '@/sync/domains/scope/serverAccountScope';

type PluginsInstalledSearchState = Readonly<{ lifetime: ServerAccountScopeLifetime | null; query: string }>;

/**
 * The one query over the installed plugins. The Plugins column's search writes it and the Plugins
 * page's grid and list filter by it; where no column is shown (the Settings host, a hidden column)
 * the page's toolbar field writes the same query. One control is on screen at a time, over one state.
 * Keep it in memory for the Account lifetime that owns the displayed collection.
 */
const usePluginsInstalledSearchStore = create<PluginsInstalledSearchState>(() => ({ lifetime: null, query: '' }));

export function usePluginsInstalledSearch(lifetime: ServerAccountScopeLifetime | null) {
    const query = usePluginsInstalledSearchStore(state => state.lifetime === lifetime ? state.query : '');
    const setQuery = useCallback((query: string) => {
        usePluginsInstalledSearchStore.setState(current => current.lifetime === lifetime && current.query === query
            ? current : { lifetime, query });
    }, [lifetime]);
    return [query, setQuery] as const;
}
