import { createApprovedWorkflowDiscussionPublisher } from './approvedWorkflowDiscussionPublisher';
import { adoptServerProfileHomeConnectionDescriptor } from '@/server/serverProfiles';
import { createUnavailableActionTransportDeps } from '@/testkit/actionTransportDeps';
import { createActionExecutor } from '@happier-dev/protocol/actions/actionExecutor';
import { createServer } from 'node:http';
import { expect, it, onTestFinished } from 'vitest';
import { accountSettingsParse, API_TOKEN_FULL_GRANT_V1, createWorkflowAccountRunActionOwner,
  materializeWorkflowAcceptedSnapshotV1, sealWorkflowAcceptedSnapshotStoredEnvelopeV1,
  sealWorkflowCheckpointStoredEnvelopeV1, sealWorkflowProgressStoredEnvelopeV1, serializeWorkflowStoredContentEnvelopeV1 } from '@happier-dev/protocol';
import { ApprovalRequestV2Schema, requiresExactDaemonApprovalReplay } from '@happier-dev/protocol/approvals/approvalRequestV1';
import { settleApprovalRequestReplayInputs } from '@happier-dev/protocol/approvals/approvalRequestTransition';
import { normalizeActionsSettingsV1 } from '@happier-dev/protocol/actions/actionSettings';
import { WorkflowActionOutputSchemasV1, WorkflowInvocationGetRequestV1Schema } from '@happier-dev/protocol/workflows/actionsV1';
import { projectWorkflowDiscussionProducerV1, projectWorkflowDiscussionResultContentV1 } from '@happier-dev/protocol/workflows/workflowDiscussionPublicationV1';
import { DISCUSSION_AGENT_POST_EVENT_V1, DiscussionMachinePublicationV2Schema,
  type DiscussionWorkflowPostPublicationV1 } from '@happier-dev/protocol/discussions/api';
import type { StoredCredentials } from '@/persistence';
import { createWorkflowRunStorageTestkit } from '@/daemon/workflows/workflowRunStorage.testkit';
import { createProductionWorkflowRunCoordinator, DurableWorkflowCoordinatorStore } from '@/daemon/workflows/production';
import { workflowInvocationKey } from '@/daemon/workflows/coordinator';
import { createCredentialedWorkflowAcceptedAuthorizationCurrentness } from '@/daemon/workflows/daemonRuntime';
import { createDaemonApprovalExecutionOriginCurrentnessFromCredentials } from '@/daemon/externalActions/daemonExternalActionTargetResolver';
import { createCliActionExecutor } from '@/session/actions/createCliActionExecutor';
import { createCurrentMachineExecutionOriginContextResolver } from '@/api/machine/resolveCurrentMachineExecutionOriginContext';
import { createCliApprovalsArtifactStore } from '@/session/actions/approvals/artifactStore';
import { runWithServerHttpBaseUrl } from '@/api/client/serverHttpBaseUrl';
import { setActiveAccountSettingsSnapshot, resetActiveAccountSettingsSnapshotForTests } from '@/settings/accountSettings/activeAccountSettingsSnapshot';
import { resolveAccountSettingsScopeKey } from '@/settings/accountSettings/accountSettingsScopeKey';
import { createDiscussionReplyReturnPublisher } from './discussionReplyReturnPublisher';
import { ApiMachineClient } from '@/api/apiMachine';
import { createApiSessionSocketStub } from '@/testkit/backends/apiSessionSocketHarness';

