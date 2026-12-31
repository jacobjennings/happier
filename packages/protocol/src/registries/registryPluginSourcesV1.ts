import { buildQualifiedPluginContributionKey, createPluginContributionIdentity } from '../plugins/contributionIdentity.js';
import type { PluginRegistrySourceContributionV1 } from '../plugins/contributions/registrySources.js';
import type { PluginProjectedRegistrySourceEntryV1 } from '../daemon/contributionRegistryProjection.js';
import type { RegistrySourceDescriptorV1 } from './registrySourcesV1.js';

/** The daemon and cold Account declaration projection publish the same qualified descriptor. */
export function projectPluginRegistrySourceDeclarationV1(input: Readonly<{
  pluginId: string;
  pluginVersion: string;
  definition: PluginRegistrySourceContributionV1;
}>): PluginProjectedRegistrySourceEntryV1 {
  return { ...input, id: buildQualifiedPluginContributionKey(createPluginContributionIdentity({
    pluginId: input.pluginId, localId: input.definition.id,
  })) };
}

/** Projection adapter for the one source list; installation suppliers are host facts. */
export function createPluginRegistrySourceDescriptorV1(input: Readonly<{
  pluginId: string;
  definition: PluginRegistrySourceContributionV1;
  suppliers: readonly string[];
  packageIdentity?: Readonly<{ pluginVersion: string; occurrenceId: string }>;
}>): RegistrySourceDescriptorV1 {
  const { id: localId, ...definition } = input.definition;
  const descriptor = {
    id: buildQualifiedPluginContributionKey(createPluginContributionIdentity({ pluginId: input.pluginId, localId })),
    enabled: true, addedAt: 0, removable: false as const,
    origin: { kind: 'plugin' as const, pluginId: input.pluginId, localId, suppliers: [...new Set(input.suppliers)] },
  };
  if ('packageContent' in definition) {
    if (!input.packageIdentity) throw new Error('Missing admitted registry package identity');
    return { ...definition, ...descriptor,
      packageContent: { ...input.packageIdentity, pluginId: input.pluginId, path: definition.packageContent.path } };
  }
  return { ...definition, ...descriptor };
}
