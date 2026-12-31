import { createPluginRegistrySourceDescriptorV1, RegistryFetchErrorV1, type RegistrySourceDescriptorV1 } from '@happier-dev/protocol/registries';
import { getPluginMachineExecutionOriginRef } from '@happier-dev/protocol/machines/administration/pluginMachineExecutionOriginV1';
import type { PluginUiProjectionModel } from '@/sync/domains/plugins/ui/projection';
import { readPluginUiContributionOrigin, readPluginUiContributionSupplies } from '@/sync/domains/plugins/ui/projectionUnion';

/** Preserve every proven supplier, including its retained offline declaration. */
export function projectPluginRegistrySources(projection: Pick<PluginUiProjectionModel, 'registrySourcesById'> | null): readonly RegistrySourceDescriptorV1[] {
    return Object.values(projection?.registrySourcesById ?? {}).flatMap(entry => {
        const origin = readPluginUiContributionOrigin(entry);
        const supplies = readPluginUiContributionSupplies(entry);
        const packaged = 'packageContent' in entry.definition;
        if (Reflect.get(entry, 'hostCompatibility') === 'conflict' && !origin) {
            // An app without a selected installation cannot supply catalog bytes.
            if (packaged) return [];
            throw new RegistryFetchErrorV1({ state: 'invalid_source' });
        }
        const installation = origin?.executionOrigin ? getPluginMachineExecutionOriginRef(origin.executionOrigin) : null;
        const occurrenceId = entry.occurrenceId
            ?? (installation && 'materializationId' in installation ? installation.materializationId : entry.pluginVersion);
        const matching = packaged ? supplies.filter(supply => supply.pluginVersion === entry.pluginVersion) : supplies;
        return [createPluginRegistrySourceDescriptorV1({ pluginId: entry.pluginId, definition: entry.definition,
            suppliers: supplies.length > 0 ? matching.map(supply => supply.machineId) : origin ? [origin.machineId] : [],
            packageIdentity: packaged ? { pluginVersion: entry.pluginVersion, occurrenceId } : undefined })];
    });
}
