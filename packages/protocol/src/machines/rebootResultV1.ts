import { z } from 'zod/mini';
import { ActionOperationIdentifierV1Schema } from '../actions/operations/identifierV1.js';
import { lazyZodSchema } from '../lazyZodSchema.js';
import { MachineElevatedResultV1Schema } from './adminAccessV1.js';
import { ManagedActivityReasonV1Schema } from './managed/activityDecisionV1.js';
import { MachineVitalsHostFactsV1Schema } from './vitals/machineVitalsSampleV1.js';

const blocked = lazyZodSchema(() => z.strictObject({ kind: z.literal('blocked'),
  reasons: z.array(ManagedActivityReasonV1Schema).check(z.minLength(1)) }));
const accepted = lazyZodSchema(() => z.strictObject({ kind: z.literal('accepted'),
  operation: z.strictObject({ operationId: ActionOperationIdentifierV1Schema }),
  bootedAt: MachineVitalsHostFactsV1Schema.def.shape.bootedAt }));
const failed = lazyZodSchema(() => z.strictObject({ kind: z.literal('failed'),
  reasonCode: MachineElevatedResultV1Schema.def.options[1].def.shape.reasonCode }));
const unavailable = lazyZodSchema(() => z.strictObject({ kind: z.literal('unavailable'),
  reason: z.enum(['admission_unavailable', 'required_fact_unavailable', 'daemon_draining', 'daemon_shutting_down', 'needs_attendance']) }));

export const MachineRebootRefusalV1Schema = lazyZodSchema(() => z.union([blocked, failed, unavailable]));
/** Domain receipt only. Existing Action operations own acceptance and settlement. */
export const MachineRebootResultV1Schema = lazyZodSchema(() => z.union([blocked, accepted, failed, unavailable]));
export type MachineRebootResultV1 = z.infer<typeof MachineRebootResultV1Schema>;
