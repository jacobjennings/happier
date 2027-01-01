import { describe, expect, it } from 'vitest';

import { resolveSessionProtocolCapabilitiesFeature } from './sessionProtocolCapabilitiesFeature';

describe('session protocol capability payload', () => {
    it('advertises Runtime Activity, Pending-input, conditional archive, and conditional delete independently', () => {
        expect(resolveSessionProtocolCapabilitiesFeature()).toEqual({
            capabilities: {
                session: {
                    runtimeActivity: { protocolVersion: 2 },
                    pendingInput: { protocolVersion: 2 },
                    conditionalArchive: { protocolVersion: 1 },
                    conditionalArchiveIdle: { protocolVersion: 2 },
                    conditionalDelete: { protocolVersion: 1 },
                    conditionalDeleteTranscriptSnapshot: { protocolVersion: 1 },
                    conditionalStop: { protocolVersion: 2 },
                },
            },
        });
    });
});
