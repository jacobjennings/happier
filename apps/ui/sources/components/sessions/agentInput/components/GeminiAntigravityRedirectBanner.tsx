import * as React from 'react';
import { Pressable, View } from 'react-native';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';

import { isGemini4ModelId } from '@happier-dev/agents';

import type { AgentId } from '@/agents/catalog/catalog';
import { AgentIcon } from '@/agents/registry/AgentIcon';
import { Icon } from '@/components/ui/icons/Icon';
import { Text } from '@/components/ui/text/Text';
import { Typography } from '@/constants/Typography';
import { t } from '@/text';

export function shouldShowGeminiAntigravityRedirect(params: Readonly<{
    agentId: AgentId;
    modelOptions: ReadonlyArray<Readonly<{ value: string }>>;
}>): boolean {
    if (params.agentId !== 'gemini') return false;
    return !params.modelOptions.some((option) => isGemini4ModelId(option.value));
}

export type GeminiAntigravityRedirectBannerProps = Readonly<{
    onSwitchToAntigravity?: () => void;
}>;

export function GeminiAntigravityRedirectBanner(props: GeminiAntigravityRedirectBannerProps) {
    const { theme } = useUnistyles();

    return (
        <View
            testID="gemini-antigravity-redirect-banner"
            style={styles.card}
        >
            <View style={styles.textBlock}>
                <Text style={styles.title}>
                    {t('agentInput.model.geminiAntigravityRedirectTitle')}
                </Text>
                <Text style={styles.description}>
                    {t('agentInput.model.geminiAntigravityRedirectDescription')}
                </Text>
            </View>
            {props.onSwitchToAntigravity ? (
                <Pressable
                    testID="gemini-model-picker-switch-to-antigravity"
                    accessibilityRole="button"
                    accessibilityLabel={t('agentInput.model.geminiAntigravityRedirectAction')}
                    onPress={props.onSwitchToAntigravity}
                    style={({ pressed }) => [
                        styles.actionButton,
                        pressed ? styles.actionButtonPressed : null,
                    ]}
                >
                    <AgentIcon agentId="agy" size={14} color={theme.colors.button.primary.tint} />
                    <Text style={styles.actionLabel}>
                        {t('agentInput.model.geminiAntigravityRedirectAction')}
                    </Text>
                    <Icon
                        name="arrow-right"
                        size={14}
                        color={theme.colors.button.primary.tint}
                    />
                </Pressable>
            ) : null}
        </View>
    );
}

const styles = StyleSheet.create((theme) => ({
    card: {
        borderRadius: 12,
        borderWidth: 1,
        borderColor: theme.colors.border.default,
        backgroundColor: theme.colors.surface.selected,
        paddingHorizontal: 12,
        paddingVertical: 10,
        gap: 8,
    },
    textBlock: {
        gap: 3,
    },
    title: {
        fontSize: 13,
        lineHeight: 17,
        color: theme.colors.text.primary,
        ...Typography.default('semiBold'),
    },
    description: {
        fontSize: 12,
        lineHeight: 16,
        color: theme.colors.text.secondary,
    },
    actionButton: {
        alignSelf: 'flex-start',
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
        borderRadius: 9,
        paddingHorizontal: 10,
        paddingVertical: 6,
        backgroundColor: theme.colors.button.primary.background,
    },
    actionButtonPressed: {
        opacity: 0.85,
    },
    actionLabel: {
        fontSize: 12,
        lineHeight: 16,
        color: theme.colors.button.primary.tint,
        ...Typography.default('semiBold'),
    },
}));
