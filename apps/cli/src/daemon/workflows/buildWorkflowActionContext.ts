import type { ActionExecutorContext, WorkflowAcceptedAuthorizationV1, WorkflowAcceptedOriginV1 } from '@happier-dev/protocol';
import { materializeActionRequestAttributionV1 } from '@happier-dev/protocol/actions/actionRequestAttributionV1';
import type { RequesterWorkAttributionV1 } from '../lifecycle/requesterWorkAttribution';

/** Host-private context from an accepted Workflow execution, never Action input. */
export function buildWorkflowActionContext(execution: Readonly<{
  runId: string;
  authorization: WorkflowAcceptedAuthorizationV1;
  origin?: WorkflowAcceptedOriginV1;
  workspace?: Readonly<{ machineId: string }>;
  signal?: AbortSignal;
}>, requesterWorkAttributionV1?: RequesterWorkAttributionV1): ActionExecutorContext {
  return {
    surface: 'agent' as const,
    authority: 'account_automation' as const,
    actionCaller: {
      kind: 'workflowRun' as const,
      runId: execution.runId,
      authorization: execution.authorization,
      ...(!execution.origin?.actionRequestAttributionV1 && execution.origin?.authenticatedStarterV1
        ? { authenticatedStarterV1: execution.origin.authenticatedStarterV1 } : {}),
    },
    executionRunWorkflowRunId: execution.runId,
    ...(execution.origin?.actionRequestAttributionV1 ? {
      actionRequestAttributionV1: materializeActionRequestAttributionV1(execution.origin.actionRequestAttributionV1),
    } : {}),
    ...(requesterWorkAttributionV1 ? { requesterWorkAttributionV1 } : {}),
    ...(execution.workspace ? { executionRunTargetMachineId: execution.workspace.machineId } : {}),
    callerPermissionMode: execution.authorization.admittedPermissionCeiling,
    ...(execution.signal ? { signal: execution.signal } : {}),
  };
}
