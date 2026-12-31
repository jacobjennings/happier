import { computePluginUiArtifactSha256DigestV1 } from '@happier-dev/protocol/plugins/ui';
import * as React from 'react';
import { StyleSheet } from 'react-native-unistyles';
import {
    MachineServicesListResultV1Schema, ManagedServiceNativeLogResultV1Schema,
    type MachineServiceRowV1, type MachineServiceLogsReadInputV1,
} from '@happier-dev/protocol';

import { openMachineServiceLogsWatch } from '@/components/plugins/surfaces/pluginSurfaceResourceWatch';
import { Item } from '@/components/ui/lists/Item';
import { ItemGroup } from '@/components/ui/lists/ItemGroup';
import { useLayoutPresentationActive } from '@/components/ui/presentation/PluginSurfaceFocusEligibility';
import { SurfaceStateCard } from '@/components/ui/surfaces/SurfaceStateCard';
import { Text } from '@/components/ui/text/Text';
import { Typography } from '@/constants/Typography';
import { randomUUID } from '@/platform/randomUUID';
import { useServerCredentialAccountScopeBinding } from '@/sync/domains/scope/useServerCredentialAccountScopes';
import type { ServerAccountScopeLifetime } from '@/sync/domains/scope/serverAccountScope';
import { createMachineServiceLogsTransport, executeMachineServiceRead, isMachineServiceLogsSourceChanged } from '@/sync/ops/machineServiceLogsResource';
import { t } from '@/text';

import type { MachinePageTabBodyProps } from '../page/machinePageTabQuery';
import { MachineTabSubHead } from '../page/MachineTabSubHead';

type Target = Readonly<{ serverId: string; machineId: string }>;
type ServiceWithLogs = MachineServiceRowV1 & { generation: string };
type Inventory = readonly MachineServiceRowV1[] | 'loading' | 'unavailable';

export function MachineServicesTab({ serverId, machineId }: MachinePageTabBodyProps) {
    const { binding, resolution } = useServerCredentialAccountScopeBinding(serverId);
    if (!binding) return resolution.kind === 'resolving'
        ? <SurfaceStateCard size="line" kind="loading" title={t('common.loading')} />
        : <SurfaceStateCard size="line" kind="unavailable" title={t('machineDetailPage.serviceLogs.servicesUnavailable')} />;
    return <MachineServiceLogList key={JSON.stringify([serverId, binding.scope.accountId, machineId])}
        serverId={serverId} machineId={machineId} lifetime={binding} />;
}

function MachineServiceLogList({ serverId, machineId, lifetime }: Target & { lifetime: ServerAccountScopeLifetime }) {
    const presented = useLayoutPresentationActive();
    const [inventory, setInventory] = React.useState<Inventory>('loading');
    const [selected, select] = React.useState<ServiceWithLogs | null>(null);
    const [refresh, refreshList] = React.useReducer((sequence: number) => sequence + 1, 0);
    React.useEffect(() => {
        if (!presented || selected) return;
        const controller = new AbortController();
        const retirement = lifetime.onRetire(() => { controller.abort(); select(null); setInventory('unavailable'); });
        void executeMachineServiceRead(lifetime, 'machines.services.list', { serverId, machineId }, controller.signal)
            .then(execution => {
                if (controller.signal.aborted) return;
                const parsed = execution.ok ? MachineServicesListResultV1Schema.safeParse(execution.result) : null;
                setInventory(parsed?.success && parsed.data.kind === 'snapshot' ? parsed.data.services : 'unavailable');
            }).catch(() => {
                if (!controller.signal.aborted) setInventory('unavailable');
            });
        return () => { controller.abort(); retirement.dispose(); };
    }, [lifetime, serverId, machineId, presented, refresh, selected]);
    if (selected) return <>
        <MachineTabSubHead title={selected.name} back={{ label: t('machineDetailPage.tabs.services'),
            onPress: () => { select(null); refreshList(); }, testID: 'machine-service-logs-back' }} />
        <MachineServiceLogs lifetime={lifetime} serverId={serverId} machineId={machineId} presented={presented}
            serviceId={selected.serviceId} expectedGeneration={selected.generation} />
    </>;
    if (inventory === 'loading') return <SurfaceStateCard size="line" kind="loading" title={t('common.loading')} />;
    if (inventory === 'unavailable') return <SurfaceStateCard size="line" kind="unavailable"
        title={t('machineDetailPage.serviceLogs.servicesUnavailable')} action={{ label: t('common.retry'), onPress: refreshList }} />;
    const services = inventory.filter((service): service is ServiceWithLogs => service.capabilities.logs && service.generation !== null);
    if (services.length === 0) return <SurfaceStateCard size="line" kind="empty" title={t('machineDetailPage.serviceLogs.emptyServices')} />;
    return <ItemGroup>
        {services.map(service => <Item key={service.serviceId} title={service.name}
            testID={`machine-service-logs-open.${service.serviceId}`} onPress={() => select(service)} />)}
    </ItemGroup>;
}

