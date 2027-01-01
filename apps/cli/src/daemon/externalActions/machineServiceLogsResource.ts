import { MachineServiceLogsReadInputV1Schema } from '@happier-dev/protocol';
import type { ExternalActionRequestEnvelopeV1 } from '@happier-dev/protocol/actions/externalActionApi';
import { sameStrictJsonValue } from '@happier-dev/protocol/json/strictJsonValue';
import { DaemonMachineServiceLogsResourceReadResponseSchema, DaemonPluginUiResourceWatchOpenResponseSchema,
  DaemonPluginUiResourceWatchNextResponseSchema, DaemonPluginUiResourceWatchCloseResponseSchema } from '@happier-dev/protocol/daemon/contributionRegistryProjection';
import { RPC_METHODS } from '@happier-dev/protocol/rpc/methods';

type Operands = Pick<ExternalActionRequestEnvelopeV1, 'resourceContinuation' | 'machineServiceLogsGeneration'>;

/** Protected transport operands constrain the same canonical logs Action input. */
export function sameMachineServiceLogsResourceInput(input: unknown, operands: Operands, machineId: string,
  actionId: string = 'machines.services.logs.read'): boolean {
  if (actionId !== 'machines.services.logs.read') return false;
  const parsed = MachineServiceLogsReadInputV1Schema.safeParse(input);
  if (!parsed.success || parsed.data.machineId !== machineId) return false;
  const continuation = operands.resourceContinuation;
  if (!continuation) return operands.machineServiceLogsGeneration !== undefined;
  const { resource } = continuation.params;
  return continuation.params.machineId === machineId && resource.input.machineId === machineId
    && sameStrictJsonValue(parsed.data, resource.input)
    && (!operands.machineServiceLogsGeneration || operands.machineServiceLogsGeneration.expectedGeneration === resource.expectedGeneration);
}

/** Resource phases keep their existing closed responses; finite Action output stays unchanged. */
export function parseMachineServiceLogsResourceResponse(
  method: NonNullable<Operands['resourceContinuation']>['method'],
  value: unknown,
): ReturnType<
  (typeof DaemonMachineServiceLogsResourceReadResponseSchema
  | typeof DaemonPluginUiResourceWatchOpenResponseSchema
  | typeof DaemonPluginUiResourceWatchNextResponseSchema
  | typeof DaemonPluginUiResourceWatchCloseResponseSchema)['safeParse']
> {
  switch (method) {
    case RPC_METHODS.DAEMON_PLUGIN_UI_RESOURCE_READ: return DaemonMachineServiceLogsResourceReadResponseSchema.safeParse(value);
    case RPC_METHODS.DAEMON_PLUGIN_UI_RESOURCE_WATCH_OPEN: return DaemonPluginUiResourceWatchOpenResponseSchema.safeParse(value);
    case RPC_METHODS.DAEMON_PLUGIN_UI_RESOURCE_WATCH_NEXT: return DaemonPluginUiResourceWatchNextResponseSchema.safeParse(value);
    case RPC_METHODS.DAEMON_PLUGIN_UI_RESOURCE_WATCH_CLOSE: return DaemonPluginUiResourceWatchCloseResponseSchema.safeParse(value);
  }
}
