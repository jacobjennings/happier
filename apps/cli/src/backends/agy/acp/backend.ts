import { createCatalogDefinedAcpBackend, type CatalogDefinedAcpBackendOptions } from '@/agent/acp/catalog/createCatalogDefinedAcpBackend';
import { readTurnStallWarnThresholdMs } from '@/agent/runtime/session/turn/stallWatch';
import { findConnectedServiceChildSelection } from '@/daemon/connectedServices/connectedServiceChildEnvironment';

// ACP 1.3.0 lets these inherited values override the selected account's endpoint/project.
const ACCOUNT_ENDPOINT_OVERRIDES = ['AGY_ACP_CCPA_BASE_URL', 'AGY_ACP_CCPA_PROJECT'] as const;

export function createAgyAcpBackend(options: CatalogDefinedAcpBackendOptions) {
  const env = { ...process.env, ...options.env };
  const connected = findConnectedServiceChildSelection(env, 'antigravity');
  options = {
    ...options,
    firstProviderEventStallTimeoutMs: readTurnStallWarnThresholdMs(env.HAPPIER_TURN_STALL_WARN_MS),
    missingLiveSessionPromptRejectedBeforeEffect: true,
    resolveAuthenticationSetupFailure: ({ code, data, message }) => {
      if (code !== -32000) return null;
      if (data !== null && typeof data === 'object' && !Array.isArray(data)
        && 'reason' in data && data.reason === 'onboarding_failed') return {};
      if (!/^Authentication required\.?$/iu.test(message.trim())) return null;
      return { message: connected
        ? 'Authentication required. Reconnect the Antigravity account in Happier and retry.'
        : 'Authentication required. Connect Antigravity in Happier or run happier agy auth login on the session machine.' };
    },
  };
  if (!connected) {
    return createCatalogDefinedAcpBackend('agy', options);
  }
  const filteredEnv = Object.fromEntries(Object.entries(options.env ?? {}).filter(([key]) =>
    !ACCOUNT_ENDPOINT_OVERRIDES.some((override) => key.toUpperCase() === override)));
  return createCatalogDefinedAcpBackend('agy', { ...options, env: filteredEnv, unsetEnv: [...options.unsetEnv ?? [], ...ACCOUNT_ENDPOINT_OVERRIDES] });
}
