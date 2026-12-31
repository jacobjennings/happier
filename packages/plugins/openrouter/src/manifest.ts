import { definePlugin } from '@happier-dev/plugin-sdk';

import { parseOpenRouterKeyUsage, parseOpenRouterCredits } from './provider/usage/parsers.js';
import { OPENROUTER_PROVIDER_CONTRIBUTION } from './provider/contribution.js';

export const { manifest: PLUGIN_MANIFEST, activate } = definePlugin({
  id: 'happier.provider.openrouter',
  version: '0.0.0',
  displayName: 'OpenRouter',
  description: 'Use OpenRouter models through one provider connection.',
  brand: { iconResourceId: 'brand-icon', monochrome: true },
  resources: {
    'brand-icon': { kind: 'asset', path: 'assets/brand.png', contentType: 'image/png' },
  },
  engines: { happier: '^0.0.0' }, runtime: { apiVersion: 1 },
  entrypoints: { daemon: './.happier-plugin/daemon.js' },
  hostAccess: { required: [], optional: [] },
  providers: {
    openrouter: {
      declaration: OPENROUTER_PROVIDER_CONTRIBUTION,
      usageParsers: {
        'openrouter-key-usage': parseOpenRouterKeyUsage,
        'openrouter-account-credits': parseOpenRouterCredits,
      },
    },
  },
});
