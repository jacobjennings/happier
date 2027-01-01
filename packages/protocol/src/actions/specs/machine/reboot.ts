import { z } from 'zod/mini';
import { lazyZodSchema } from '../../../lazyZodSchema.js';
import { MachineRebootResultV1Schema } from '../../../machines/rebootResultV1.js';
import { RPC_METHODS } from '../../../rpc/methods.js';
import { actionInputServerId } from '../definition.js';
import type { PreNormalizedActionSpec } from '../../actionSpecs.js';
export { MACHINE_REBOOT_ACTION_IDS } from '../../../machines/rebootActionIdsV1.js';
export { MachineRebootResultV1Schema, type MachineRebootResultV1 } from '../../../machines/rebootResultV1.js';

const id = () => z.string().check(z.trim(), z.minLength(1));
export const MachineRebootInputV1Schema = lazyZodSchema(() => z.strictObject({
  serverId: id(), machineId: id(), expectedInstallationId: id(),
  attendInApp: z.optional(z.boolean()),
}));
export type MachineRebootInputV1 = z.infer<typeof MachineRebootInputV1Schema>;
export const MACHINE_REBOOT_ACTION_SPECS = [{
  id: 'machines.reboot', title: 'Reboot Machine',
  description: 'Reboot this exact installation only after fresh maintenance admission and administrator authorization.',
  approval: { result: 'required' }, approvalScope: 'machine', approvalPolicy: { uiConfirmation: 'policy' },
  safety: 'danger', sideEffectClass: 'danger', executionPlacement: 'machine', placements: [],
  operation: { version: 1, visibility: 'activity', progress: 'indeterminate', presentation: { onStart: 'activity' } },
  toolExposure: { agent: 'discoverable_only' },
  surfaces: { ui: true, cli: true, agent: true, mcp: true, rpc: true, voice: false },
  bindings: { rpcMethod: RPC_METHODS.MACHINES_REBOOT, mcpToolName: 'machines_reboot' },
  inputSchema: MachineRebootInputV1Schema, outputSchema: MachineRebootResultV1Schema,
  invocationServerIdForInput: actionInputServerId(MachineRebootInputV1Schema, input => input.serverId),
  cli: { acceptsServerId: true, commands: [{ path: ['machines', 'reboot'], visibility: 'canonical' }] },
  inputHints: { fields: [
    { path: 'serverId', title: 'Home ID', widget: 'text', required: true },
    { path: 'machineId', title: 'Machine ID', widget: 'text', required: true },
    { path: 'expectedInstallationId', title: 'Reviewed installation ID', widget: 'text', required: true },
    { path: 'attendInApp', title: 'Answer administrator prompt in Activity', widget: 'boolean' },
  ] },
}] as const satisfies readonly PreNormalizedActionSpec[];
