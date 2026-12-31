import { compileEntityListFilterV1 } from '@happier-dev/protocol/collections/filter/entityListFilterV1';
import type { SettingsColumnFilterV1 } from '@happier-dev/protocol/actions/scopeActionFamily';

import { defineSettingsCollectionAdapter } from '@/components/settings/shell/settingsCollectionAdapter';
import { discoverEntryKey, type PluginMarketplaceCatalogEntry } from '../readPluginMarketplaceCatalog';

export const storeColumnAdapter = defineSettingsCollectionAdapter(['kind', 'source', 'category', 'job', 'verified']);

export function storeListingFacts(entry: PluginMarketplaceCatalogEntry) {
    return { key: discoverEntryKey(entry), fields: {
        kind: ['plugin'], source: [entry.sourceId],
        category: entry.categories.length > 0 ? entry.categories : null,
        // This Browse catalog does not have editorial membership or publisher verification facts.
        job: null, verified: null,
    } };
}

/** Restrict the existing registry demand before acquiring pages. */
export function storePluginSourceDemand(
    kind: SettingsColumnFilterV1[string] | undefined,
    source: SettingsColumnFilterV1[string] | undefined,
    enabledSourceIds: readonly string[],
): string[] | undefined {
    const matchesKind = compileEntityListFilterV1(storeColumnAdapter, kind ? { kind } : {});
    if (matchesKind({ key: '', fields: { kind: ['plugin'] } }) !== 'match') return [];
    if (!source || (!source.include.length && !source.exclude.length)) return undefined;
    const matchesSource = compileEntityListFilterV1(storeColumnAdapter, { source });
    // Explicit source IDs can go straight to the registry's admission owner.
    // Only exclusions need to enumerate the held source list.
    const candidates = source.include.length > 0 ? source.include : enabledSourceIds;
    return candidates.filter(id => matchesSource({ key: id, fields: { source: [id] } }) === 'match');
}
