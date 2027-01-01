/**
 * Shared web prop boundary for `@legendapp/list/react-native`.
 *
 * On web, `@legendapp/list/react-native` resolves to `react-native.web.js`, whose
 * `ListComponentScrollView` spreads unrecognized props directly onto a plain DOM `<div>`.
 * React Native `ScrollView` / `FlatList` props that Legend's web implementation does not
 * destructure therefore leak onto the DOM element and trigger React DOM warnings
 * (e.g. `keyboardShouldPersistTaps`, `onScrollEndDrag`, `onMomentumScrollBegin`,
 * `onContentSizeChange`).
 *
 * Keeping the unsupported-prop set in one module ensures both `LegendListCompat` (used by
 * `SessionsList` and other compat callers) and the transcript's `legendListRenderer` apply
 * the same web filtering contract without drifting.
 */

export type FilterLegendWebScrollViewPropsOptions = Readonly<{
    isWeb?: boolean;
}>;

/**
 * Native-only `ScrollView` / `FlatList` props not consumed by `@legendapp/list/react-native.web.js`
 * (`LegendListInner` -> `ListComponent` -> `ListComponentScrollView`).
 *
 * Props that Legend's web runtime DOES consume (`onScroll`, `onScrollBeginDrag`,
 * `onMomentumScrollEnd`, `onLayout`, `scrollEventThrottle`, `showsVerticalScrollIndicator`,
 * `showsHorizontalScrollIndicator`, `contentInset`, `snapToOffsets`, `stickyHeaderIndices`,
 * `refreshControl`, `maintainVisibleContentPosition`, `viewabilityConfig`,
 * `onViewableItemsChanged`, etc.) and DOM handlers (`onWheel`, `onTouchMove`, `onMouseDown`,
 * `onPointerDown`, etc.) are intentionally NOT listed here.
 */
export const LEGEND_WEB_UNSUPPORTED_SCROLL_VIEW_PROPS: ReadonlySet<string> = new Set([
    'alwaysBounceHorizontal',
    'alwaysBounceVertical',
    'automaticallyAdjustContentInsets',
    'automaticallyAdjustKeyboardInsets',
    'automaticallyAdjustsScrollIndicatorInsets',
    'bounces',
    'bouncesZoom',
    'canCancelContentTouches',
    'centerContent',
    'contentInsetAdjustmentBehavior',
    'decelerationRate',
    'directionalLockEnabled',
    'disableIntervalMomentum',
    'disableScrollViewPanResponder',
    'disableVirtualization',
    'endFillColor',
    'fadingEdgeLength',
    'getItemLayout',
    'indicatorStyle',
    'initialNumToRender',
    'invertStickyHeaders',
    'keyboardDismissMode',
    'keyboardShouldPersistTaps',
    'legacyImplementation',
    'maxToRenderPerBatch',
    'maximumZoomScale',
    'minimumZoomScale',
    'nestedScrollEnabled',
    'onContentSizeChange',
    'onMomentumScrollBegin',
    'onScrollEndDrag',
    'onScrollToIndexFailed',
    'onScrollToTop',
    'overScrollMode',
    'pagingEnabled',
    'persistentScrollbar',
    'pinchGestureEnabled',
    'removeClippedSubviews',
    'scrollEnabled',
    'scrollIndicatorInsets',
    'scrollPerfTag',
    'scrollToOverflowEnabled',
    'scrollsToTop',
    'snapToAlignment',
    'snapToEnd',
    'snapToInterval',
    'snapToStart',
    'stickyHeaderHiddenOnScroll',
    'updateCellsBatchingPeriod',
    'windowSize',
    'zoomScale',
]);

export function filterLegendWebScrollViewProps<TProps extends object>(
    props: TProps,
    options?: FilterLegendWebScrollViewPropsOptions,
): TProps {
    if (options?.isWeb !== true) {
        return props;
    }

    const record = props as Record<string, unknown>;
    const filtered: Record<string, unknown> = {};

    for (const [key, value] of Object.entries(record)) {
        if (LEGEND_WEB_UNSUPPORTED_SCROLL_VIEW_PROPS.has(key)) {
            continue;
        }
        if (key === 'testID') {
            if (typeof value === 'string' && value.length > 0 && record['data-testid'] === undefined) {
                filtered['data-testid'] = value;
            }
            continue;
        }
        if (key === 'nativeID') {
            if (typeof value === 'string' && value.length > 0 && record['id'] === undefined) {
                filtered['id'] = value;
            }
            continue;
        }
        filtered[key] = value;
    }

    return filtered as TProps;
}
