import * as React from 'react';
import { View } from 'react-native';
import { useUnistyles } from 'react-native-unistyles';
import { resolveAnchoredListMoveV1 } from '@happier-dev/protocol/actions/anchoredListOrderV1';
import { type EntityDragScopeV1 } from '@happier-dev/protocol/plugins/ui';

import { Item } from '@/components/ui/lists/Item';
import { ItemGroup } from '@/components/ui/lists/ItemGroup';
import { ItemList } from '@/components/ui/lists/ItemList';
import { SegmentedChoiceItem } from '@/components/ui/lists/SegmentedChoiceItem';
import { PageHeader } from '@/components/ui/layout/PageHeader';
import { RoundButton } from '@/components/ui/buttons/RoundButton';
import { Icon, ICON_SIZE, type IconName } from '@/components/ui/icons/Icon';
import { EntityFlatReorderList, EntityFlatReorderRow, entityReorderPreview, entityReorderRefused, type EntityFlatReorderBinding } from '@/components/ui/treeDragDrop/ui/EntityFlatReorder';
import { useActiveServerSnapshot } from '@/hooks/server/useActiveServerSnapshot';
import { type CustomModalInjectedProps } from '@/modal';
import { useProfile } from '@/sync/domains/state/storage';
import {
    NavigationSurfacePlacementsV1Schema,
    resolveNavigationPlacements,
    reorderNavigationPlacement,
    updateNavigationPlacement,
    type NavigationDefaultPlacement,
    type NavigationPlacement,
    type NavigationPlacementPreferences,
    type NavigationSurfaceId,
    type NavigationSurfacePlacementsV1,
} from '@/sync/domains/settings/mobileSurfacePinning';
import { t } from '@/text';
import { useNavigationSurfacePlacement, useNavigationSurfacePlacementActionWriter } from './useNavigationSurfacePlacement';

export type NavigationPlacementItem = Readonly<{
    id: string;
    title: string;
    icon?: IconName;
    group?: string;
    defaultPlacement?: NavigationDefaultPlacement;
    allowedPlacements?: readonly NavigationPlacement[];
    pending?: boolean;
    placementNote?: string;
}>;

export type NavigationPlacementFixedItem = Readonly<{
    id: string;
    title: string;
    icon?: IconName;
    placementNote?: string;
}>;

type CustomizerProps = Readonly<{
    surfaceId: NavigationSurfaceId;
    items: readonly NavigationPlacementItem[];
    description?: string;
    placementLabels?: Readonly<Partial<Record<NavigationPlacement, string>>>;
    fixedItems?: readonly NavigationPlacementFixedItem[];
    activeGroup?: string;
    renderPreview?: (preferences: NavigationPlacementPreferences) => React.ReactNode;
    testID?: string;
}>;

/** Modal-bound preferences remain live when a settings Action changes the same device. */
export function NavigationPlacementCustomizer(props: CustomizerProps & CustomModalInjectedProps) {
    const owner = useNavigationSurfacePlacement(props.surfaceId);
    const setPreferences = useNavigationSurfacePlacementActionWriter(props.surfaceId, owner.placementsBySurface);
    const profile = useProfile();
    const home = useActiveServerSnapshot();
    const scope = React.useMemo(() => home.serverId && profile.id ? { serverId: home.serverId, accountId: profile.id } : null, [home.serverId, profile.id]);
    const description = props.description ?? t('navigationPlacement.description');
    const footer = React.useMemo(() => <View style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
        <RoundButton title={t('navigationPlacement.reset')} display="secondary" size="small" onPress={() => { void setPreferences({ orderedIds: [], placements: {} }); }} />
        <RoundButton title={t('common.done')} size="small" onPress={props.onClose} />
    </View>, [setPreferences, props.onClose]);
    React.useEffect(() => {
        props.setChrome?.({ kind: 'card', title: t(`navigationPlacement.${props.surfaceId}`), subtitle: description,
            scrollHost: 'body', bodyScroll: 'none', phonePresentation: 'sheet', footer, dimensions: { size: 'lg' } });
    }, [description, footer, props.setChrome, props.surfaceId]);
    return <NavigationPlacementCustomizerView {...props} scope={scope} preferences={owner.preferences}
        placementsBySurface={owner.placementsBySurface} onChange={setPreferences} showHeader={false} />;
}

