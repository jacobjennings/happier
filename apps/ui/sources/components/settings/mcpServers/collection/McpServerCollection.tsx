import * as React from 'react';
import { useCollectionDraftTitle } from '@/components/ui/lists/collection/CollectionDraftTitle';
import { useActiveServerAccountScopeLifetime } from '@/sync/store/hooks';
import { areServerAccountScopesEqual } from '@/sync/domains/scope/serverAccountScope';
import { usePathname, useRouter } from '@/components/appShell/workspace/destinationRoute';
import { useUnistyles } from 'react-native-unistyles';

import { SettingsPageHeader } from '@/components/settings/shell/SettingsPageHeader';
import { defineSettingsCollectionAdapter } from '@/components/settings/shell/settingsCollectionAdapter';
import { useSettingsColumnFilter, useSettingsColumnSearch } from '@/components/settings/shell/useSettingsColumnFilter';
import { IconButton } from '@/components/ui/buttons/IconButton';
import { EmptyState } from '@/components/ui/empty/EmptyState';
import { CompactSearchField } from '@/components/ui/forms/CompactSearchField';
import { Icon } from '@/components/ui/icons/Icon';
import { Item } from '@/components/ui/lists/Item';
import { ItemGroup } from '@/components/ui/lists/ItemGroup';
import { ItemList } from '@/components/ui/lists/ItemList';
import { Text } from '@/components/ui/text/Text';
import { t } from '@/text';
import { runGuardedNavigation } from '@/utils/navigation/runGuardedNavigation';
import { fireAndForget } from '@/utils/system/fireAndForget';

import { useMcpServersSettings } from '../useMcpServersSettings';
import { McpServerMark } from '../identity/McpServerMark';
import { mcpServerAttentionStatus } from '../status/mcpServerStatus';
import { mcpSignInFact } from '../signIn/mcpSignInGrantView';
import { useMcpSignInViewOf } from '../signIn/useMcpSignInViewOf';
import { CapabilityRow } from '@/components/capabilities/row/CapabilityRow';
import { shortWhereItsOn } from '@/components/capabilities/where/whereItsOnPresentation';
import { useWhereItsOnNames } from '@/components/capabilities/where/useWhereItsOnNames';
import { useReachMachines } from '@/sync/domains/capabilities/reach/useReachProjection';
import { useSavedSecretCatalog } from '@/components/secrets/useSavedSecretCatalog';
import { useOpenMcpAddModal } from '../add/useOpenMcpAddModal';
import { usePluginMcpServerItemsSnapshot } from './usePluginMcpServerItems';
import type { McpPluginItemMetadataV1 } from '@happier-dev/protocol/mcp/servers/settingsV1';
import {
    buildMcpServerCollection,
    MCP_COLLECTION_ROUTE,
    MCP_NEW_SERVER_ROUTE,
    MCP_FOUND_ROUTE,
    mcpServerRoute,
    type McpServerCollectionRow,
} from './mcpServerCollectionModel';
import { CollectionDraftRow, CollectionList, CollectionListGroupLabel, collectionListStyles } from '@/components/ui/lists/collection/CollectionList';
import { HappierCollectionListMark } from '@happier-dev/plugin-ui/presentation';
import { AskHappierMark } from '@/components/sessions/bots/AskHappierOfferCard';
import { SETTINGS_ROUTES } from '@/components/settings/catalog/routes';
import { CollectionIndexRow } from '@/components/ui/lists/collection/CollectionIndexRow';
import { setPreviewedMcpServer } from '../home/mcpServerPreview';
import { McpServersEmpty, McpServersHomeHero } from '../home/McpServersHome';

/** The collection offers a search field only once it no longer fits at a glance. */
const SEARCH_THRESHOLD = 8;
const mcpColumnAdapter = defineSettingsCollectionAdapter(['status', 'runsOn']);

/**
 * The MCP servers collection: what other agents run on your machines (Found) first, the Account's
 * servers In use and Off, then Happier's own built-in server, which Settings → Actions governs. `rail` is the list beside the
 * selected detail; `page` is the same list as page sections where no rail shows (phones).
 * Selection comes from the route.
 */
