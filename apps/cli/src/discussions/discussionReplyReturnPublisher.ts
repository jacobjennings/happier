import { DiscussionAgentPostRequestV1Schema, DiscussionAgentPostResponseV1Schema,
  type DiscussionAgentPostResponseV1 } from '@happier-dev/protocol/discussions/api';
import { SESSION_RPC_METHODS } from '@happier-dev/protocol/rpc/methods';
import { SessionInputSourceSessionV1Schema } from '@happier-dev/protocol/sessions/messages/sessionInputAdmission';
import { classifySessionMessageReplyPublicationFailureV1, deriveSessionMessageReplyReturnLocalIdV1,
  type SessionMessageReplyMachineDiscussionPublicationV1, type SessionMessageReplyMutationResultV1,
  type SessionMessageReplyPublicationFailureV1 } from '@happier-dev/protocol/sessions/messages/sessionMessageReplyV1';
import type { StoredCredentials } from '@/persistence';
import { resolveSessionTransportContext } from '@/session/services/resolveSessionTransportContext';
import { readSessionMessageReply, type DiscussionReplyReturnPublisher, type DiscussionSessionReplyReturnPublication } from '@/session/services/sessionMessageReply';
import { runWithServerHttpBaseUrl } from '@/api/client/serverHttpBaseUrl';
import { callSessionRpc } from '@/session/transport/rpc/sessionRpc';
import { logger } from '@/ui/logger';
import type { RuntimeActionSettingsProvider } from '@/settings/actionsSettingsProvider';
import { createCurrentMachineExecutionOriginContextResolver } from '@/api/machine/resolveCurrentMachineExecutionOriginContext';
import type { DiscussionAgentPostPublicationV1, DiscussionWorkflowPostPublicationV1 } from '@happier-dev/protocol/discussions/api';
import { deriveWorkflowDiscussionReplyLocalIdV1 } from '@happier-dev/protocol/workflows/workflowInvocationIdentityV1';
import { readAccountIdFromToken } from '@/cloud/decodeJwtPayload';
import { areServerProfileIdentifiersEquivalent } from '@happier-dev/protocol/features/payload/capabilities/serverIdentityCapabilities';
import { ActionApprovalRequestCreatedResultSchema, type ActionExecuteResult } from '@happier-dev/protocol/actions/actionExecutionResult';
import type { WorkflowAcceptedSnapshotV1 } from '@happier-dev/protocol/workflows';
import { buildWorkflowActionContext } from '@/daemon/workflows/buildWorkflowActionContext';
import { DiscussionPostResultV1Schema } from '@happier-dev/protocol/discussions/actions';
import { sameStrictJsonValue } from '@happier-dev/protocol/json/strictJsonValue';

