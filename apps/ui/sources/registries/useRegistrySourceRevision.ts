import * as React from 'react';
import { usePromptLibraryCatalogSelection } from '@/sync/store/usePromptLibraryCatalog';
import type { PromptLibraryCatalogValueSnapshot } from '@/sync/store/settings/promptLibraryCatalogSnapshot';
import { useAppShellPluginUiProjection } from '@/components/appShell/plugins/AppShellPluginUiProjection';
import { projectRegistrySourceSnapshot, registryReadSourceRevision } from './pluginRegistrySources';

const readRecord = (snapshot: PromptLibraryCatalogValueSnapshot<'registry-sources'>) => snapshot.value;

/** Watch the source facts that can change this mounted read. */
export function useRegistrySourceRevision(action: Parameters<typeof registryReadSourceRevision>[1],
    input: Parameters<typeof registryReadSourceRevision>[2]): string {
    const record = usePromptLibraryCatalogSelection('registry-sources', readRecord);
    const registrySourcesById = useAppShellPluginUiProjection(value => value.pluginUiProjection?.registrySourcesById);
    const snapshot = React.useMemo(() => record && projectRegistrySourceSnapshot(record,
        registrySourcesById ? { registrySourcesById } : null), [record, registrySourcesById]);
    const { kind, sourceId } = input;
    const sourceIdsKey = JSON.stringify(input.sourceIds);
    return React.useMemo(() => snapshot ? registryReadSourceRevision(snapshot, action, {
        kind, sourceId, sourceIds: sourceIdsKey === undefined ? undefined : JSON.parse(sourceIdsKey),
    }) : 'unavailable', [snapshot, action, kind, sourceId, sourceIdsKey]);
}
