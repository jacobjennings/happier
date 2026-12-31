import type { RelayAccessConfig } from '../../types.js';
import { parseRelayAccessConfig, readBuiltinRelayAccessProviderId, relayAccessProviderDescriptorsById } from '../../catalog.js';
import type { RelayAccessProvider, RelayAccessProviderDescriptor, RelayAccessStatus } from '../../types.js';

const descriptor: RelayAccessProviderDescriptor = relayAccessProviderDescriptorsById.cloudflareNamed;

function isValidHostname(hostname: string): boolean {
    if (/[\s\r\n\0/]/.test(hostname)) {
        return false;
    }

    try {
        const parsed = new URL(`https://${hostname}`);
        return parsed.protocol === 'https:' && parsed.hostname === hostname;
    } catch {
        return false;
    }
}

function resolveCloudflareNamedStatus(selection: RelayAccessConfig | null): RelayAccessStatus {
    if (!selection || readBuiltinRelayAccessProviderId(selection.provider) !== descriptor.id) {
        return { state: 'unknown' };
    }

    const config = selection.config;
    const hostname = config !== null && typeof config === 'object' && 'hostname' in config && typeof config.hostname === 'string'
        ? config.hostname.trim()
        : '';
    if (!hostname) {
        return { state: 'error', details: { reason: 'missing_hostname' } };
    }
    if (!selection.credentialRefs.some(ref => ref.purpose === 'tunnel.manage')) {
        return { state: 'error', details: { reason: 'missing_token' } };
    }
    if (!isValidHostname(hostname)) {
        return { state: 'error', details: { reason: 'invalid_hostname' } };
    }

    return {
        state: 'enabled',
        shareUrl: `https://${hostname}`,
        details: { managed: false },
    };
}

export const cloudflareNamedRelayAccessProvider: RelayAccessProvider = {
    descriptor,
    configure: ({ config }) => resolveCloudflareNamedStatus(config),
    status: ({ config }) => resolveCloudflareNamedStatus(config),
    disable: () => {
        return undefined;
    },
};

export function readCloudflareNamedControllerSelection(value: unknown): Readonly<{
    selection: RelayAccessConfig;
    controller: CloudflareNamedControllerConfig;
}> | null {
    const selection = parseRelayAccessConfig(value);
    if (!selection || !hasController(selection)) return null;
    return { selection, controller: selection.config.controller };
}

export type CloudflareNamedControllerConfig = Readonly<{
    accountId: string;
    zoneId: string;
    tunnel: Readonly<{ kind: 'create'; name: string }> | Readonly<{ kind: 'adopt'; tunnelId: string; name: string }>;
    owned: readonly Readonly<{ hostname: string; path?: string; expectedService: string }>[];
    dnsOwnership: readonly Readonly<{ hostname: string; recordId: string }>[];
    connector: Readonly<{ imageRef: string; version: string }>;
}>;

function hasController(selection: RelayAccessConfig): selection is ControllerSelection {
    return readBuiltinRelayAccessProviderId(selection.provider) === 'cloudflareNamed'
        && selection.config !== null && typeof selection.config === 'object'
        && 'controller' in selection.config;
}

type ControllerSelection = RelayAccessConfig & Readonly<{
    config: Readonly<{ controller: CloudflareNamedControllerConfig }>;
}>;
