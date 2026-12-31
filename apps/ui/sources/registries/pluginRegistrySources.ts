import { createPluginRegistrySourceDescriptorV1, RegistryFetchErrorV1, type RegistrySourceDescriptorV1 } from '@happier-dev/protocol/registries';
import type { PluginMachineExecutionOriginV1 } from '@happier-dev/protocol/machines/administration/pluginMachineExecutionOriginV1';
import type { PluginUiProjectionModel } from '@/sync/domains/plugins/ui/projection';
import { readPluginUiContributionOrigin, readPluginUiContributionSupplies } from '@/sync/domains/plugins/ui/projectionUnion';

function materializationId(origin: PluginMachineExecutionOriginV1 | null | undefined): string | undefined {
    return origin && 'materializationRef' in origin ? origin.materializationRef.materializationId : undefined;
}

/** Preserve every proven supplier, including its retained offline declaration. */
export function projectPluginRegistrySources(projection: Pick<PluginUiProjectionModel, 'registrySourcesById'> | null) {
    const packageSupplies: Record<string, readonly (readonly [
        machineId: string, materializationId: string | null, occurrenceId: string | null,
    ])[]> = {};
    const sources = Object.values(projection?.registrySourcesById ?? {}).flatMap<RegistrySourceDescriptorV1>(entry => {
        const origin = readPluginUiContributionOrigin(entry);
        const supplies = readPluginUiContributionSupplies(entry);
        const packaged = 'packageContent' in entry.definition;
        if (Reflect.get(entry, 'hostCompatibility') === 'conflict' && !origin) {
            // An app without a selected installation cannot supply catalog bytes.
            if (packaged) return [];
            throw new RegistryFetchErrorV1({ state: 'invalid_source' });
        }
        const matching = packaged ? supplies.filter(supply => supply.pluginVersion === entry.pluginVersion) : supplies;
        let packageIdentity: { pluginVersion: string; occurrenceId: string } | undefined;
        if (packaged) {
            // An install can keep its materialization ID when it replaces
            // the runtime occurrence. Either change invalidates cached bytes.
            packageSupplies[entry.id] = matching.map(supply => [
                supply.machineId, supply.packageMaterializationId ?? null, supply.occurrenceId,
            ]);
            // The descriptor still has one slot. The serving Machine stamps item refs.
            const supply = origin ? matching.find(supplier => supplier.machineId === origin.machineId)
                : matching.length === 1 ? matching[0] : undefined;
            const occurrenceId = supply?.packageMaterializationId ?? supply?.occurrenceId
                ?? materializationId(origin?.executionOrigin) ?? entry.occurrenceId ?? entry.pluginVersion;
            packageIdentity = { pluginVersion: entry.pluginVersion, occurrenceId };
        }
        return [createPluginRegistrySourceDescriptorV1({ pluginId: entry.pluginId, definition: entry.definition,
            suppliers: supplies.length > 0 ? matching.map(supply => supply.machineId) : origin ? [origin.machineId] : [],
            packageIdentity })];
    });
    return { sources, packageSupplies };
}
