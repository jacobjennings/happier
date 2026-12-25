import type { AgentInputActionBarLayout } from '@/components/sessions/agentInput/layout/actionBarLogic';
import {
    EMPTY_NAVIGATION_PLACEMENT_PREFERENCES,
    resolveNavigationPlacements,
    type NavigationPlacementPreferences,
    type NavigationSurfacePlacementsV1,
} from '@/sync/domains/settings/mobileSurfacePinning';

import { AGENT_INPUT_CONTROL_REGISTRY, findAgentInputControlDescriptor } from './agentInputControlRegistry';
import {
    isAgentInputPluginControlId,
    type AgentInputControlId,
    type AgentInputLegacyResolvedControlLines,
    type AgentInputPlacementDescriptor,
    type AgentInputResolvedControlLines,
} from './agentInputControlTypes';

/** The composer's saved placements, read from the local navigation placement setting. */
export const selectComposerPlacementPreferences = (value: NavigationSurfacePlacementsV1): NavigationPlacementPreferences =>
    value?.composer ?? EMPTY_NAVIGATION_PLACEMENT_PREFERENCES;

/**
 * The host registry owns host-control placement. Plugin controls have already
 * been admitted and normalized by their catalog producer, so retain their
 * supplied order at the one plugin insertion point instead of silently
 * discarding or independently re-sorting them here.
 */
export function sortControlIdsInRegistryOrder(controlIds: readonly AgentInputControlId[]): AgentInputControlId[] {
    const requested = new Set(controlIds);
    const hostControlIds = AGENT_INPUT_CONTROL_REGISTRY
        .map((control) => control.id)
        .filter((controlId) => requested.has(controlId));
    const seenPluginControlIds = new Set<AgentInputControlId>();
    const pluginControlIds = controlIds.filter((controlId) => {
        if (!isAgentInputPluginControlId(controlId) || seenPluginControlIds.has(controlId)) return false;
        seenPluginControlIds.add(controlId);
        return true;
    });

    return [...hostControlIds, ...pluginControlIds];
}

export function resolveAgentInputControlLines(params: Readonly<{
    layout?: AgentInputActionBarLayout;
    controls: readonly AgentInputPlacementDescriptor[];
    preferences?: NavigationPlacementPreferences;
    /** An existing session's composer is one rail: its location controls ride the same rail. */
    singleRow?: boolean;
}>): AgentInputResolvedControlLines;
export function resolveAgentInputControlLines(params: Readonly<{
    layout: AgentInputActionBarLayout;
    controlIds: readonly AgentInputControlId[];
    /** An existing session's composer is one rail: its location controls ride the same rail. */
    singleRow?: boolean;
}>): AgentInputLegacyResolvedControlLines;
export function resolveAgentInputControlLines(
    params:
        | Readonly<{
            layout?: AgentInputActionBarLayout;
            controls: readonly AgentInputPlacementDescriptor[];
            preferences?: NavigationPlacementPreferences;
            singleRow?: boolean;
        }>
        | Readonly<{
            layout: AgentInputActionBarLayout;
            controlIds: readonly AgentInputControlId[];
            singleRow?: boolean;
        }>,
): AgentInputResolvedControlLines | AgentInputLegacyResolvedControlLines {
    if ('controls' in params) {
        const resolved = resolveNavigationPlacements(params.controls, params.preferences);
        const pinned = resolved.pinned.filter((control) => control.slot === 'chip');
        const row = pinned.filter((control) => control.line !== 'header');
        return {
            layout: params.layout,
            controls: params.controls,
            header: pinned.filter((control) => control.line === 'header').map((control) => control.id),
            primary: row.filter((control) => params.singleRow || control.line === 'primary').map((control) => control.id),
            secondary: params.singleRow ? [] : row.filter((control) => control.line === 'secondary').map((control) => control.id),
            collapsed: resolved.ordered.filter((control) => {
                const placement = resolved.effectivePlacements[control.id];
                return placement === 'overflow' || (placement === 'pinned' && control.menu?.showWhenPinned === true);
            }).map((control) => control.id),
            accessories: resolved.pinned.filter((control) => control.slot === 'fieldAccessory').map((control) => control.id),
            hidden: resolved.hidden.map((control) => control.id),
            effectivePlacements: resolved.effectivePlacements,
        };
    }

    const orderedControlIds = sortControlIdsInRegistryOrder(params.controlIds);

    if (params.layout === 'collapsed') {
        return {
            layout: params.layout,
            primary: [],
            secondary: [],
            collapsed: orderedControlIds,
        };
    }

    if (params.singleRow) {
        return { layout: params.layout, primary: orderedControlIds, secondary: [], collapsed: [] };
    }

    const primary: AgentInputControlId[] = [];
    const secondary: AgentInputControlId[] = [];
    for (const controlId of orderedControlIds) {
        if (isAgentInputPluginControlId(controlId)) {
            primary.push(controlId);
            continue;
        }
        const descriptor = findAgentInputControlDescriptor(controlId);
        if (!descriptor) continue;
        if (descriptor.line === 'secondary') {
            secondary.push(controlId);
            continue;
        }
        primary.push(controlId);
    }

    return {
        layout: params.layout,
        primary,
        secondary,
        collapsed: [],
    };
}
