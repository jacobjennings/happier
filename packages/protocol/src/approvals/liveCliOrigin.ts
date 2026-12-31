import { z } from 'zod/mini';
import type { ActionExecuteFailure } from '../actions/actionExecutionResult.js';
import { resolveApprovalExecutor } from './resolveApprovalExecutor.js';
import { ActionIdSchema } from '../actions/actionIds.js';
import { getActionSpec } from '../actions/actionSpecs.js';
import { requiresPresentUserExecutionAuthorityForActionInputV1 } from '../actions/decisionAuthority.js';
import { ExternalActionRequestIdV1Schema } from '../actions/externalActionApi.js';
import { computeCanonicalDomainSeparatedDigest } from '../crypto/canonicalDigest.js';
import { sameStrictJsonValue } from '../json/strictJsonValue.js';
import type { ApprovalRequest } from './approvalRequestV1.js';

export const LIVE_CLI_APPROVAL_DECIDE_METHOD = 'approval.origin.decide';
export const LIVE_CLI_APPROVAL_ORIGIN_CLIENT_PURPOSE = 'approval-origin';
export const LiveCliApprovalDecisionSchema = z.strictObject({
  artifactId: z.string().check(z.minLength(1)),
  decision: z.literal('approve'),
});
const prefix = 'approval-origin.';

export function liveCliApprovalUnavailable(): ActionExecuteFailure {
  return { ok: false, errorCode: 'approval_stale', error: 'approval_stale',
    details: { reason: 'live_invocation_unavailable' }, effectAttempted: false };
}

export function matchesLiveCliApprovalDecision(original: ApprovalRequest, approved: ApprovalRequest): boolean {
  return original.v === 2 && approved.v === 2 && approved.status === 'approved'
    && approved.decision?.kind === 'approve' && !approved.execution
    && original.actionId === approved.actionId
    && original.requestInputDigest !== undefined && original.requestInputDigest === approved.requestInputDigest
    && sameStrictJsonValue(original.executionOriginV1, approved.executionOriginV1, { omitUndefinedObjectMembers: true });
}

/** Private Account input remains with the live standalone terminal, not its daemon. */
export function requiresLiveCliApprovalOrigin(request: ApprovalRequest): boolean {
  if (request.v !== 2 || request.approval?.flow !== 'blocking' || request.requesterConfirmation) return false;
  const origin = request.executionOriginV1;
  const actionId = ActionIdSchema.safeParse(request.actionId);
  if (!actionId.success || origin.surface !== 'cli' || origin.caller.kind !== 'host'
    || !origin.accountId || !origin.serverIdentityId || origin.target || origin.sessionId
    || origin.runId || origin.runOccurrenceId || origin.sessionInputSource
    || origin.externalActionExecutionAuthorization || origin.externalActionInputSignature
    || origin.originalActionEnvelope || origin.principalId || origin.credentialId) return false;
  const spec = getActionSpec(actionId.data);
  return spec.approvalInputCustody === 'live_only' && spec.approvalResultCustody !== 'live_only'
    && spec.executionPlacement === 'account' && spec.executionPlacementForInput === undefined
    && spec.requiredAuthority === 'account_automation'
    && !requiresPresentUserExecutionAuthorityForActionInputV1(spec, request.actionArgs);
}

export function liveCliApprovalOriginScope(requestId: string): string {
  // JSON preserves distinct lone surrogates; the existing digest bounds Unicode
  // request IDs without putting any private operand into the routing address.
  const identity = JSON.stringify(ExternalActionRequestIdV1Schema.parse(requestId));
  return `${prefix}${computeCanonicalDomainSeparatedDigest('happier.approval.live-cli-origin.v1', [identity])}`;
}

export function isLiveCliApprovalOriginMethod(method: string): boolean {
  const suffix = `:${LIVE_CLI_APPROVAL_DECIDE_METHOD}`;
  return method.startsWith(prefix) && method.endsWith(suffix)
    && /^[A-Za-z0-9_-]{43}$/.test(method.slice(prefix.length, -suffix.length));
}

export function readLiveCliApprovalOriginScope(request: ApprovalRequest): string | null {
  if (request.v !== 2 || !requiresLiveCliApprovalOrigin(request)) return null;
  const executor = resolveApprovalExecutor(request);
  if (executor.kind !== 'live_invocation' || executor.daemonMachineId) return null;
  const origin = request.executionOriginV1;
  return origin.surface === 'cli' && origin.caller.kind === 'host'
    ? liveCliApprovalOriginScope(origin.requestId) : null;
}
