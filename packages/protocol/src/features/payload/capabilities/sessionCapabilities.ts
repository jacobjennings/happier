import { z } from 'zod';
import { lazySchema } from '../../../lazySchema.js';

export const DEFAULT_SESSION_MESSAGES_CAPABILITIES = Object.freeze({
  role: false,
  /**
   * Turn projection on the message listing: one row per prompt plus the LAST reply of that
   * turn. Defaults to false so a server that predates it is never sent `projection=turns` —
   * an unknown query parameter is ignored rather than rejected, and the client would then be
   * handed the ordinary listing while believing it asked for the projection.
   */
  turns: false,
});

export const SessionMessagesCapabilitiesSchema = lazySchema(() => z
  .object({
    role: z.boolean().optional().default(DEFAULT_SESSION_MESSAGES_CAPABILITIES.role),
    turns: z.boolean().optional().default(DEFAULT_SESSION_MESSAGES_CAPABILITIES.turns),
  })
  .optional()
  .default(DEFAULT_SESSION_MESSAGES_CAPABILITIES));

export type SessionMessagesCapabilities = z.infer<typeof SessionMessagesCapabilitiesSchema>;

const SessionProtocolCapabilitySchema = lazySchema(() => z.object({
  protocolVersion: z.number().int().positive(),
}).strict());

export const SESSION_CONDITIONAL_ARCHIVE_PROTOCOL_VERSION = 1 as const;
export const SESSION_CONDITIONAL_ARCHIVE_IDLE_PROTOCOL_VERSION = 2 as const;
export const SESSION_CONDITIONAL_DELETE_PROTOCOL_VERSION = 1 as const;
export const SESSION_CONDITIONAL_DELETE_TRANSCRIPT_SNAPSHOT_PROTOCOL_VERSION = 1 as const;
export const SESSION_CONDITIONAL_STOP_PROTOCOL_HEADER = 'x-happier-conditional-stop-protocol';
export const SESSION_CONDITIONAL_STOP_PROTOCOL_VERSION = 2 as const;

export const SessionRuntimeActivityCapabilitiesSchema = SessionProtocolCapabilitySchema;
export const SessionPendingInputCapabilitiesSchema = SessionProtocolCapabilitySchema;
export const SessionConditionalArchiveCapabilitiesSchema = SessionProtocolCapabilitySchema;
export const SessionConditionalArchiveIdleCapabilitiesSchema = SessionProtocolCapabilitySchema;
export const SessionConditionalDeleteCapabilitiesSchema = SessionProtocolCapabilitySchema;
export const SessionConditionalDeleteTranscriptSnapshotCapabilitiesSchema = SessionProtocolCapabilitySchema;
export const SessionConditionalStopCapabilitiesSchema = SessionProtocolCapabilitySchema;

export type SessionRuntimeActivityCapabilities = z.infer<typeof SessionRuntimeActivityCapabilitiesSchema>;
export type SessionPendingInputCapabilities = z.infer<typeof SessionPendingInputCapabilitiesSchema>;
export type SessionConditionalArchiveCapabilities = z.infer<typeof SessionConditionalArchiveCapabilitiesSchema>;
export type SessionConditionalArchiveIdleCapabilities = z.infer<
  typeof SessionConditionalArchiveIdleCapabilitiesSchema
>;
export type SessionConditionalDeleteCapabilities = z.infer<typeof SessionConditionalDeleteCapabilitiesSchema>;
export type SessionConditionalDeleteTranscriptSnapshotCapabilities = z.infer<
  typeof SessionConditionalDeleteTranscriptSnapshotCapabilitiesSchema
>;
export type SessionConditionalStopCapabilities = z.infer<typeof SessionConditionalStopCapabilitiesSchema>;

export const DEFAULT_SESSION_CAPABILITIES = Object.freeze({
  messages: DEFAULT_SESSION_MESSAGES_CAPABILITIES,
});

export const SessionCapabilitiesSchema = lazySchema(() => z
  .object({
    messages: SessionMessagesCapabilitiesSchema,
    runtimeActivity: SessionRuntimeActivityCapabilitiesSchema.optional(),
    pendingInput: SessionPendingInputCapabilitiesSchema.optional(),
    conditionalArchive: SessionConditionalArchiveCapabilitiesSchema.optional(),
    conditionalArchiveIdle: SessionConditionalArchiveIdleCapabilitiesSchema.optional(),
    conditionalDelete: SessionConditionalDeleteCapabilitiesSchema.optional(),
    conditionalDeleteTranscriptSnapshot: SessionConditionalDeleteTranscriptSnapshotCapabilitiesSchema.optional(),
    conditionalStop: SessionConditionalStopCapabilitiesSchema.optional(),
  })
  .optional()
  .default(DEFAULT_SESSION_CAPABILITIES));

export type SessionCapabilities = z.infer<typeof SessionCapabilitiesSchema>;
