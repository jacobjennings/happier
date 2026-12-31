import * as React from 'react';
import { MCP_SERVER_ACTION_OUTPUT_SCHEMAS_V1 } from '@happier-dev/protocol/mcp/servers/serverActionsV1';
import {
  McpPluginItemMetadataV1Schema,
  type McpPluginItemMetadataV1,
} from '@happier-dev/protocol/mcp/servers/settingsV1';

import { useMountedActionExecution } from '@/components/approvals/useMountedActionExecution';
import { useAccountSettingsScope } from '@/sync/store/settingsWriters';

type PluginMcpServerItemsSnapshot = Readonly<{
  items: readonly McpPluginItemMetadataV1[];
  coverage: 'complete' | 'partial' | 'unavailable';
}>;
const UNAVAILABLE: PluginMcpServerItemsSnapshot = Object.freeze({ items: [], coverage: 'unavailable' });

/** The MCP servers active plugins declare (T8), from the same `mcp.servers.list` Action every caller uses. */
export function usePluginMcpServerItemsSnapshot(): PluginMcpServerItemsSnapshot {
  const activeScope = useAccountSettingsScope();
  const homeId = activeScope?.serverId;
  const accountId = activeScope?.accountId;
  const scope = React.useMemo(
    () => (homeId && accountId ? { serverId: homeId, accountId } : null),
    [homeId, accountId],
  );
  const { execute, ready } = useMountedActionExecution(scope);
  const [snapshot, setSnapshot] = React.useState<Readonly<{
    scope: NonNullable<typeof scope>;
    value: PluginMcpServerItemsSnapshot;
  }> | null>(null);

  React.useEffect(() => {
    if (!scope || !ready) return;
    let cancelled = false;
    void (async () => {
      const receipt = await execute('mcp.servers.list', {}).catch(() => null);
      if (cancelled || !receipt?.ok) return;
      const parsed = MCP_SERVER_ACTION_OUTPUT_SCHEMAS_V1[
        'mcp.servers.list'
      ].safeParse(receipt.result);
      if (
        !parsed.success ||
        (parsed.data.status !== 'ready' && parsed.data.status !== 'partial')
      )
        return;
      const items = parsed.data.catalog.servers.flatMap((server) => {
        const plugin = McpPluginItemMetadataV1Schema.safeParse(server);
        return plugin.success ? [plugin.data] : [];
      });
      const coverage = parsed.data.status === 'ready' ? 'complete' : 'partial';
      setSnapshot((current) =>
        current?.scope === scope && current.value.coverage === coverage
          && items.length === 0 && current.value.items.length === 0
          ? current : { scope, value: { items, coverage } },
      );
    })();
    return () => {
      cancelled = true;
    };
  }, [execute, ready, scope]);

  return snapshot && snapshot.scope === scope ? snapshot.value : UNAVAILABLE;
}

export function usePluginMcpServerItems(): readonly McpPluginItemMetadataV1[] {
  return usePluginMcpServerItemsSnapshot().items;
}
