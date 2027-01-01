import { Platform, type ViewProps, type ViewStyle } from 'react-native';

export type PointerEventsMode = NonNullable<ViewProps['pointerEvents']>;

const WEB_POINTER_EVENTS_STYLES: Readonly<Record<PointerEventsMode, ViewStyle>> = Object.freeze({
    auto: Object.freeze({ pointerEvents: 'auto' as const }),
    none: Object.freeze({ pointerEvents: 'none' as const }),
    'box-none': Object.freeze({ pointerEvents: 'box-none' as const }),
    'box-only': Object.freeze({ pointerEvents: 'box-only' as const }),
});

/**
 * Returns the native `pointerEvents` View prop off web and `undefined` on web,
 * where React Native Web deprecates `props.pointerEvents` in favor of `style.pointerEvents`.
 */
export function resolveNativePointerEventsProp(
    mode: PointerEventsMode | undefined,
): PointerEventsMode | undefined {
    if (mode == null || Platform.OS === 'web') {
        return undefined;
    }
    return mode;
}

/**
 * Returns a referentially stable `{ pointerEvents }` style object on web and `null` off web.
 */
export function resolveWebPointerEventsStyle(
    mode: PointerEventsMode | undefined,
): ViewStyle | null {
    if (mode == null || Platform.OS !== 'web') {
        return null;
    }
    return WEB_POINTER_EVENTS_STYLES[mode];
}
