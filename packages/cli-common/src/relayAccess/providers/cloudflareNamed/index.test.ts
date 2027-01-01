import { describe, expect, it } from 'vitest';

import { createBuiltinRelayAccessSelection } from '../../catalog.js';
import type { RelayAccessConfig } from '../../types.js';
import { cloudflareNamedRelayAccessProvider } from './index.js';

const selection = createBuiltinRelayAccessSelection('cloudflareNamed', { hostname: 'relay.example.test' }, [{
  purpose: 'tunnel.manage',
  credentialRef: {
    kind: 'connectedAccount',
    account: { service: { pluginId: 'happier.deploy.cloudflare', localId: 'cloudflare' }, accountId: 'account-a' },
  },
}]);

describe('cloudflareNamedRelayAccessProvider', () => {
  it('rejects missing hostname or credential reference during status', () => {
    const missingHostname: RelayAccessConfig = { ...selection, config: { hostname: '' } };
    expect(
      cloudflareNamedRelayAccessProvider.status({
        config: missingHostname,
        ctx: { env: process.env, upstreamUrl: null },
      }),
    ).toEqual({
      state: 'error',
      details: { reason: 'missing_hostname' },
    });

    expect(
      cloudflareNamedRelayAccessProvider.status({
        config: { ...selection, credentialRefs: [] },
        ctx: { env: process.env, upstreamUrl: null },
      }),
    ).toEqual({
      state: 'error',
      details: { reason: 'missing_token' },
    });
  });

  it('configures a valid named tunnel without requiring a cloudflared process', () => {
    expect(
      cloudflareNamedRelayAccessProvider.configure?.({
        config: selection,
        ctx: { env: process.env, upstreamUrl: 'http://127.0.0.1:3005' },
      }),
    ).toEqual({
      state: 'enabled',
      shareUrl: 'https://relay.example.test',
      details: {
        managed: false,
      },
    });
  });

  it('disables a valid named tunnel without mutating the global cloudflared home directory', () => {
    expect(
      cloudflareNamedRelayAccessProvider.disable?.({
        config: selection,
        ctx: { env: process.env, upstreamUrl: null },
      }),
    ).toBeUndefined();
  });
});