export const McpServerCollection = React.memo(function McpServerCollection(props: Readonly<{
    variant: 'rail' | 'page';
    selectedServerId?: string | null;
}>) {
    const { theme } = useUnistyles();
    const router = useRouter();
    const pathname = usePathname().replace(/\/+$/, '');
    const { settings, scope, snapshot } = useMcpServersSettings();
    const lifetime = useActiveServerAccountScopeLifetime();
    const [query, setQuery] = useSettingsColumnSearch(lifetime);
    const rows = React.useMemo(() => buildMcpServerCollection(settings, query), [query, settings]);
    const { machines: reachMachines } = useReachMachines();
    const placeMachines = React.useMemo(() => reachMachines.map((machine) => ({ machineId: machine.machineId, name: machine.name ?? machine.machineId })), [reachMachines]);
    const agentIds = React.useMemo(() => [...new Set(reachMachines.flatMap((machine) => machine.agentIds))], [reachMachines]);
    const { names } = useWhereItsOnNames({ agentIds, machines: placeMachines });
    const savedSecretCatalog = useSavedSecretCatalog({ scope });
    const signInOf = useMcpSignInViewOf(settings, scope);
    const statuses = React.useMemo(() => new Map(rows.map(row => [row.server.id,
        row.unbound ? null : mcpServerAttentionStatus({ entry: row.server, signIn: mcpSignInFact(signInOf(row.server.id)), savedSecretCatalog }),
    ])), [rows, savedSecretCatalog, signInOf]);
    const runsOnByServer = React.useMemo(() => {
        const ids = new Map<string, Set<string>>();
        for (const binding of settings.bindings) {
            if (!binding.enabled || binding.target.t !== 'machine') continue;
            const placed = ids.get(binding.serverId) ?? new Set<string>();
            placed.add(binding.target.machineId);
            ids.set(binding.serverId, placed);
        }
        return ids;
    }, [settings.bindings]);
    const { items: pluginItems, coverage: pluginCoverage } = usePluginMcpServerItemsSnapshot();
    const queriedPlugins = React.useMemo(() => {
        const normalizedQuery = query.trim().toLocaleLowerCase();
        return pluginItems
            .filter((item) => !normalizedQuery || (item.title ?? item.name).toLocaleLowerCase().includes(normalizedQuery))
            .sort((a, b) => (a.title ?? a.name).localeCompare(b.title ?? b.name));
    }, [pluginItems, query]);
    const facts = React.useMemo(() => [
        ...rows.map(row => {
            const status = row.unbound ? 'off' : statuses.get(row.server.id)?.kind;
            return { key: `managed:${row.server.id}`, fields: {
                // An Account row can be checked and have no attention status.
                status: status ? [status] : [],
                runsOn: [...(runsOnByServer.get(row.server.id) ?? [])],
            } };
        }),
        ...queriedPlugins.map(item => ({ key: `plugin:${item.id}`, fields: {
            status: null,
            runsOn: [...(runsOnByServer.get(item.id) ?? [])],
        } })),
    ], [queriedPlugins, rows, runsOnByServer, statuses]);
    const columnFilter = useSettingsColumnFilter({
        column: 'mcp',
        lifetime,
        presented: lifetime != null && areServerAccountScopesEqual(lifetime.scope, scope),
        adapter: mcpColumnAdapter,
        facts,
        coverage: snapshot.status === 'ready' && !snapshot.stale && pluginCoverage === 'complete' ? 'complete'
            : snapshot.value || pluginCoverage !== 'unavailable' ? 'partial' : 'unavailable',
        search: { value: query, set: setQuery },
    });
    const { active, matches } = columnFilter;
    const filteredRows = React.useMemo(() => active ? rows.filter(row => matches(`managed:${row.server.id}`)) : rows, [active, matches, rows]);
    const inUse = React.useMemo(() => filteredRows.filter(row => !row.unbound), [filteredRows]);
    const off = React.useMemo(() => filteredRows.filter(row => row.unbound), [filteredRows]);
    const plugins = React.useMemo(() => active ? queriedPlugins.filter(item => matches(`plugin:${item.id}`)) : queriedPlugins,
        [active, matches, queriedPlugins]);
    const total = settings.servers.length;
    const rail = props.variant === 'rail';

    const navigate = React.useCallback((href: string) => {
        // Beside a detail, choosing another item replaces the shown detail instead of stacking history.
        const result = runGuardedNavigation(() => (rail ? router.replace(href as never) : router.push(href as never)));
        if (result !== true) fireAndForget(result, { tag: 'McpServerCollection.navigate' });
    }, [rail, router]);

    const renderServerRow = (row: McpServerCollectionRow) => {
        const selected = rail && row.server.id === props.selectedServerId;
        const toolCount = row.server.toolsSnapshot?.tools.length;
        const tokens = row.server.toolsSnapshot?.tools.reduce((sum, tool) => sum + tool.tokens, 0);
        return (
            <CapabilityRow
                key={row.server.id}
                testID={`mcp.server.card.${row.server.id}`}
                title={row.title}
                description={row.server.description ?? null}
                whereSummary={shortWhereItsOn(row.bindings, names)}
                mark={<McpServerMark transport={row.server.transport} />}
                facts={{
                    presentation: 'row',
                    ...(toolCount !== undefined ? { cost: { toolCount, ...(tokens ? { tokensPerTurn: tokens } : {}) } } : {}),
                    extra: [row.server.transport === 'stdio' ? t('capabilities.mcp.local') : t('capabilities.mcp.remote')],
                }}
                status={statuses.get(row.server.id) ?? null}
                density={rail ? 'rail' : 'page'}
                selected={rail ? selected : undefined}
                onPress={() => navigate(mcpServerRoute(row.server.id))}
                // Beside the homepage, pointing at a server lights its tether there (lab hm-A2h).
                {...(rail ? { onPreviewChange: (active: boolean) => setPreviewedMcpServer(active ? row.server.id : null) } : {})}
            />
        );
    };

    // A plugin's server: read-only here (no Configuration, no Remove); Where and Tools still apply.
    const renderPluginRow = (item: McpPluginItemMetadataV1) => (
        <CapabilityRow
            key={item.id}
            testID={`mcp.server.plugin.${item.id}`}
            title={item.title ?? item.name}
            description={item.description ?? null}
            whereSummary={shortWhereItsOn(settings.bindings.filter((binding) => binding.serverId === item.id), names)}
            mark={<McpServerMark transport={item.transport} />}
            facts={{
                presentation: 'row',
                source: { kind: 'plugin', pluginName: item.source.pluginName },
                extra: [item.transport === 'stdio' ? t('capabilities.mcp.local') : t('capabilities.mcp.remote')],
            }}
            status={null}
            density={rail ? 'rail' : 'page'}
            selected={rail ? item.id === props.selectedServerId : undefined}
            onPress={() => navigate(mcpServerRoute(item.id))}
        />
    );

    // Pinned destination: what other agents already run on your machines (Found).
    const renderToolRow = () => {
        const href = MCP_FOUND_ROUTE;
        const selected = rail && pathname === href;
        return (
            <Item
                key="onMachine"
                testID="settings.mcpServers.tool.onMachine"
                title={t('capabilities.mcp.foundOnMachines')}
                icon={(
                    <HappierCollectionListMark>
                        <Icon name="desktop" size={20} color={theme.colors.text.secondary} />
                    </HappierCollectionListMark>
                )}
                selected={rail ? selected : undefined}
                accessibilityCurrent={selected ? 'page' : undefined}
                density={rail ? 'compact' : undefined}
                showChevron={!rail}
                pressableStyle={rail ? collectionListStyles.row : undefined}
                onPress={() => navigate(href)}
            />
        );
    };

    // Built in: Happier's own server is governed by Settings → Actions (T4), never by this page.
    const builtInRow = (
        <Item
            key="happier"
            testID="settings.mcpServers.builtIn.happier"
            title={t('capabilities.mcp.builtInHappier')}
            subtitle={t('capabilities.mcp.builtInHappierDescription')}
            icon={<HappierCollectionListMark><AskHappierMark size={20} /></HappierCollectionListMark>}
            detail={t('capabilities.mcp.builtInActions')}
            density={rail ? 'compact' : undefined}
            showChevron
            pressableStyle={rail ? collectionListStyles.row : undefined}
            onPress={() => {
                const result = runGuardedNavigation(() => router.push(SETTINGS_ROUTES.actions as never));
                if (result !== true) fireAndForget(result, { tag: 'McpServerCollection.builtIn' });
            }}
        />
    );

    const openAdd = useOpenMcpAddModal();
    const addMenu = (
        <IconButton
            testID="settings.mcpServers.addServer"
            iconName="plus"
            accessibilityLabel={t('mcpSettings.add')}
            tooltip={t('mcpSettings.add')}
            variant="plain"
            onPress={() => openAdd()}
        />
    );
    const searchable = total > SEARCH_THRESHOLD || query.trim().length > 0;
    const search = {
        testID: 'settings.mcpServers.search',
        value: query,
        onChangeText: setQuery,
        placeholder: t('mcpSettings.searchPlaceholder'),
    };
    const draftOpen = pathname === MCP_NEW_SERVER_ROUTE;

    if (rail) {
        return (
            <CollectionList
                testID="settings.mcpServers.rail"
                title={t('settings.mcpServers')}
                count={total}
                headerAction={addMenu}
                search={searchable ? search : null}
            >
                <CollectionIndexRow
                    testID="settings.mcpServers.rail.all"
                    title={t('capabilities.mcp.allServers')}
                    selected={pathname === MCP_COLLECTION_ROUTE}
                    onPress={() => navigate(MCP_COLLECTION_ROUTE)}
                />
                {renderToolRow()}
                {draftOpen ? <McpServerDraftRow /> : null}
                {total === 0 && !draftOpen ? (
                    <EmptyState
                        testID="settings.mcpServers.empty"
                        layout="line"
                        title={t('settings.mcpServersEmptyTitle')}
                    />
                ) : null}
                {inUse.length > 0 ? <CollectionListGroupLabel title={t('capabilities.mcp.inUse')} count={inUse.length} /> : null}
                {inUse.map(renderServerRow)}
                {off.length > 0 ? <CollectionListGroupLabel title={t('capabilities.mcp.off')} count={off.length} /> : null}
                {off.map(renderServerRow)}
                {plugins.length > 0 ? <CollectionListGroupLabel title={t('capabilities.mcp.fromPlugins')} count={plugins.length} /> : null}
                {plugins.map(renderPluginRow)}
                <CollectionListGroupLabel title={t('capabilities.mcp.builtIn')} />
                {builtInRow}
            </CollectionList>
        );
    }

    return (
        <ItemList testID="settings.mcpServers.page">
            {/* A phone's page is the list: a large title with Add beside it (lab hm-A2p); a folded overflow would hide the bare plus. */}
            <SettingsPageHeader
                testID="settings.mcpServers.header"
                alwaysShowTitle
                titleProminence="page"
                actionsPlacement="page"
                actions={total > 0 ? addMenu : undefined}
            />
            {total > 0 ? <McpServersHomeHero /> : null}
            {searchable ? (
                <CompactSearchField
                    testID={search.testID}
                    value={search.value}
                    onChangeText={search.onChangeText}
                    placeholder={search.placeholder}
                    placement="page"
                />
            ) : null}
            {total === 0 ? <McpServersEmpty /> : (
                <>
                    <ItemGroup>
                        {renderToolRow()}
                    </ItemGroup>
                    {inUse.length > 0 ? <ItemGroup title={t('capabilities.mcp.inUse')} titleAccessory={<GroupCount count={inUse.length} />}>
                        {inUse.map(renderServerRow)}
                    </ItemGroup> : null}
                    {off.length > 0 ? <ItemGroup title={t('capabilities.mcp.off')} titleAccessory={<GroupCount count={off.length} />}>
                        {off.map(renderServerRow)}
                    </ItemGroup> : null}
                </>
            )}
            {plugins.length > 0 ? (
                <ItemGroup title={t('capabilities.mcp.fromPlugins')}>
                    {plugins.map(renderPluginRow)}
                </ItemGroup>
            ) : null}
            <ItemGroup title={t('capabilities.mcp.builtIn')}>
                {builtInRow}
            </ItemGroup>
        </ItemList>
    );
});

/** A group's count beside its title, quiet and tabular (the rail's group labels say the same). */
function GroupCount(props: Readonly<{ count: number }>) {
    const { theme } = useUnistyles();
    return <Text variant="meta" style={{ color: theme.colors.text.secondary, fontVariant: ['tabular-nums'] }}>{String(props.count)}</Text>;
}

/** The server being added in the detail pane, at the top of the rail, titled as it is typed. */
const McpServerDraftRow = React.memo(function McpServerDraftRow() {
    const mcpServerDraftTitle = useCollectionDraftTitle();
    const { theme } = useUnistyles();
    return (
        <CollectionDraftRow
            testID="settings.mcpServers.draft"
            titles={mcpServerDraftTitle}
            placeholder={t('mcpSettings.newServer')}
            mark={<HappierCollectionListMark><Icon name="terminal" size={20} color={theme.colors.text.secondary} /></HappierCollectionListMark>}
        />
    );
});