/** Account composition supplies policy and resource crypto, never a second writer. */
export function createDiscussionReplyReturnPublisher(params: Readonly<{
  credentials: StoredCredentials;
  machineId: string;
  serverId: string;
  serverHttpBaseUrl: string;
  signal: AbortSignal;
  isCurrent(): Promise<boolean>;
  actionsSettingsProvider?: RuntimeActionSettingsProvider;
  acceptedWorkflow?: Pick<WorkflowAcceptedSnapshotV1, 'authorization' | 'origin'>;
  recordPublication?: (original: DiscussionSessionReplyReturnPublication, operation: SessionMessageReplyMachineDiscussionPublicationV1,
    signal: AbortSignal) => Promise<SessionMessageReplyMutationResultV1>;
  postWorkflowMessage?: (publication: DiscussionWorkflowPostPublicationV1 | DiscussionAgentPostPublicationV1,
    options?: Readonly<{ signal?: AbortSignal }>) => Promise<DiscussionAgentPostResponseV1>;
}>): DiscussionReplyReturnPublisher {
  const resolveCurrentOrigin = createCurrentMachineExecutionOriginContextResolver({ serverUrl: params.serverHttpBaseUrl,
    resolveCurrentMachineId: () => params.machineId });
  const isCapturedHome = (serverId: string, identity: string) => areServerProfileIdentifiersEquivalent(serverId, params.serverId,
    id => id === params.serverId || id === identity ? identity : null);
  const acceptedWorkflow = params.acceptedWorkflow;
  return async (original, options) => {
    const denied = (): DiscussionAgentPostResponseV1 => ({ v: 1, ok: false, error: 'discussion_post_denied' });
    const unavailable = (): DiscussionAgentPostResponseV1 => ({ v: 1, ok: false, error: 'discussions_unavailable' });
    const withoutReceipt = (result: ActionExecuteResult): DiscussionAgentPostResponseV1 => {
      // Approval and unknown admission/transport outcomes are still pending.
      // Preserve only a typed domain refusal as proof that publication failed.
      if (result.ok) return unavailable();
      if (result.errorCode === 'action_disabled' || result.errorCode === 'present_user_required'
        || result.errorCode === 'run_access_denied' || result.errorCode === 'approval_stale') return denied();
      const failure = DiscussionAgentPostResponseV1Schema.safeParse({ v: 1, ok: false, error: result.errorCode });
      return failure.success ? failure.data : unavailable();
    };
    const signal = options?.signal && options.signal !== params.signal
      ? AbortSignal.any([params.signal, options.signal]) : params.signal;
    const current = async () => !signal.aborted && await params.isCurrent() && !signal.aborted;
    if ('kind' in original) {
      if (!params.postWorkflowMessage || !acceptedWorkflow) return unavailable();
      if (!await current()) return denied();
      const origin = await resolveCurrentOrigin(signal);
      const accountId = readAccountIdFromToken(params.credentials.token);
      if (!origin) return unavailable();
      if (!accountId || !isCapturedHome(original.serverId, origin.serverIdentityId)
        || !isCapturedHome(original.discussion.discussion.serverId, origin.serverIdentityId) || !await current()) return denied();
      const localId = deriveWorkflowDiscussionReplyLocalIdV1(original.workflow);
      const receipt: { value?: DiscussionAgentPostResponseV1; failure?: unknown } = {};
      const { createCliActionExecutor } = await import('@/session/actions/createCliActionExecutor');
      const executor = createCliActionExecutor({ token: params.credentials.token, credentials: params.credentials,
        sessionId: '', mode: 'plain', ctx: null, serverId: params.serverId, serverHttpBaseUrl: params.serverHttpBaseUrl,
        serverIdentityId: origin.serverIdentityId, isCredentialCurrent: current,
        ...(params.actionsSettingsProvider ? { actionsSettingsProvider: params.actionsSettingsProvider } : {}),
        postWorkflowDiscussionMessage: async request => {
          if (!await current() || request.discussionId !== original.discussion.discussion.discussionId
            || request.request.localId !== localId || request.request.replyTarget?.kind !== 'message'
            || request.request.replyTarget.messageId !== original.discussion.messageId) return denied();
          try { receipt.value = await params.postWorkflowMessage!({ ...request, producer: original.producer, origin: original.discussion,
            ...(original.expectedParentRevision !== undefined ? { expectedParentRevision: original.expectedParentRevision } : {}) }, { signal }); }
          catch (error) { receipt.failure = error; throw error; }
          return receipt.value;
        } });
      const result = await executor.execute('discussion.reply', { discussionId: original.discussion.discussion.discussionId, localId,
        replyTarget: { kind: 'message', messageId: original.discussion.messageId }, content: original.content }, {
        ...buildWorkflowActionContext({ runId: original.workflow.runId, authorization: acceptedWorkflow.authorization,
          ...(acceptedWorkflow.origin ? { origin: acceptedWorkflow.origin } : {}) }),
        serverId: params.serverId,
        runtimeAccountId: accountId, defaultSessionMachineId: params.machineId,
        discussionReplyReturn: { kind: 'workflow_invocation', serverId: origin.serverIdentityId,
          producer: original.producer, origin: original.discussion,
          ...(original.expectedParentRevision !== undefined ? { expectedParentRevision: original.expectedParentRevision } : {}) },
        actionRequestId: localId, signal,
      });
      if (receipt.failure) throw receipt.failure;
      if (receipt.value) return receipt.value;
      if (signal.aborted) return unavailable();
      if (result.ok) {
        // The Action receipt is an opened reply, while the live Machine ACK
        // carries stored content. Preserve the receipt in its original form.
        const confirmed = DiscussionPostResultV1Schema.safeParse(result.result);
        const message = confirmed.success ? confirmed.data.message : undefined;
        if (confirmed.success && message && message.localId === localId
          && isCapturedHome(confirmed.data.serverId, origin.serverIdentityId)
          && message.discussionId === original.discussion.discussion.discussionId
          && message.replyTarget?.kind === 'message' && message.replyTarget.messageId === original.discussion.messageId
          && sameStrictJsonValue(message.producerV1, original.producer)
          && sameStrictJsonValue(message.content, original.content)) {
          return { kind: 'workflow_publication_confirmed', receipt: confirmed.data };
        }
      } else if (result.errorCode === 'approval_rejected' || result.errorCode === 'approval_canceled') {
        return denied();
      }
      logger.warnLocalFile('[Discussion reply return] Action has no publication receipt', {
        errorCode: result.ok ? 'publication_pending' : result.errorCode, phase: 'workflow_publication',
      });
      return withoutReceipt(result);
    }
    if (!original.workflow && original.serverId !== params.serverId
      || original.discussion.participantSessionId !== original.requestSessionId || !await current()) return denied();
    if (original.workflow && !acceptedWorkflow) return denied();
    const origin = await resolveCurrentOrigin(signal);
    if (!origin) return unavailable();
    if (original.workflow && !isCapturedHome(original.serverId, origin.serverIdentityId) || !await current()) return denied();
    const localId = deriveSessionMessageReplyReturnLocalIdV1({ sessionId: original.requestSessionId,
      localId: original.requestLocalId, acceptedTurnId: original.acceptedTurnId });
    if (!original.workflow) {
      // Recovery's result projection can await while an explicit answer commits.
      // Reconcile the same original before even preparing another Action approval;
      // the append owner's later dedupe alone cannot prevent a duplicate prompt.
      const latest = await runWithServerHttpBaseUrl(params.serverHttpBaseUrl, () => readSessionMessageReply({
        credentials: params.credentials, sessionId: original.requestSessionId, localId: original.requestLocalId, signal,
      }));
      const progress = latest.status === 'available' ? latest.progress : undefined;
      if (!await current() || progress?.mode !== 'return' || progress.disposition !== 'return_pending'
        || progress.acceptedTurnId !== original.acceptedTurnId || !progress.outcome
        || progress.outcome.kind === 'answer' && 'publicationRef' in progress.outcome
        || progress.discussion?.participantSessionId !== original.requestSessionId
        || progress.discussion.discussionId !== original.discussion.discussionId
        || progress.discussion.messageId !== original.discussion.messageId
        || progress.discussion.throughSeq !== original.discussion.throughSeq) return denied();
      if (progress.returnPublication?.kind === 'approval_pending') return progress.returnPublication;
    }
    const { createCliActionExecutor } = await import('@/session/actions/createCliActionExecutor');
    if (!await current()) return denied();
    const receipt: { value?: DiscussionAgentPostResponseV1 } = {};
    const transportFailure: { value?: Readonly<{ error: unknown }> } = {};
    let phase: SessionMessageReplyPublicationFailureV1['phase'] = 'action_admission';
    const executor = createCliActionExecutor({ token: params.credentials.token, credentials: params.credentials,
      sessionId: '', mode: 'plain', ctx: null, serverId: params.serverId, serverHttpBaseUrl: params.serverHttpBaseUrl,
      serverIdentityId: origin.serverIdentityId,
      isCredentialCurrent: current,
      ...(params.actionsSettingsProvider ? { actionsSettingsProvider: params.actionsSettingsProvider } : {}),
      postAgentDiscussionMessage: async request => {
        phase = 'publisher_request';
        const parsed = DiscussionAgentPostRequestV1Schema.safeParse(request);
        if (!parsed.success || parsed.data.sessionId !== original.requestSessionId
          || parsed.data.discussionId !== original.discussion.discussionId || parsed.data.request.localId !== localId
          || parsed.data.request.replyTarget?.kind !== 'message'
          || parsed.data.request.replyTarget.messageId !== original.discussion.messageId || !await current()) return denied();
        phase = 'session_transport';
        const transport = await resolveSessionTransportContext({ credentials: params.credentials,
          idOrPrefix: original.requestSessionId, signal });
        if (!transport.ok) return transport.code === 'session_not_found' ? denied() : unavailable();
        if (transport.sessionId !== original.requestSessionId || !await current()) return denied();
        const replyReturn = { serverId: origin.serverIdentityId, requestLocalId: original.requestLocalId,
          ...(original.workflow ? { workflow: original.workflow } : {}),
          ...(original.acceptedTurnId ? { acceptedTurnId: original.acceptedTurnId } : {}) };
        try {
          if (original.workflow) {
            phase = 'machine_publisher';
            // The accepted invocation owns this result after the native
            // receiver exits. Reuse the installed Machine's original-return
            // append; never resume or borrow a live Session publisher.
            if (!params.postWorkflowMessage) return unavailable();
            receipt.value = await params.postWorkflowMessage({ ...parsed.data, replyReturn, terminalReturn: true }, { signal });
          } else {
            phase = 'session_publisher';
            receipt.value = DiscussionAgentPostResponseV1Schema.parse(await callSessionRpc({
              token: params.credentials.token, sessionId: transport.sessionId,
              method: SESSION_RPC_METHODS.DISCUSSION_AGENT_POST_V1,
              request: { request: { ...parsed.data, replyReturn } },
              authorityCeiling: 'account_automation', timeoutMs: null, signal,
              ...(transport.mode === 'plain' ? { mode: 'plain' } : { mode: 'e2ee', ctx: transport.ctx }),
            }));
          }
        } catch (error) {
          transportFailure.value = { error };
          throw error;
        }
        return receipt.value;
      },
    });
    // These are retained original-input facts, not a fabricated active witness.
    const sessionInputSource = original.acceptedTurnId ? SessionInputSourceSessionV1Schema.parse({
      sourceSessionId: original.requestSessionId, sourceTurnId: original.acceptedTurnId,
      sourceInputId: original.requestLocalId, via: 'action', discussionAddressing: original.discussion,
    }) : undefined;
    const result = await executor.execute('discussion.reply', { discussionId: original.discussion.discussionId, localId,
      replyTarget: { kind: 'message', messageId: original.discussion.messageId },
      content: original.content ?? { v: 1, parts: [{ t: 'text', text: original.message }] },
    }, { serverId: params.serverId, surface: 'agent', authority: 'account_automation',
      defaultSessionId: original.requestSessionId, defaultSessionMachineId: params.machineId,
      actionCaller: original.workflow && acceptedWorkflow
        ? { kind: 'workflowRun', runId: original.workflow.runId, authorization: acceptedWorkflow.authorization } : { kind: 'host' },
      discussionReplyReturn: { serverId: origin.serverIdentityId, requestLocalId: original.requestLocalId,
        ...(original.workflow ? { workflow: original.workflow } : {}),
        ...(original.acceptedTurnId ? { acceptedTurnId: original.acceptedTurnId } : {}) },
      actionRequestId: localId, signal, ...(sessionInputSource ? { sessionInputSource } : {}),
      ...(original.actionRequestAttributionV1 ? { actionRequestAttributionV1: original.actionRequestAttributionV1 } : {}),
    });
    // Action admission reports failures as values. Do not reinterpret a native
    // append whose acknowledgement was lost as an authoritative refusal.
    if (transportFailure.value) throw transportFailure.value.error;
    const record = async (publication: SessionMessageReplyMachineDiscussionPublicationV1['publication']) => {
      if (!params.recordPublication || !await current()) return false;
      const observed = await params.recordPublication(original, { kind: 'discussion_publication',
        discussionId: original.discussion.discussionId, messageId: original.discussion.messageId,
        ...(original.acceptedTurnId ? { acceptedTurnId: original.acceptedTurnId } : {}), publication }, signal);
      return observed.ok;
    };
    if (!original.workflow && params.recordPublication) {
      const approval = result.ok && !receipt.value ? ActionApprovalRequestCreatedResultSchema.safeParse(result.result) : undefined;
      if (approval?.success && approval.data.actionId === 'discussion.reply') {
        const pending = { kind: 'approval_pending' as const, artifactId: approval.data.artifactId };
        return await record(pending) ? pending : unavailable();
      }
      const code = receipt.value ? (receipt.value.ok ? undefined : receipt.value.error) : !result.ok ? result.errorCode : undefined;
      // Generic execution/output errors do not establish whether a publication committed.
      const failure = classifySessionMessageReplyPublicationFailureV1(code, phase);
      if (failure && !failure.retryable && code !== 'action_failed' && code !== 'invalid_action_output'
        && code !== 'approval_rejected' && code !== 'approval_canceled') {
        if (!await record({ kind: 'failed', failure })) return unavailable();
      }
    }
    if (!receipt.value) logger.warnLocalFile('[Discussion reply return] Action has no publication receipt', {
      errorCode: result.ok ? 'publication_pending' : result.errorCode, phase,
    });
    return receipt.value ?? withoutReceipt(result);
  };
}