/** The same real controls with a controlled specimen boundary, so captures never write an Account. */
export function NavigationPlacementCustomizerView(props: CustomizerProps & Readonly<{
    preferences: NavigationPlacementPreferences;
    placementsBySurface?: NavigationSurfacePlacementsV1;
    onChange: (preferences: NavigationPlacementPreferences) => void | Promise<boolean>;
    scope?: EntityDragScopeV1 | null;
    showHeader?: boolean;
}>) {
    const { theme } = useUnistyles();
    const testID = props.testID ?? 'navigation-placement-customizer';
    const description = props.description ?? t('navigationPlacement.description');
    const placements = resolveNavigationPlacements(props.items, props.preferences);
    const items = placements.ordered;
    const baseOptions = React.useMemo(() => (['pinned', 'overflow', 'hidden'] as const).map(id => ({
        id,
        label: props.placementLabels?.[id] ?? t(`navigationPlacement.${id}`),
    })), [props.placementLabels]);
    const groupedItems = React.useMemo(() => {
        const hasGroups = items.some(item => item.group !== undefined);
        if (!hasGroups) return [{ group: undefined as string | undefined, items }];
        const order: Array<string | undefined> = [];
        const byGroup = new Map<string | undefined, NavigationPlacementItem[]>();
        for (const item of items) {
            const list = byGroup.get(item.group);
            if (list) list.push(item);
            else {
                order.push(item.group);
                byGroup.set(item.group, [item]);
            }
        }
        if (props.activeGroup && byGroup.has(props.activeGroup)) {
            const idx = order.indexOf(props.activeGroup);
            if (idx > 0) {
                order.splice(idx, 1);
                order.unshift(props.activeGroup);
            }
        }
        return order.map(group => ({ group, items: byGroup.get(group)! }));
    }, [items, props.activeGroup]);
    const binding: EntityFlatReorderBinding = {
        scope: props.scope ?? null,
        kind: 'navigation-item',
        items,
        getItem: id => props.scope && items.some(item => item.id === id)
            ? { kind: 'navigation-item', scope: props.scope, surfaceId: props.surfaceId, itemId: id } : null,
        getSourceId: item => item.kind === 'navigation-item' && item.surfaceId === props.surfaceId ? item.itemId : null,
        resolve: (sourceId, position) => {
            const ids = items.map(item => item.id);
            const moved = resolveAnchoredListMoveV1(ids, sourceId, position);
            if (!moved || moved.every((id, index) => id === ids[index])) return entityReorderRefused('same-position');
            const next = reorderNavigationPlacement(props.preferences, ids, sourceId, position);
            if (!next) return entityReorderRefused('reorder_target_gone');
            return { status: 'allowed', effect: { actionId: 'settings.set', input: {
                anchor: 'appearance.navigationPlacements', value: { ...props.placementsBySurface, [props.surfaceId]: next },
            }, preview: entityReorderPreview(position, items) } };
        },
        execute: async effect => {
            const input = effect.input;
            if (effect.actionId !== 'settings.set' || !input || typeof input !== 'object' || Array.isArray(input) || !('anchor' in input) || input.anchor !== 'appearance.navigationPlacements') {
                return { status: 'refused', reason: { code: 'invalid_navigation_placement', message: t('entityDragDrop.reasons.gone') } };
            }
            const parsed = NavigationSurfacePlacementsV1Schema.safeParse('value' in input ? input.value : undefined);
            const next = parsed.success ? parsed.data[props.surfaceId] : null;
            if (!next) return { status: 'refused', reason: { code: 'invalid_navigation_placement', message: t('entityDragDrop.reasons.gone') } };
            const applied = await props.onChange(next);
            return applied === false
                ? { status: 'refused', reason: { code: 'navigation_placement_not_applied', message: t('errors.operationFailed') } }
                : { status: 'applied' };
        },
    };
    const renderItemRow = (item: NavigationPlacementItem) => {
        const effectiveValue = placements.effectivePlacements[item.id] ?? 'pinned';
        const rowOptions = item.allowedPlacements
            ? baseOptions.map(option => (item.allowedPlacements!.includes(option.id) ? option : { ...option, disabled: true }))
            : baseOptions;
        return (
            <EntityFlatReorderRow key={item.id} id={item.id}>
                {({ renderHandle }) => <SegmentedChoiceItem
                    title={item.title}
                    subtitle={item.placementNote}
                    // The handle, then the destination's own glyph, so each row reads as the rail item it places.
                    leftElement={<View style={LEADING_STYLE}>
                        {renderHandle(`${testID}.move:${item.id}`)}
                        {item.icon ? <Icon name={item.icon} size={ICON_SIZE.md} color={theme.colors.text.secondary} /> : null}
                    </View>}
                    value={effectiveValue}
                    options={rowOptions}
                    testIDPrefix={`${testID}.placement:${item.id}`}
                    onChange={placement => {
                        if (item.allowedPlacements && !item.allowedPlacements.includes(placement)) return;
                        void props.onChange(updateNavigationPlacement(props.preferences, item.id, placement));
                    }}
                />}
            </EntityFlatReorderRow>
        );
    };
    return <ItemList testID={testID}>
        {props.showHeader !== false ? <PageHeader title={t(`navigationPlacement.${props.surfaceId}`)} description={description} /> : null}
        {props.renderPreview ? <View style={{ paddingHorizontal: theme.space.s16, paddingBottom: theme.space.s12 }}>{props.renderPreview(props.preferences)}</View> : null}
        <EntityFlatReorderList binding={binding} testID={`${testID}.reorder`} initialOrganizing>
            {groupedItems.map(({ group, items: groupList }, index) => (
                <ItemGroup key={group ?? `group-${index}`} title={group}>
                    {groupList.map(renderItemRow)}
                </ItemGroup>
            ))}
        </EntityFlatReorderList>
        {props.fixedItems && props.fixedItems.length > 0 ? (
            <ItemGroup>
                {props.fixedItems.map(item => (
                    <Item
                        key={item.id}
                        testID={`${testID}.fixed:${item.id}`}
                        title={item.title}
                        subtitle={item.placementNote}
                        icon={item.icon ? <Icon name={item.icon} size={ICON_SIZE.md} color={theme.colors.text.secondary} /> : undefined}
                        showChevron={false}
                    />
                ))}
            </ItemGroup>
        ) : null}
    </ItemList>;
}

const LEADING_STYLE = { flexDirection: 'row', alignItems: 'center', gap: 8 } as const;
