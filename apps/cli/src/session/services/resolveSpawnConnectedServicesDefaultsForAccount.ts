import { AGENTS_CORE, AGENT_IDS, isConnectedServiceProfileKindSupportedForAgent, type AgentCore, type AgentId } from '@happier-dev/agents';
import {
  ConnectedServiceBindingsV1Schema,
  isConnectedServiceCredentialHealthStatusUsable,
  type BackendTargetRefV1,
  type ConnectedServiceBindingsV1,
  type ConnectedServiceId,
} from '@happier-dev/protocol';

import { resolveServerHttpBaseUrl } from '@/api/client/serverHttpBaseUrl';
import { resolveCliFeatureDecisionForServer } from '@/features/featureDecisionService';
import type { Credentials } from '@/persistence';
import { bootstrapAccountSettingsContext } from '@/settings/accountSettings/bootstrapAccountSettingsContext';
import { isAccountSettingsContentInvalidError } from '@/settings/accountSettings/accountSettingsRefreshError';
import {
  agentSupportsSpawnConnectedServicesDefaults,
  resolveSpawnConnectedServicesDefaultDisposition,
} from '@/session/services/spawnConnectedServicesDefaults';
import { logger } from '@/ui/logger';

export type SpawnConnectedServicesDefaultsForAccount = Readonly<{
  connectedServices: ConnectedServiceBindingsV1;
  connectedServicesUpdatedAt: number;
  inferredProfile?: true;
}>;

async function resolveSoleConnectedProfileForContinuation(params: Readonly<{
  credentials: Credentials;
  agentCore: AgentCore;
  serviceId: ConnectedServiceId;
}>): Promise<SpawnConnectedServicesDefaultsForAccount | null> {
  const { credentials, agentCore, serviceId } = params;
  try {
    const { decision } = await resolveCliFeatureDecisionForServer({
      featureId: 'connectedServices',
      env: process.env,
      serverUrl: resolveServerHttpBaseUrl(),
    });
    if (decision.state !== 'enabled') return null;
    const { ApiClient } = await import('@/api/api');
    const api = await ApiClient.create(credentials);
    const inventory = await api.listConnectedServiceProfiles({ serviceId });
    if (inventory.serviceId !== serviceId) return null;
    const usable = inventory.profiles.filter((profile) =>
      isConnectedServiceCredentialHealthStatusUsable(profile.status)
      && isConnectedServiceProfileKindSupportedForAgent({ agentCore, serviceId, kind: profile.kind ?? null }));
    const [profile] = usable;
    if (usable.length !== 1 || !profile) return null;
    return {
      connectedServices: ConnectedServiceBindingsV1Schema.parse({
        v: 1,
        bindingsByServiceId: { [serviceId]: { source: 'connected', selection: 'profile', profileId: profile.profileId } },
      }),
      connectedServicesUpdatedAt: Date.now(),
      inferredProfile: true,
    };
  } catch {
    logger.warnFile('[connected-services] Continuation could not read the target profile inventory', { serviceId });
    return null;
  }
}

/**
 * Account-scoped owner for applying the user's stored connected-service defaults to a new Agent
 * runtime. Callers retain authority over stronger inputs such as an explicit selection or a
 * session's already-recorded runtime binding.
 */
export async function resolveSpawnConnectedServicesDefaultsForAccount(params: Readonly<{
  credentials: Credentials;
  backendTarget: BackendTargetRefV1;
  forContinuation?: boolean;
}>): Promise<SpawnConnectedServicesDefaultsForAccount | null> {
  if (params.backendTarget.kind !== 'builtInAgent') return null;
  const agentId = params.backendTarget.agentId as AgentId;
  if (!AGENT_IDS.includes(agentId)) return null;
  if (!agentSupportsSpawnConnectedServicesDefaults(agentId)) return null;

  try {
    const accountSettingsContext = await bootstrapAccountSettingsContext({
      credentials: params.credentials,
      mode: 'blocking',
      deps: { applySideEffects: () => undefined },
    });
    const disposition = resolveSpawnConnectedServicesDefaultDisposition({
      accountSettings: accountSettingsContext.settings,
      agentId,
    });
    if (disposition.kind === 'unavailable') {
      throw new Error(disposition.reason);
    }
    if (disposition.kind === 'native') {
      const agentCore: AgentCore = AGENTS_CORE[agentId];
      const serviceId = agentCore.connectedServices?.continuationDefaultProfileServiceId;
      return params.forContinuation && serviceId && !disposition.explicit
        ? await resolveSoleConnectedProfileForContinuation({ credentials: params.credentials, agentCore, serviceId })
        : null;
    }
    return {
      connectedServices: disposition.bindings,
      connectedServicesUpdatedAt: Date.now(),
    };
  } catch (error) {
    if (isAccountSettingsContentInvalidError(error)) {
      throw new Error('connected_services_default_settings_invalid');
    }
    if (error instanceof Error && error.message === 'connected_services_default_settings_invalid') {
      throw error;
    }
    return null;
  }
}
