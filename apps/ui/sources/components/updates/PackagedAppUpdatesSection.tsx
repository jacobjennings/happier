import * as React from 'react';
import { View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { useMountedActionExecution } from '@/components/approvals/useMountedActionExecution';
import { RoundButton } from '@/components/ui/buttons/RoundButton';
import { FieldItem } from '@/components/ui/forms/FieldItem';
import { FieldTextInput } from '@/components/ui/forms/FieldTextInput';
import { Item } from '@/components/ui/lists/Item';
import { ItemGroup } from '@/components/ui/lists/ItemGroup';
import { Text } from '@/components/ui/text/Text';
import { describeRegistrySourceStatus } from '@/registries/describeRegistrySourceStatus';
import type { PackagedAppEnvironment } from '@/registries/readPackagedAppEnvironment';
import { useRegistryUpdateCheck } from '@/registries/useRegistryUpdateCheck';
import { serverAccountScopeKeySuffix, type ServerAccountScope } from '@/sync/domains/scope/serverAccountScope';
import type { MountedAuthoringActionExecute } from '@/sync/ops/actions/sessionAuthoringActions';
import { useAccountSettingsScope } from '@/sync/store/settingsWriters';
import { t } from '@/text';

const testId = 'packaged-app-updates';
const noRefresh = () => {};

function openFailure(code: string) {
    if (code === 'deployment_conflict') return t('updates.packagedApps.stale');
    if (code === 'no_packaged_app') return t('updates.packagedApps.noPin');
    return t('updates.packagedApps.openFailed');
}

function ScopedPackagedAppUpdatesSection({ scope, mounted }: Readonly<{
    scope: ServerAccountScope;
    mounted: ReturnType<typeof useMountedActionExecution>;
}>) {
    const [environmentId, setEnvironmentId] = React.useState('');
    const [selection, setSelection] = React.useState<PackagedAppEnvironment | null>(null);
    const [opening, setOpening] = React.useState(false);
    const [error, setError] = React.useState<string | null>(null);

    const open = async () => {
        if (!mounted.isCurrent() || opening || check.checking || !environmentId.trim()) return;
        setOpening(true);
        setSelection(null);
        setError(null);
        try {
            const { readPackagedAppEnvironment } = await import('@/registries/readPackagedAppEnvironment');
            const result = await readPackagedAppEnvironment(scope, environmentId.trim(), mounted.getSignal());
            if (!mounted.isCurrent()) return;
            if (result.ok) setSelection(result);
            else setError(openFailure(result.error));
        } catch {
            if (mounted.isCurrent()) setError(t('updates.packagedApps.openFailed'));
        } finally {
            if (mounted.isCurrent()) setOpening(false);
        }
    };

    const execute = React.useCallback<MountedAuthoringActionExecute>(async (actionId, input) => {
        const { resolveUiPackagedAppSupplier } = await import('@/registries/registryHostDeps');
        const machineId = selection && resolveUiPackagedAppSupplier(scope, selection);
        if (!machineId) return { ok: false, error: 'needs_machine', errorCode: 'needs_machine' };
        return mounted.execute(actionId, input, { externalActionTarget: { kind: 'machine', machineId } });
    }, [mounted.execute, scope, selection]);
    const { check, checkNow } = useRegistryUpdateCheck({
        scopeKey: JSON.stringify(selection?.demand ?? null),
        execute, isCurrent: mounted.isCurrent, kind: 'app', environment: selection?.demand, retry: noRefresh,
    });
    const upstream = check.results.find(item => item.kind === 'app' && item.key === selection?.demand.environmentId)?.upstream;
    const status = check.checking ? t('updates.packagedApps.checking')
        : check.code === 'deployment_conflict' ? t('updates.packagedApps.stale')
        : check.code === 'needs_machine' ? describeRegistrySourceStatus({ state: 'needs_machine' })
        : upstream?.state === 'unchecked' ? describeRegistrySourceStatus(upstream.reason)
        : check.failed ? t('updates.packagedApps.checkFailed')
        : upstream ? t(`updates.packagedApps.${upstream.state}`)
        : null;

    return (
        <ItemGroup title={t('updates.packagedApps.title')}>
            <View style={styles.form}>
                <FieldItem label={t('updates.packagedApps.environmentId')}>
                    <FieldTextInput
                        value={environmentId}
                        onChangeText={value => { setEnvironmentId(value); setSelection(null); setError(null); }}
                        accessibilityLabel={t('updates.packagedApps.environmentId')}
                        autoCapitalize="none"
                        editable={!opening && !check.checking}
                        error={error}
                        onSubmitEditing={() => void open()}
                        testID={`${testId}.environment-id`}
                    />
                </FieldItem>
                <RoundButton
                    size="small"
                    title={opening ? t('updates.packagedApps.opening') : t('updates.packagedApps.open')}
                    disabled={!mounted.ready || opening || check.checking || !environmentId.trim()}
                    onPress={() => void open()}
                    testID={`${testId}.open`}
                />
            </View>
            {selection ? (
                <View testID={`${testId}.selection`}>
                    <Item title={selection.name} subtitle={selection.itemId} showChevron={false} />
                    <Item title={t('updates.action.checkNow')} onPress={() => void checkNow()}
                        disabled={!mounted.ready || check.checking || opening} showChevron={false}
                        testID={`${testId}.check`} />
                    {status ? (
                        <Text variant="body" style={styles.status} accessibilityLiveRegion="polite"
                            testID={`${testId}.status`}>{status}</Text>
                    ) : null}
                </View>
            ) : null}
        </ItemGroup>
    );
}

export function PackagedAppUpdatesSection() {
    const scope = useAccountSettingsScope();
    const mounted = useMountedActionExecution(scope);
    if (!scope) return null;
    return <ScopedPackagedAppUpdatesSection
        key={`${serverAccountScopeKeySuffix(scope)}:${mounted.binding?.revision ?? 'unbound'}`}
        scope={scope}
        mounted={mounted}
    />;
}

const styles = StyleSheet.create(theme => ({
    form: { gap: theme.space.s12, padding: theme.space.s16 },
    status: { paddingHorizontal: theme.space.s16, paddingBottom: theme.space.s16 },
}));
