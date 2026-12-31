import type { ActionRequestAttributionV1 } from '@happier-dev/protocol/actions/actionRequestAttributionV1';
import type { WorkflowAcceptedOriginV1 } from '@happier-dev/protocol/workflows/workflowDefinitionV1';

/** Attach a Session persona after the destination is known, preserving any earlier cause. */
export function projectWorkflowSessionInputAttribution(
  origin: WorkflowAcceptedOriginV1 | undefined,
  sessionId: string,
): ActionRequestAttributionV1 | undefined {
  const starter = origin?.authenticatedStarterV1;
  return origin?.actionRequestAttributionV1 ?? (starter ? {
    ...starter, persona: { serverId: starter.requester.serverId, sessionId }, origin: null,
  } : undefined);
}
