import { BUNDLED_LEGACY_CONNECTED_ACCOUNT_COMPATIBILITY_BY_SERVICE_ID } from '@happier-dev/protocol/connect/generatedBuiltInLegacyConnectedAccountCompatibility';
import type { PluginConnectedAccountAuthenticationModeV2, PluginContributionIdentityV1 } from '@happier-dev/protocol';

export function sameService(left: PluginContributionIdentityV1, right: PluginContributionIdentityV1): boolean {
  return left.pluginId === right.pluginId && left.localId === right.localId;
}

const legacyServices = Object.entries(BUNDLED_LEGACY_CONNECTED_ACCOUNT_COMPATIBILITY_BY_SERVICE_ID);

function findLegacyService(service: PluginContributionIdentityV1) {
  return legacyServices.find(([, compatibility]) => sameService(service, compatibility.service));
}

export function legacyServiceIdFor(service: PluginContributionIdentityV1): string | null {
  return findLegacyService(service)?.[0] ?? null;
}

export function resolveConnectTokenModeId(
  service: PluginContributionIdentityV1,
  modes: readonly PluginConnectedAccountAuthenticationModeV2[],
): string | null {
  const compatibility = findLegacyService(service)?.[1];
  const tokenModeId = compatibility && 'token' in compatibility.authenticationModeByCredentialKind
    ? compatibility.authenticationModeByCredentialKind.token
    : undefined;
  return tokenModeId ?? modes.find((mode) => mode.kind === 'manual')?.id ?? null;
}
