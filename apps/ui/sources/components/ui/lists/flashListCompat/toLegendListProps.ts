import type { FlashListPropsCompat } from './FlashListCompat';
import {
    filterLegendWebScrollViewProps,
    type FilterLegendWebScrollViewPropsOptions,
} from './filterLegendWebScrollViewProps';

export type ToLegendListPropsOptions = FilterLegendWebScrollViewPropsOptions;

/**
 * Translates the shared virtualization surface onto Legend List.
 *
 * Legend accepts every prop this compat surface exposes — `data`, `renderItem`, `keyExtractor`,
 * `extraData`, `getItemType`, `estimatedItemSize`, `drawDistance`, `onStartReached`, `onLoad`,
 * `maintainVisibleContentPosition`, and the ScrollView surface it inherits — so this is a
 * pass-through rather than a translation layer. Five concerns need handling:
 *
 * - `overrideItemLayout`, `initialScrollIndexParams` and `happierPauseOffsetCorrection` drive
 *   FlashList's own layout pipeline and have no Legend counterpart. Forwarding them would put
 *   unknown props on a ScrollView.
 * - `overrideProps` is the web escape hatch for DOM handlers; it must be spread, because forwarded
 *   by name the handlers would never attach.
 * - On web (`options?.isWeb === true`), `@legendapp/list/react-native.web.js` spreads unrecognized
 *   props directly onto a plain DOM `<div>`; `filterLegendWebScrollViewProps` strips native-only
 *   ScrollView/FlatList props and maps `testID`/`nativeID` onto standard DOM attributes while
 *   leaving native platforms untouched.
 *
 * `recycleItems` is pinned on: FlashList always recycles, Legend can be told not to, and its
 * default is not this seam's to inherit — cell lifecycle is exactly what the migration must hold
 * steady.
 */
export function toLegendListProps<T>(
    props: FlashListPropsCompat<T>,
    options?: ToLegendListPropsOptions,
): Record<string, unknown> {
    const {
        overrideItemLayout: _overrideItemLayout,
        initialScrollIndexParams: _initialScrollIndexParams,
        happierPauseOffsetCorrection: _happierPauseOffsetCorrection,
        overrideProps,
        ...forwarded
    } = props;

    return filterLegendWebScrollViewProps(
        {
            recycleItems: true,
            ...forwarded,
            ...(overrideProps ?? {}),
        },
        options,
    );
}
