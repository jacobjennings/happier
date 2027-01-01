import {
    CURRENT_PENDING_INPUT_PROTOCOL_VERSION,
    SESSION_CONDITIONAL_ARCHIVE_PROTOCOL_VERSION,
    SESSION_CONDITIONAL_ARCHIVE_IDLE_PROTOCOL_VERSION,
    SESSION_CONDITIONAL_DELETE_PROTOCOL_VERSION,
    SESSION_CONDITIONAL_DELETE_TRANSCRIPT_SNAPSHOT_PROTOCOL_VERSION,
    SESSION_CONDITIONAL_STOP_PROTOCOL_VERSION,
    SESSION_SYNC_PROTOCOL_VERSION_RUNTIME_ACTIVITY,
} from '@happier-dev/protocol';

import type { FeaturesPayloadDelta } from './types';

export function resolveSessionProtocolCapabilitiesFeature(): FeaturesPayloadDelta {
    return {
        capabilities: {
            session: {
                runtimeActivity: {
                    protocolVersion: SESSION_SYNC_PROTOCOL_VERSION_RUNTIME_ACTIVITY,
                },
                pendingInput: {
                    protocolVersion: CURRENT_PENDING_INPUT_PROTOCOL_VERSION,
                },
                conditionalArchive: {
                    protocolVersion: SESSION_CONDITIONAL_ARCHIVE_PROTOCOL_VERSION,
                },
                conditionalArchiveIdle: {
                    protocolVersion: SESSION_CONDITIONAL_ARCHIVE_IDLE_PROTOCOL_VERSION,
                },
                conditionalDelete: {
                    protocolVersion: SESSION_CONDITIONAL_DELETE_PROTOCOL_VERSION,
                },
                conditionalDeleteTranscriptSnapshot: {
                    protocolVersion: SESSION_CONDITIONAL_DELETE_TRANSCRIPT_SNAPSHOT_PROTOCOL_VERSION,
                },
                conditionalStop: {
                    protocolVersion: SESSION_CONDITIONAL_STOP_PROTOCOL_VERSION,
                },
            },
        },
    };
}