it.each(['publish', 'causal_requester', 'missing_requester', 'settled', 'stable_delivery', 'stable_replay_home',
  'foreign_delivery', 'unknown_delivery', 'revoked', 'observation', 'resume', 'rejected', 'unknown_append',
  'append_denied'] as const)('reopens the exact accepted Workflow result under configured Ask (%s)', async mode => {
  const resumeRun = mode === 'resume' || mode === 'rejected' || mode === 'unknown_append' || mode === 'append_denied';
  const accountId = 'account';
  const machineId = 'machine';
  const serverId = 'profile';
  const serverIdentityId = 'srv_workflow_approval';
  const tokenId = '8f250f0e-4f31-4f7d-8f68-61638b73b526';
  const token = `fixture.${Buffer.from(JSON.stringify({ sub: accountId })).toString('base64url')}.fixture`;
  const credentials: StoredCredentials = { token, encryption: null };
  const workflow = { runId: 'run', invocationRecordId: 'leaf', invocationAttempt: '0' };
  const authorization = { principal: { kind: 'api' as const, accountId, principalId: accountId, credentialId: tokenId }, admittedPermissionCeiling: 'default' as const };
  const requester = { serverId: serverIdentityId, accountId };
  const starter = { requestRef: 'authenticated-start', requester };
  const cause = { requestRef: 'accepted-input', requester, persona: { serverId: serverIdentityId, sessionId: 'source-session' }, origin: null };
  const origin = { discussion: { serverId, discussionId: 'discussion' }, messageId: 'question', throughSeq: 1 };
  const delivery = { ...origin, discussion: { ...origin.discussion, serverId: mode === 'stable_delivery' ? serverIdentityId
    : mode === 'foreign_delivery' ? 'srv_foreign_home' : mode === 'unknown_delivery' ? 'unknown-profile' : serverId } };
  const resultValue = { checked: true };
  const content = projectWorkflowDiscussionResultContentV1({ ...workflow, lifecycle: 'completed', result: resultValue });
  const producer = projectWorkflowDiscussionProducerV1({ ...workflow, lifecycle: 'completed', result: resultValue,
    blockKind: 'step', execution: { kind: 'detached_run', runId: 'native-run' } });
  if (!producer) throw new Error('Missing real execution producer');
  const artifacts = new Map<string, Record<string, unknown>>();
  let tokenCurrent = true;
  let resourceWrites = 0;
  const home = createServer(async (request, response) => {
    response.setHeader('content-type', 'application/json'); response.setHeader('connection', 'close');
    const path = request.url?.split('?')[0] ?? '';
    const reply = (data: unknown, status = 200) => { response.statusCode = status; response.end(JSON.stringify(data)); };
    if (path === '/v1/features') return reply({ features: { sessions: { enabled: true, conversations: { enabled: true } },
      sharing: { enabled: true, session: { enabled: true } } },
      capabilities: { serverIdentity: { serverIdentityId } } });
    if (path === '/v1/account/profile') return reply({ id: accountId });
    if (path === '/v1/account/encryption') return reply({ mode: 'plain', updatedAt: 1 });
    if (path === '/v1/account/encryption/currentness') return reply({ mode: 'plain', version: 1, signingKeyFingerprint: null, contentKeyFingerprint: null, updatedAt: 1 });
    if (path.includes('api-tokens')) return reply({ tokens: tokenCurrent ? [{ tokenId, label: 'Workflow', displayPrefix: 'hap_v1_8f250f0e',
      createdAt: '2026-01-01T00:00:00.000Z', lastUsedAt: null, expiresAt: null, hasEncryptionAccess: false,
      hasUnattendedTeamAccess: false, grant: API_TOKEN_FULL_GRANT_V1, parentTokenId: null, activeChildCount: 0, embedConfig: null }] : [] });
    if (path === '/v2/account/settings') return reply({ version: 1, content: { t: 'plain', v: {} } });
    if (path === '/v1/discussions/discussion') return reply({ discussion: { id: 'discussion', ownerAccountId: accountId,
      encryptionMode: 'plain', anchor: null, access: 'owner', keyReadiness: true, dataEncryptionKey: null, creationLocalId: 'create',
      titleContent: { t: 'plain', v: { v: 1, title: 'Question' } },
      latestMessage: { id: 'question', localId: 'question', seq: 1, authorAccountId: accountId,
        accountActor: { v: 1, accountId, profile: null }, producerV1: null, createdAt: 1 }, messageSeq: 1,
      lastReadSeq: 0, unreadCount: 1, unreadMentionCount: 0, recentAuthorAccountIds: [], archivedAt: null,
      capabilities: { postMessages: true, rename: true, archive: true, restore: false, askAgent: true, sendToSession: true, manageAccess: true, leave: false } } });
    if (path === '/v1/discussions/discussion/data-key/recipients') return reply({ discussionId: 'discussion', ownerAccountId: accountId,
      encryptionMode: 'plain', access: 'owner', dataEncryptionKey: null, callerDataEncryptionKey: null, recipients: [] });
    if (path.startsWith('/v1/artifacts')) {
      const id = decodeURIComponent(path.split('/')[3] ?? '');
      if (path.endsWith('/access/recipients')) { const row = artifacts.get(id); return reply({ artifactId: id, ownerAccountId: accountId,
        encryptionMode: 'plain', access: 'owner', dataEncryptionKey: row?.dataEncryptionKey, callerDataEncryptionKey: row?.dataEncryptionKey, recipients: [] }); }
      if (request.method === 'GET') return artifacts.has(id) ? reply(artifacts.get(id)) : reply({ error: 'not_found' }, 404);
      let bytes = ''; for await (const chunk of request) bytes += chunk.toString();
      const body: Record<string, unknown> = JSON.parse(bytes);
      if (path === '/v1/artifacts' && typeof body.id === 'string') {
        if (artifacts.has(body.id)) return reply({ error: 'conflict' }, 409);
        artifacts.set(body.id, { ...body, ownerAccountId: accountId, access: 'owner', encryptionMode: 'plain',
          headerVersion: 1, bodyVersion: 1, seq: 1, createdAt: 1, updatedAt: 1 });
        return reply({ id: body.id, headerVersion: 1, bodyVersion: 1 });
      }
      const row = artifacts.get(id);
      if (!row) return reply({ error: 'not_found' }, 404);
      if (row.headerVersion !== body.expectedHeaderVersion || row.bodyVersion !== body.expectedBodyVersion) return reply({ success: false, error: 'version-mismatch' });
      Object.assign(row, { header: body.header, body: body.body, headerVersion: Number(row.headerVersion) + 1,
        bodyVersion: Number(row.bodyVersion) + 1, seq: Number(row.seq) + 1, updatedAt: Number(row.updatedAt) + 1 });
      return reply({ success: true, headerVersion: row.headerVersion, bodyVersion: row.bodyVersion });
    }
    if (request.method !== 'GET' && path.startsWith('/v1/discussions')) resourceWrites++;
    return reply({ error: 'not_found' }, 404);
  });
  await new Promise<void>(resolve => home.listen(0, '127.0.0.1', resolve));
  onTestFinished(() => new Promise<void>((resolve, reject) => home.close(error => error ? reject(error) : resolve())));
  const address = home.address(); if (!address || typeof address === 'string') throw new Error('Missing Home address');
  const serverUrl = `http://127.0.0.1:${address.port}`;
  if (mode === 'stable_replay_home') await adoptServerProfileHomeConnectionDescriptor({ expectedProfileId: serverId, createIfMissing: true,
    observation: 'exact', descriptor: { v: 1, homeServerIdentityId: serverIdentityId, canonicalServerUrl: serverUrl,
      revision: 1, endpoints: [{ kind: 'https', url: serverUrl }] } });
  // The daemon normally has its current Account settings loaded before replay.
  // Use the canonical in-memory environment fixture, not a policy mock.
  const settings = accountSettingsParse({ actionsSettingsV1: normalizeActionsSettingsV1({ v: 1,
    actions: { 'discussion.reply': { approvalRequiredSurfaces: ['agent'] } } }) });
  runWithServerHttpBaseUrl(serverUrl, () => setActiveAccountSettingsSnapshot({ source: 'network', settings,
    settingsVersion: 1, loadedAtMs: 1, settingsSecretsReadKeys: [], scopeKey: resolveAccountSettingsScopeKey(credentials) }));
  onTestFinished(() => resetActiveAccountSettingsSnapshotForTests());
  const materialized = await materializeWorkflowAcceptedSnapshotV1({ definition: { version: 1, inputs: [],
    defaults: { agentTarget: { kind: 'agent', identity: { pluginId: 'external.agent', localId: 'native' } } },
    blocks: [{ kind: 'step', id: 'check', document: { text: 'Check', references: [], attachments: [] }, input: [],
      result: { kind: 'json', schema: { type: 'object', properties: { checked: { type: 'boolean' } }, required: ['checked'], additionalProperties: false } } }] },
    context: { source: { kind: 'inline' }, inputs: {}, machineId, executionTarget: { kind: 'detached_run' },
      workspaceTarget: { project: { machineId, directory: '/repo', checkoutRootPath: '/repo' } },
      origin: { kind: 'direct', discussion: delivery, ...(mode === 'missing_requester' ? {}
        : mode === 'causal_requester' ? { actionRequestAttributionV1: cause } : { authenticatedStarterV1: starter }) },
      resultDelivery: { kind: 'originating_discussion', ...delivery }, authorization }, admission: { kind: 'user' },
    effects: { resolveTargetAvailability: async () => true } });
  if (!materialized.ok) throw new Error(JSON.stringify(materialized.error));
  const acceptedEnvelope = serializeWorkflowStoredContentEnvelopeV1(sealWorkflowAcceptedSnapshotStoredEnvelopeV1({ mode: 'plain',
    binding: { v: 1, purpose: 'accepted_snapshot', accountId, runId: workflow.runId }, acceptedSnapshot: materialized.snapshot }));
  const storage = createWorkflowRunStorageTestkit({ accountId, machineId, runId: workflow.runId, acceptedEnvelope, origin: { kind: 'direct' } });
  const checkpoint = { kind: 'happier.workflow-checkpoint.v1' as const, rootRecordId: 'root', nextSequence: '1', frontier: { nextBlockOrdinal: 0, paused: false } };
  const root = serializeWorkflowStoredContentEnvelopeV1(sealWorkflowProgressStoredEnvelopeV1({ mode: 'plain',
    binding: { v: 1, purpose: 'invocation_progress', accountId, runId: workflow.runId, recordId: 'root', sequence: '0', parentRecordId: null, memberOrdinal: '0', attempt: '0' },
    progress: { kind: 'happier.workflow-progress.v1', invocationPath: { blockId: '$root', scope: [] }, blockKind: 'root', attempt: '0', logicalInvocationRecordId: 'root' } }));
  const checkpointEnvelope = serializeWorkflowStoredContentEnvelopeV1(sealWorkflowCheckpointStoredEnvelopeV1({ mode: 'plain',
    binding: { v: 1, purpose: 'checkpoint', accountId, runId: workflow.runId }, checkpoint }));
  await storage.execute({ operation: 'initialize', runId: workflow.runId, expectedRevision: 0, checkpointEnvelope,
    rootInvocation: { id: 'root', contentEnvelope: root } });
  const durable = await DurableWorkflowCoordinatorStore.load({ accountId, runId: workflow.runId, parentAttempt: 0, rootRecordId: 'root',
    revision: storage.run().revision, checkpoint, storage, encryption: { witness: { mode: 'plain', version: 1, contentKeyFingerprint: null }, runCrypto: { mode: 'plain' } } });
  const key = workflowInvocationKey({ runId: workflow.runId, blockId: 'check', scope: [], attempt: 0 });
  await durable.ensureIntent({ key, recordId: workflow.invocationRecordId, runId: workflow.runId, blockId: 'check', path: { blockId: 'check', scope: [] },
    blockKind: 'step', memberOrdinal: '0', attempt: 0, acceptedAtMs: 1, lifecycle: 'pending' });
  await durable.commitFact({ key, lifecycle: 'completed', result: resultValue, execution: { kind: 'detached_run', runId: 'native-run', localInputId: 'input',
    runtimeSelection: { agentTarget: { kind: 'agent', identity: { pluginId: 'external.agent', localId: 'native' } } } } });
  if (mode === 'observation') await storage.execute({ operation: 'transition', runId: workflow.runId,
    expectedRevision: storage.run().revision, state: 'interrupted', checkpointEnvelope: 'unused' });
  const observedRevision = storage.run().revision;
  const acceptedCurrent = createCredentialedWorkflowAcceptedAuthorizationCurrentness({ credentials, accountId, serverId, serverHttpBaseUrl: serverUrl });
  const owner = createWorkflowAccountRunActionOwner({ storage, resolveAccountId: async () => accountId,
    definitions: { get: async () => { throw new Error('No mutable definition read'); } },
    resolveEncryption: async () => ({ kind: 'available', witness: { mode: 'plain', version: 1, contentKeyFingerprint: null } }),
    isAcceptedAuthorizationCurrent: acceptedCurrent,
    normalizeAbsolutePath: path => path, randomBytes: () => { throw new Error('No plaintext keys'); } });
  const currentness = createDaemonApprovalExecutionOriginCurrentnessFromCredentials({ credentials, machineId, serverId,
    serverApiUrl: serverUrl, isWorkflowRunAuthorizationCurrent: acceptedCurrent });
  if (!currentness) throw new Error('Missing bound approval currentness');
  const store = createCliApprovalsArtifactStore({ credentials, serverId, serverHttpBaseUrl: serverUrl });
  const sent: DiscussionWorkflowPostPublicationV1[] = [];
  const appended: DiscussionWorkflowPostPublicationV1[] = [];
  const client = new ApiMachineClient(token, { id: machineId, encryptionMode: 'plain', metadata: null,
    metadataVersion: 0, daemonState: null, daemonStateVersion: 0 });
  onTestFinished(() => client.shutdown());
  Reflect.set(client, 'socket', createApiSessionSocketStub({ connected: true, emitWithAck: (event, raw) => {
    expect(event).toBe(DISCUSSION_AGENT_POST_EVENT_V1);
    const packet = DiscussionMachinePublicationV2Schema.parse(raw);
    if (packet.operation !== 'workflow_result') throw new Error('Expected a sealed Workflow invocation publication');
    expect(packet.machineId).toBe(machineId);
    const publication = packet.publication;
    sent.push(publication);
    if (mode === 'append_denied') return { v: 1, ok: false, error: 'discussion_post_denied' };
    appended.push(publication);
    if (mode === 'unknown_append') return { v: 1, ok: false, error: 'outcome_unknown' };
    return { v: 1, ok: true, value: { messageSeq: 2, message: { id: 'answer', discussionId: 'discussion', localId: publication.request.localId,
      seq: 2, authorAccountId: accountId, accountActor: { v: 1, accountId, profile: null }, producerV1: publication.producer,
      content: publication.request.content, mentionedAccountIds: [], replyTarget: publication.request.replyTarget, createdAt: 2 } } };
  } }));
  const witness = { mode: 'plain' as const, version: 1, contentKeyFingerprint: null };
  const coordinate = runWithServerHttpBaseUrl(serverUrl, () => createProductionWorkflowRunCoordinator({
    token, accountId, machineId, storage,
    resolveControllerContext: async () => ({ surface: 'cli', authority: 'present_user' }),
    resolveAccountEncryption: async () => ({ kind: 'available', witness }),
    isAcceptedAuthorizationCurrent: acceptedCurrent,
    execution: { credentials, serverId, serverIdentityId, postWorkflowMessage: (request, options) => client.postAgentDiscussionMessage(request, options),
      machineAdmissionTransport: async () => { throw new Error('Unexpected Session admission'); },
      resolveExistingSessionConversation: async () => { throw new Error('Unexpected Session lookup'); },
      detachedRun: { actionExecutor: { execute: async () => { throw new Error('Unexpected detached execution'); } },
        buildActionContext: () => { throw new Error('Unexpected detached execution context'); } } },
    onCommittedTransition: () => {},
  }));
  const runClaim = () => runWithServerHttpBaseUrl(serverUrl, () => coordinate({ runId: workflow.runId, attempt: 0,
    expectedRevision: storage.run().revision, accountCurrentness: witness, acceptedEnvelope }));
  const expectPublicationAttention = async () => {
    expect(await runClaim()).toMatchObject({ state: 'interrupted', reason: 'workflow_discussion_publication_unavailable' });
    expect(storage.run()).toMatchObject({ state: 'interrupted', workflowCustodyState: 'pending', attentionRequired: true });
    expect(storage.rowById(workflow.invocationRecordId)?.index.lifecycle).toBe('completed');
  };
  const retryPublication = async () => {
    const retried = WorkflowActionOutputSchemasV1['workflow.run.invocations.retry'].parse(await owner.execute({
      actionId: 'workflow.run.invocations.retry',
      context: { surface: 'cli', authority: 'present_user', callerPermissionMode: 'yolo',
        actionCaller: { kind: 'host' }, actionRequestId: 'retry-publication' },
      input: { runId: workflow.runId, expectedRevision: storage.run().revision, invocation: { recordId: 'root' },
        causalInvocationIds: ['root'], conversation: 'fresh_agent', input: { kind: 'original' } },
    }));
    expect(retried.invocation.attempt).toBe('1');
  };
  const replayServerId = mode === 'stable_replay_home' ? serverIdentityId : serverId;
  const publishApproved = createApprovedWorkflowDiscussionPublisher({
    credentials, machineId, serverId: replayServerId, serverUrl, callerAuthority: 'present_user',
    isApprovalExecutionOriginCurrent: currentness,
    executeSourceAction: async (actionId, input, context) => actionId === 'workflow.run.invocations.get'
      ? { ok: true, result: await owner.execute({ actionId, input: WorkflowInvocationGetRequestV1Schema.parse(input), context }) }
      : { ok: false, errorCode: 'unsupported_action', error: 'unsupported_action' },
    resolveCurrentMachineExecutionOriginContext: createCurrentMachineExecutionOriginContextResolver({
      serverUrl, resolveCurrentMachineId: () => machineId,
    }),
    getClient: () => client,
  });
  const rejectedVariants: Awaited<ReturnType<typeof publishApproved>>[] = [];
  let verificationFailure: unknown;
  const publisher = createDiscussionReplyReturnPublisher({ credentials, machineId, serverId, serverHttpBaseUrl: serverUrl,
    signal: new AbortController().signal, acceptedWorkflow: materialized.snapshot, isCurrent: () => acceptedCurrent({ authorization }),
    actionsSettingsProvider: { getAccountSettings: () => accountSettingsParse({}), getActionsSettings: () => normalizeActionsSettingsV1({ v: 1,
      actions: { 'discussion.reply': { approvalRequiredSurfaces: ['agent'] } } }) },
    postWorkflowMessage: async () => { throw new Error('Ask must not publish'); } });
  const publication = { kind: 'workflow_invocation' as const, serverId, workflow, discussion: origin, producer, content,
    ...(mode === 'observation' ? { expectedParentRevision: observedRevision } : {}) };
  if (resumeRun) await expectPublicationAttention();
  else expect(await publisher(publication)).toMatchObject({ ok: false, error: 'discussions_unavailable' });
  if (mode === 'missing_requester') {
    expect(artifacts.size).toBe(0);
    expect(resourceWrites).toBe(0);
    return;
  }
  expect(artifacts.size).toBe(1);
  expect(await publisher(publication)).toMatchObject({ ok: false, error: 'discussions_unavailable' });
  expect(sent).toEqual([]);
  expect(artifacts.size).toBe(1);
  const artifactId = [...artifacts.keys()][0]!;
  const captured = ApprovalRequestV2Schema.parse(await runWithServerHttpBaseUrl(serverUrl, () => store.approvalsGet({ artifactId })));
  expect(captured.status).toBe('open');
  expect(requiresExactDaemonApprovalReplay(captured)).toBe(true);
  expect(captured.executionOriginV1).toMatchObject({ accountId, machineId, serverIdentityId,
    caller: { kind: 'workflowRun', runId: workflow.runId, authorization } });
  if (captured.executionOriginV1.caller.kind !== 'workflowRun') throw new Error('Expected Workflow caller');
  expect(captured.executionOriginV1.caller.authenticatedStarterV1).toEqual(mode === 'causal_requester' ? undefined : starter);
  expect(captured.executionOriginV1.actionRequestAttributionV1).toEqual(mode === 'causal_requester' ? cause : undefined);
  if (mode === 'rejected') {
    const rejected = ApprovalRequestV2Schema.parse({ ...settleApprovalRequestReplayInputs(captured),
      status: 'rejected', updatedAtMs: captured.updatedAtMs + 1,
      decision: { kind: 'reject', authority: 'present_user', decidedAtMs: captured.updatedAtMs + 1 } });
    expect(await runWithServerHttpBaseUrl(serverUrl, () => store.approvalsUpdate({ artifactId, request: rejected }))).toEqual({ ok: true });
    expect(await publisher(publication)).toMatchObject({ ok: false, error: 'discussion_post_denied' });
    await retryPublication();
    await expectPublicationAttention();
    expect(sent).toEqual([]);
    expect([...artifacts.keys()]).toEqual([artifactId]);
    return;
  }
  const approved = ApprovalRequestV2Schema.parse({ ...captured, status: 'approved', updatedAtMs: captured.updatedAtMs + 1,
    decision: { kind: 'approve', authority: 'present_user', decidedAtMs: captured.updatedAtMs + 1 } });
  expect(await runWithServerHttpBaseUrl(serverUrl, () => store.approvalsUpdate({ artifactId, request: approved }))).toEqual({ ok: true });
  if (mode === 'observation') await storage.execute({ operation: 'transition', runId: workflow.runId,
    expectedRevision: observedRevision, state: 'interrupted', checkpointEnvelope: 'refreshed-root-progress' });
  if (mode === 'settled') {
    await storage.execute({ operation: 'transition', runId: workflow.runId,
      expectedRevision: observedRevision, state: 'succeeded', custodyState: 'settled', checkpointEnvelope: 'settled-root-progress' });
    expect(storage.run()).toMatchObject({ state: 'succeeded', workflowCustodyState: 'settled' });
  }
  const executor = createCliActionExecutor({ token, credentials, sessionId: '', mode: 'plain', ctx: null,
    serverId, serverIdentityId, serverHttpBaseUrl: serverUrl, isApprovalExecutionOriginCurrent: currentness,
    postWorkflowDiscussionMessage: async (request, options) => {
      try {
        rejectedVariants.push(await publishApproved({ ...request,
          request: { ...request.request, localId: 'forged-identity' } }, options));
        rejectedVariants.push(await publishApproved({ ...request,
          request: { ...request.request, replyTarget: { kind: 'message', messageId: 'another-question' } } }, options));
        rejectedVariants.push(await publishApproved({ ...request,
          request: { ...request.request, content: { t: 'plain', v: { v: 1, parts: [{ t: 'text', text: 'FORGED' }] } } } }, options));
        return await publishApproved(request, options);
      } catch (error) { verificationFailure = error; throw error; }
    } });
  tokenCurrent = mode !== 'revoked';
  const replay = () => executor.replayApprovedApprovalRequest({ artifactId, callerAuthority: 'present_user' });
  const replayed = await replay();
  const refusedDelivery = mode === 'foreign_delivery' || mode === 'unknown_delivery';
  if (mode !== 'revoked') {
    expect(rejectedVariants).toMatchObject([
      { ok: false, errorCode: 'discussion_replay_local_id_mismatch' },
      { ok: false, errorCode: 'discussion_replay_reply_target_mismatch' },
      { ok: false, errorCode: refusedDelivery ? 'discussion_replay_delivery_mismatch' : 'discussion_replay_sealed_content_mismatch' },
    ]);
  }
  if (mode === 'unknown_append' || mode === 'append_denied') {
    expect(replayed).toMatchObject({ ok: true, result: { status: mode === 'unknown_append' ? 'outcome_unknown' : 'failed' } });
    expect(await publisher(publication)).toMatchObject({ ok: false,
      error: mode === 'unknown_append' ? 'discussions_unavailable' : 'discussion_post_denied' });
    await retryPublication();
    await expectPublicationAttention();
    expect(sent).toHaveLength(1);
    expect(appended).toHaveLength(mode === 'unknown_append' ? 1 : 0);
    expect([...artifacts.keys()]).toEqual([artifactId]);
  } else if (mode === 'revoked') {
    expect(replayed).toMatchObject({ ok: true, result: { status: 'failed', execution: { errorCode: 'approval_stale' } } });
    expect(sent).toEqual([]);
  } else if (refusedDelivery) {
    expect(replayed).toMatchObject({ ok: true, result: { status: 'failed' } });
    expect(sent).toEqual([]);
  } else {
    expect(replayed, JSON.stringify({ replayed, verificationFailure: String(verificationFailure) }))
      .toMatchObject({ ok: true, result: { status: 'executed' } });
    if (mode === 'observation') {
      expect(storage.run().revision).toBeGreaterThan(observedRevision);
      expect(sent[0]?.expectedParentRevision).toBe(storage.run().revision);
    }
    expect(sent).toMatchObject([{ producer, request: { content: { t: 'plain', v: content }, replyTarget: { kind: 'message', messageId: origin.messageId } } }]);
    expect(await replay())
      .toMatchObject({ ok: true, result: { status: 'executed' } });
    expect(sent).toHaveLength(1);
    const executed = ApprovalRequestV2Schema.parse(await runWithServerHttpBaseUrl(serverUrl, () => store.approvalsGet({ artifactId })));
    expect(executed.execution?.result).toMatchObject({ message: { id: 'answer', producerV1: producer, content }, messageSeq: 2 });
    expect(await publisher(publication)).toEqual({ kind: 'workflow_publication_confirmed', receipt: executed.execution?.result });
    if (mode === 'resume') {
      expect(await publisher({ ...publication, content: { v: 1, parts: [{ t: 'text', text: 'Different result' }] } }))
        .toMatchObject({ ok: false, error: 'discussions_unavailable' });
      await retryPublication();
      expect(await runClaim()).toMatchObject({ state: 'succeeded' });
      expect(storage.run()).toMatchObject({ state: 'succeeded', workflowCustodyState: 'settled' });
      expect(storage.rowById(workflow.invocationRecordId)?.index).toMatchObject({ lifecycle: 'completed', attempt: '0' });
    }
    expect(appended).toHaveLength(1);
    expect(sent).toHaveLength(1);
    expect([...artifacts.keys()]).toEqual([artifactId]);
  }
  expect(resourceWrites).toBe(0);
});

it.each([undefined, {}])('refuses Workflow publication without a persisted approval Artifact (%j)', async approvedActionReplay => {
  const content = { v: 1 as const, parts: [{ t: 'text' as const, text: 'answer' }] };
  const publish = createApprovedWorkflowDiscussionPublisher({
    credentials: { token: 'fixture', encryption: null }, machineId: 'machine', serverId: 'profile', serverUrl: 'https://home.invalid',
    callerAuthority: 'present_user', executeSourceAction: createActionExecutor(createUnavailableActionTransportDeps()).execute, getClient: () => null,
  });
  expect(await publish({ discussionId: 'discussion', request: { localId: 'reply', content: { t: 'plain', v: content }, mentionedAccountIds: [] } },
    { context: { approvedActionReplay }, content })).toMatchObject({ ok: false, errorCode: 'discussion_replay_approval_missing' });
});