type LogState = Readonly<{ text: string | null; status: 'reading' | 'live' | 'ended' | 'unavailable' | 'changed' }>;
const READING: LogState = { text: null, status: 'reading' };

function MachineServiceLogs({ serverId, machineId, serviceId, expectedGeneration, lifetime, presented }:
    MachineServiceLogsReadInputV1 & { expectedGeneration: string; lifetime: ServerAccountScopeLifetime; presented: boolean }) {
    const [state, setState] = React.useState<LogState>(READING);
    React.useEffect(() => {
        if (!presented) return;
        const controller = new AbortController();
        const { signal } = controller;
        const current = () => !signal.aborted && lifetime.isCurrent();
        const retirement = lifetime.onRetire(() => { controller.abort(); setState({ text: null, status: 'unavailable' }); });
        const input = { serverId, machineId, serviceId };
        void (async () => {
            const first = await executeMachineServiceRead(lifetime, 'machines.services.logs.read', input, signal,
                { machineServiceLogsGeneration: { expectedGeneration } });
            if (!current()) return;
            const parsed = first.ok ? ManagedServiceNativeLogResultV1Schema.safeParse(first.result) : null;
            if (!parsed?.success || parsed.data.kind !== 'page') {
                const changed = parsed?.success && parsed.data.kind === 'source-changed'
                    || !first.ok && isMachineServiceLogsSourceChanged(first.errorCode);
                setState({ text: null, status: changed ? 'changed' : 'unavailable' });
                return;
            }
            const page = parsed.data.page;
            setState({ text: page.text, status: 'live' });
            const transport = createMachineServiceLogsTransport(lifetime, {
                hostRead: 'machines.services.logs', input, expectedGeneration, sourceRevision: page.sourceRevision,
            });
            let readAgain = false;
            let reading = false;
            const refresh = async () => {
                readAgain = true;
                if (reading) return;
                reading = true;
                try {
                    while (current() && readAgain) {
                        readAgain = false;
                        const value = await transport.read(signal);
                        if (!current()) return;
                        if (value.kind === 'page') {
                            const { text } = value.page;
                            setState(previous => previous.text === text && previous.status === 'live'
                                ? previous : { text, status: 'live' });
                        } else {
                            setState({ text: null, status: value.kind === 'source-changed' ? 'changed' : 'unavailable' });
                            controller.abort();
                        }
                    }
                } catch (error) {
                    if (!current()) return;
                    const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
                    setState(previous => typeof code === 'string' && isMachineServiceLogsSourceChanged(code)
                        ? { text: null, status: 'changed' } : { ...previous, status: 'ended' });
                    controller.abort();
                } finally {
                    reading = false;
                }
            };
            const opened = await openMachineServiceLogsWatch({
                transport, subscriptionId: randomUUID(), signal, isCurrent: current,
                onEvent(event) {
                    if (!current()) return;
                    if (event.kind === 'invalidated') void refresh();
                    else {
                        setState(previous => event.kind === 'error' && (event.code === 'expired_resource'
                            || event.diagnostics.some(isMachineServiceLogsSourceChanged))
                            ? { text: null, status: 'changed' }
                            : { ...previous, status: 'ended' });
                        controller.abort();
                    }
                },
            });
            if (!current()) return;
            if (opened.ok) {
                const firstDigest = computePluginUiArtifactSha256DigestV1(new TextEncoder().encode(JSON.stringify(parsed.data)));
                if (opened.digest !== firstDigest && !reading) void refresh();
            } else if (isMachineServiceLogsSourceChanged(opened.reason)) {
                setState({ text: null, status: 'changed' });
            } else setState({ text: page.text, status: 'ended' });
        })().catch(() => {
            if (current()) setState(previous => previous.text === null
                ? { text: null, status: 'unavailable' } : { ...previous, status: 'ended' });
        });
        return () => { controller.abort(); retirement.dispose(); };
    }, [expectedGeneration, lifetime, machineId, presented, serverId, serviceId]);
    return <ItemGroup>
        {state.status === 'reading' ? <SurfaceStateCard size="line" kind="loading" title={t('common.loading')} /> : null}
        {state.status === 'changed' ? <SurfaceStateCard size="line" kind="unavailable"
            title={t('machineDetailPage.serviceLogs.sourceChanged')} /> : null}
        {state.status === 'unavailable' ? <SurfaceStateCard size="line" kind="unavailable"
            title={t('machineDetailPage.serviceLogs.logsUnavailable')} /> : null}
        {state.status === 'ended' ? <SurfaceStateCard size="line" kind="unavailable"
            title={t('machineDetailPage.serviceLogs.followEnded')} /> : null}
        {state.text === '' ? <SurfaceStateCard size="line" kind="empty" title={t('machineDetailPage.serviceLogs.emptyLogs')} /> : null}
        {state.text ? <Text selectable style={styles.logs} testID="machine-service-log-content">{state.text}</Text> : null}
    </ItemGroup>;
}

const styles = StyleSheet.create(theme => ({
    logs: { ...Typography.mono(), color: theme.colors.text.primary, padding: theme.space.s12 },
}));
