import { ConnectedServiceIdSchema, PendingRequestedActionV1Schema } from '@happier-dev/protocol';
import { z } from 'zod';

import {
  TrackedSessionTurnLifecycleResultSchema,
  type TrackedSessionTurnLifecycleResult,
} from '../sessions/applyTrackedSessionTurnLifecycle';
import { lazySchema } from '@happier-dev/protocol';

export const ConnectedServiceTurnLifecycleRequestBodySchema = lazySchema(() => z.object({
  sessionId: z.string().min(1),
  event: z.enum([
    'prompt_or_steer',
    'task_started',
    'assistant_message_end',
    'turn_cancelled',
    'provider_identity_observed',
  ]),
  terminalStatus: z.enum(['completed', 'failed']).optional(),
  turnId: z.string().trim().min(1).max(512).optional(),
  requestedAction: PendingRequestedActionV1Schema.optional(),
  // Runner-local turn custody witness:
  // - paired with `requestedAction` on Pending prompt/steer admission (`prompt_or_steer`) or
  //   Pending admission cancellation (`turn_cancelled`), where `null` means no runner turn is active
  //   and the daemon protects deferral until the new turn starts, cancels, or times out;
  // - carried without `turnId`/`requestedAction` on server-write fallback events so the daemon
  //   can correlate boundaries without persisting uncommitted server turn custody.
  // Reusing this existing field keeps the strict request schema compatible with released older daemons.
  activeTurnId: z.string().trim().min(1).max(512).nullable().optional(),
  providerIdentity: z.object({
    serviceId: ConnectedServiceIdSchema,
    groupId: z.string().trim().min(1),
    providerOrganizationId: z.string().trim().min(1).nullable(),
    observedAtMs: z.number().int().nonnegative(),
    sourceSessionId: z.string().trim().min(1),
  }).strict().optional(),
}).strict());

export type ConnectedServiceTurnLifecycleRequestBody =
  z.infer<typeof ConnectedServiceTurnLifecycleRequestBodySchema>;

export const ConnectedServiceTurnLifecycleResultSchema =
  lazySchema(() => z.discriminatedUnion('status', [
    z.object({
      status: z.literal('continue'),
      turnCustody: TrackedSessionTurnLifecycleResultSchema,
    }).strict(),
    z.object({
      status: z.literal('input_blocked'),
      reason: z.literal('request_auth_source_cutover'),
    }).strict(),
  ]));

export type ConnectedServiceTurnLifecycleResult =
  z.infer<typeof ConnectedServiceTurnLifecycleResultSchema>;

export function connectedServiceTurnLifecycleContinue(
  turnCustody: TrackedSessionTurnLifecycleResult,
): ConnectedServiceTurnLifecycleResult {
  return {
    status: 'continue',
    turnCustody,
  };
}
