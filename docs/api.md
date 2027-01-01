# API

This document covers the HTTP API surface and authentication flows. For WebSocket updates and event payloads, see `protocol.md`. For encryption boundaries and encoding details, see `encryption.md`.

## Method conventions
- **GET** is used for reads.
- **POST** is used for mutations or actions, even when the operation doesn't map cleanly to a single entity.
- **DELETE** is used when intent is unambiguous (e.g., removing a token or deleting a session/artifact).

We intentionally avoid the full REST verb palette because many operations span multiple entities or have non-CRUD semantics.

## Authentication
Most endpoints require `Authorization: Bearer <token>`.

Auth flows:
- `POST /v1/auth`
  - Body: `{ publicKey, challenge, signature }` (base64 strings)
  - Verifies signature using the provided public key.
  - Upserts account by public key and returns `{ success, token }`.

- `POST /v1/auth/request`
  - Body: `{ publicKey, supportsV2? }`
  - Creates or returns a terminal auth request.
  - Response: `{ state: "requested", expiresAt }` or `{ state: "authorized", token, response }`.
  - Development correction for #403: `expiresAt` is Unix time in milliseconds, computed from the persisted request creation time and effective server TTL. Repeating a pending request does not renew it. Older clients ignore this additive field; older servers omit it.
  - Current development CLIs cap pairing crypto validity by this deadline. `auth request --json` reports the effective `expiresAtMs` and `expiryNotice`; if the server omits expiry, `expiresAtMs` is `null` and the notice advises prompt approval and rerunning after failure. The nested `pairing.expiresAtMs` remains the crypto binding deadline, not a promise of server acceptance.

- `GET /v1/auth/request/status?publicKey=...`
  - Response: `{ status: "not_found" | "pending" | "authorized", supportsV2 }`.

- `POST /v1/auth/response`
  - Body: `{ response, publicKey }` (requires Bearer auth)
  - Approves a terminal auth request.

- `POST /v1/auth/account/request`
  - Body: `{ publicKey }`
  - Similar to terminal auth, but for account linking.

- `POST /v1/auth/account/response`
  - Body: `{ response, publicKey }` (requires Bearer auth)

- `POST /v1/auth/external/:provider/token-exchange`
  - Body: `{ accessToken }`: a JWT access token the caller obtained from the provider itself.
  - Off unless the provider's config has `tokenExchange.allowedClientIds` and keyless login is enabled for the provider.
  - The provider owns the token check (`OAuthFlowProvider.verifyExternalAccessToken`; OIDC: allowlisted client claim, then `/userinfo` with the token's subject claim as the expected `sub`). The route only signs in to an account already linked to that identity, refuses E2EE accounts (`409 restore-required`), and applies `enforceLoginEligibility`.
  - Response: `{ success, token }`.

## Endpoint catalog
### Sessions
- `GET /v1/sessions`
- `GET /v2/sessions/active?limit=...`
- `GET /v2/sessions?cursor=cursor_v1_<id>&limit=...&changedSince=...`
- `POST /v1/sessions` (create or load by `tag`)
  In 0.2 development, a dated Direct Session link sets initial activity from
  the source update time, capped at the server’s current time. If no source
  update time is supplied, activity starts at the current time. Creation uses
  the earlier of the source creation time and initial activity, or initial
  activity if the source creation time is missing. A dated replay returns the
  existing Session unchanged. An undated load records current activity for an
  inactive or archived Session and unarchives it if needed. An undated load of
  an active, unarchived Session returns it unchanged.
- `GET /v1/sessions/:sessionId/messages`
- `POST /v2/sessions/:sessionId/conditional-archive-stopped` (0.2 fork development)
  - Requires a bearer token with session `admin` access (`403` otherwise; missing
    sessions return `404`). Relays advertise
    `capabilities.session.conditionalArchiveIdle.protocolVersion: 2` in
    `GET /v1/features`. Protocol 1 used the retired `conditional-archive-idle` route.
  - Accepts JSON body `{ expectedSeq, expectedPendingVersion, expectedPublisherGeneration }`
    with non-negative integers. Use the generation from the confirmed conditional stop.
  - The transaction requires an inactive session (`active === false` and not
    observed active in the presence cache), matching publisher generation,
    matching `seq` with no transcript message above `expectedSeq`, matching
    `pendingVersion`, and no pending activation request or queued/blocked input.
    A replacement publisher invalidates the request even after it closes.
    Historically discarded pending rows do not block archival.
  - On mismatch, returns HTTP `409` with
    `{ error: "session-archive-precondition-failed", reason, seq, pendingCount, pendingBlockedCount, pendingVersion }`.
    The reason is `"seq_changed"`, `"active"`, `"pending_input_changed"`, or
    `"publisher_generation_changed"`. The request leaves archival state and input intact.
  - On success, returns HTTP `200` with
    `{ success: true, conditional: true, idle: true, archivedAt, expectedSeq, pendingVersion, publisherGeneration, wasActive: false, alreadyArchived }`.
    An already archived session that still matches the full fence returns
    `alreadyArchived: true` with its existing `archivedAt` so the caller can
    reconcile a lost receipt.
  - Run `happier session conditional-archive-stopped <id> --expected-seq <n> --expected-pending-version <n> --expected-publisher-generation <n> --json`.
    The CLI checks the advertised protocol before posting and returns
    `conditional_archive_idle_unsupported` on older relays. Harness startup-silence
    recovery uses the separate sequence-only `conditional-archive --expected-seq`
    command. Its integration into this fork is tracked in `hap-fmq`.
- `DELETE /v1/sessions/:sessionId`
- `GET /v1/sessions/:sessionId/conditional-delete/snapshot` (0.2 fork development)
  - Requires a bearer token for the session owner; missing or unowned sessions
    return `404`. Relays advertise support as
    `capabilities.session.conditionalDeleteTranscriptSnapshot.protocolVersion: 1`
    alongside `capabilities.session.conditionalDelete.protocolVersion: 1` in
    `GET /v1/features`.
  - Returns `{ snapshot }` from a single database transaction containing the
    session precondition fields (`sessionId`, `active`, `archivedAt`, `activeAt`,
    `updatedAt`, `seq`, `metadataVersion`, `agentStateVersion`, `pendingVersion`,
    `pendingCount`, `pendingBlockedCount`, `pendingOwnerCount`,
    `hasPendingActivationRequest`, `hasQueuedPendingMessages`) and transcript
    summary (`messageCount`, `messageMaxSeq`, `messageUpdatedAt`,
    `transcriptSnapshot`).
  - `transcriptSnapshot` is an opaque session-bound digest (`v1:<64 hex>`) over
    every stored message's identity, sequence, millisecond `updatedAt`, and
    private monotonic `rowRevision`, distinguishing two in-place revisions at
    the same stored millisecond without exposing `rowRevision`.
- `DELETE /v1/sessions/:sessionId/conditional-delete` (0.2 fork development)
  - Requires a bearer token for the session owner. Relays advertise v1 support
    as `capabilities.session.conditionalDelete.protocolVersion: 1` and
    transcript-snapshot support as
    `capabilities.session.conditionalDeleteTranscriptSnapshot.protocolVersion: 1`
    in `GET /v1/features`.
  - The required query fields `expectedArchivedAt`, `expectedActiveAt`,
    `expectedUpdatedAt`, `expectedSeq`, `expectedMetadataVersion`,
    `expectedAgentStateVersion`, and `expectedPendingVersion` match the session
    detail or snapshot response. `expectedMessageUpdatedAt` is the highest stored
    `updatedAt` observed across the transcript, or `0` for an empty transcript.
    Send each value as a decimal integer and express timestamps in Unix
    milliseconds.
  - Callers that need to distinguish in-place edits at the same stored
    millisecond, including callers deleting recently archived sessions, proceed
    only when `capabilities.session.conditionalDeleteTranscriptSnapshot.protocolVersion`
    is `1`. Fetch `GET /v1/sessions/:sessionId/conditional-delete/snapshot` and
    send its precondition values together with `expectedTranscriptSnapshot`
    (`v1:<64 hex>`). Skip deletion if the capability is missing or unsupported.
    An older or rolled-back v1 relay omits the capability, returns `404` for the
    snapshot endpoint, and rejects the snapshot query field with `400`.
    Existing Harness v1 callers that enforce a seven-day quiet window may
    continue sending the eight v1 fields.
  - The transaction requires an archived, inactive session with no queued or
    unresolved pending input. It rejects messages above the expected sequence
    or message timestamp bound, and when `expectedTranscriptSnapshot` is supplied
    it atomically verifies the exact transcript revision digest before and during
    deletion so any same-millisecond in-place `rowRevision` change aborts.
  - Success returns HTTP `200` with `{ success: true, conditional: true }`.
    Invalid or malformed query fields return `400`. A missing or unowned session
    returns `404`. A failed precondition returns `409` with code
    `session-delete-precondition-failed` and preserves the session.
    Clients must use the conditional path for retention requests, including
    after a relay rollback.
- `POST /v2/sessions/:sessionId/conditional-archive` (0.2 fork development)
  - Requires a bearer token with `admin` access to the session. Relays advertise
    support as `capabilities.session.conditionalArchive.protocolVersion: 1` in
    `GET /v1/features`.
  - Body: `{ expectedSeq, allowActive? }`, where `expectedSeq` is a non-negative
    integer matching the authoritative session `seq` (as returned by
    `GET /v2/sessions/:sessionId` / `happier session status --json`), and
    `allowActive` (boolean, default `false`) permits atomically deactivating and
    archiving an active session in one transaction.
  - Inside the transaction, the relay verifies that `session.seq === expectedSeq`
    and no `SessionMessage` row exists with `seq > expectedSeq`. When
    `allowActive: true` retires an active session, the same commit sets
    `archivedAt`, marks `active = false`, increments `publisherGeneration`, clears
    `publisherGenerationLastActiveAt` to `null`, resets runtime activity
    projection to `unknown`, and fences subsequent publisher writes.
  - Success returns HTTP `200` with
    `{ success: true, conditional: true, archivedAt, wasActive, alreadyArchived }`.
    Repeating the request with the same `expectedSeq` against an already-archived,
    inactive session is idempotent (`alreadyArchived: true, wasActive: false`).
    Insufficient access returns `403`. A missing session returns `404`. A sequence
    mismatch returns `409` with
    `{ error: "session-archive-precondition-failed", seq }` and preserves the
    session. An active session with `allowActive` omitted or `false` returns `409`
    with `{ error: "session-active" }`.
  - After committing the server-side archive fence, callers can still forward an
    explicit machine `stop-session` RPC to the owning daemon for an
    already-archived, inactive session (including on idempotent retry) without
    mutating the archived row.
- `POST /v2/sessions/:sessionId/conditional-stop` (0.2 fork development)
  - Requires a bearer token with `admin` access to the session (missing or
    unauthorized sessions return `403`). Relays advertise fenced support as
    `capabilities.session.conditionalStop.protocolVersion: 2` in
    `GET /v1/features`. Session detail and list responses expose the additive
    `publisherGeneration` integer alongside `seq` and `pendingVersion`.
  - The strict JSON body is `{ expectedSeq, expectedPendingVersion?, expectedPublisherGeneration? }`.
    Values are non-negative integers. `expectedPublisherGeneration` must be a
    safe integer. Invalid values or unknown body keys return `400`.
    The POST requires the `X-Happier-Conditional-Stop-Protocol: 2` header.
    For a valid body with a missing or unsupported protocol header, the relay
    returns HTTP `501` with `{ error: "conditional_stop_unsupported" }` before
    deactivating the session. This also protects a relay upgraded after the CLI's
    capability check.
  - Atomically checks inside one database transaction that the session is
    unarchived, `seq === expectedSeq` with no `SessionMessage` above
    `expectedSeq`, no queued pending messages or unresolved pending counts
    (`pendingCount`, `pendingBlockedCount`, `pendingOwnerCount`,
    `pendingActivationRequestId`; historical `discarded` rows do not block),
    and that any supplied `expectedPendingVersion` and
    `expectedPublisherGeneration` still match.
  - When active and all preconditions match, the transaction sets
    `active: false` and clears `publisherGenerationLastActiveAt`. This closes
    the current publisher binding and preserves `publisherGeneration` so the
    same snapshot can be retried. The route clears the runtime activity
    projection, emits session updates, and returns HTTP `200` with
    `{ success: true, conditional: true, seq, pendingVersion, publisherGeneration, wasActive, alreadyInactive }`.
    A matching already-inactive session returns `200` with
    `wasActive: false, alreadyInactive: true`.
  - A failed precondition returns HTTP `409` with
    `error: "session-stop-precondition-failed"`, `reason` in
    `seq_changed | pending_input_changed | publisher_generation_changed | archived`,
    and current session state (`seq`, `pendingCount`, `pendingBlockedCount`,
    `pendingVersion`, `publisherGeneration`, and optional `archivedAt`),
    preserving the active session and any queued work.
  - The CLI `happier session conditional-stop <id> --expected-seq <n> [--expected-pending-version <n>] [--expected-publisher-generation <n>] [--json]`
    checks `/v1/features` before posting to the endpoint. A relay without
    `capabilities.session.conditionalStop.protocolVersion >= 2` yields
    `conditional_stop_unsupported` without a stop POST or daemon call. Use a v2
    CLI that sends the protocol header with a relay that requires it. On HTTP
    `501`, the CLI reports `conditional_stop_unsupported` and skips the daemon
    call. An explicit `happier session stop` uses its own command path.
  - When a session publisher registers with the relay, the server emits the
    `session-publisher-binding` event with `{ sessionId, publisherGeneration }`
    to the owning runner socket. Before connecting, the runner invalidates its
    previous local binding. Only the current connection can attest its
    generation in the local record. The owning daemon validates that record
    against the tracked Session, runner PID, and process instance.
  - After the relay commits `conditional-stop`, the CLI fences the owning-runner
    stop on the admitted `publisherGeneration` via machine RPC
    `stop-session.fenced.v1` (with `expectedPublisherGeneration` carried in both
    the RPC payload and `SESSION_WRITE` authorization context) or local daemon
    `POST /stop-session-fenced`. Both the relay RPC gate and the owning daemon
    fail closed if `publisherGeneration` advanced (`publisher_generation_mismatch`,
    surfaced by `conditional-stop` as `session_stop_precondition_failed` /
    `publisher_generation_changed`), if the tracked runner has not attested its
    generation (`publisher_generation_unattested`), or if the target daemon does
    not support fenced stops (`target_daemon_unavailable`). Local publisher
    changes and the daemon's physical signal, force escalation, and exact
    terminal disposition share a lock. A reconnect with a pending attestation
    already invalidates the earlier stop. Fenced requests leave an ambiguous
    response unconfirmed and retry through the owning daemon.

Development CLI display-only notices (`session send --kind notice`, also spelled
`--no-deliver`) reuse the existing committed-message endpoint and informational
Session event envelope (`role: 'agent'`, `content.type: 'event'`,
`data.type: 'message'`). `--from` prefixes the informational prose; it grants no
sender authority. Notice sends resolve the existing Session storage mode and
seal E2EE content with its canonical encryption helper. They never enter Pending
input admission, wake or resume a runtime, or inject context on the next turn.
No new relay route or event discriminator is introduced. Explicit local IDs use
the existing commit identity/reconciliation contract, including byte-stable E2EE
retries. Other 0.2 Action surfaces reject notice intent rather than silently
submitting it as user input.

In development, the initial `GET /v2/sessions` request also accepts
`requiredSessionIds`, a URL-encoded JSON array of session IDs. Accessible requested
rows, including archived rows, join the existing pinned, attention, active and
ordinary page families without changing `nextCursor` or `hasNext`. Each session
appears once; the existing families retain their precedence. Cursor continuation
pages remain ordinary pagination.

For additional ID chunks, `requiredOnly=true` returns only accessible requested
rows, with `nextCursor: null` and `hasNext: false`. It skips the ordinary page and
the pinned, attention and active families, and ignores a supplied cursor.
Missing rows do not distinguish missing sessions from denied access and are never
deletion evidence. Clients verify returned IDs and retain exact-read fallback for
older servers that ignore these optional parameters. Explicit HTTP failures
stay failed, except that a recognized missing legacy detail route can use the
existing list scan.

The development UI retires a stale local Session through its existing deletion
cleanup when an exact read returns authoritative `not_found`. Authentication,
unrecognized 404s, legacy compatibility-list misses and transient read failures
retain local state. Explicit Delete treats a successful DELETE or the recognized
authenticated `Session not found or not owned by user` 404 response as idempotent
local retirement. A settled Delete only retires the issuing Account's projection;
a replacement Account on the same Home retains its local state.
In 0.2, Stop-and-delete still requires inactivity before deleting an existing
Session; a failed Stop can finish without DELETE only when the canonical exact
read proves the Session is already absent.

### Machines
- `POST /v1/machines` (create or load by id)
- `GET /v1/machines`
- `GET /v1/machines/:id`

### Artifacts
- `GET /v1/artifacts`
- `GET /v1/artifacts/:id`
- `POST /v1/artifacts`
- `POST /v1/artifacts/:id` (versioned update)
- `DELETE /v1/artifacts/:id`

### Access keys
- `GET /v1/access-keys/:sessionId/:machineId`
- `POST /v1/access-keys/:sessionId/:machineId`
- `PUT /v1/access-keys/:sessionId/:machineId`

### Key-value store
- `GET /v1/kv/:key`
- `GET /v1/kv?prefix=...&limit=...`
- `POST /v1/kv/bulk`
- `POST /v1/kv` (batch mutate)

### Account and usage
- `GET /v1/account/profile`
- `GET /v1/account/settings`
- `POST /v1/account/settings`
- `POST /v1/usage/query`

Provider Account Usage in development also uses
`/v3/connect/provider-account-usage/:recordId`. Plain writes keep the strict
base snapshot in `content.v` and optional supplemental facts in `metadata`.
`metadata.recoveryCreditDetails` is admitted only with the canonical
`connectedServices.quotaRecoveryCreditDetails` feature enabled. Clients require
an explicit server-enabled bit before sending it; older servers still receive
the supported base usage and recovery-credit shape. Encrypted records carry
account-sealed details beside the base ciphertext instead of readable metadata.
See [quota recovery compatibility](compatibility.md#quota-recovery-details-02-development)
and [encryption](encryption.md) for the owning wire and privacy boundaries.

### Push tokens
- `POST /v1/push-tokens`
- `DELETE /v1/push-tokens/:token`
- `GET /v1/push-tokens`

### Connect (OAuth providers + vendor tokens)
- `GET /v1/auth/external/:provider/params`
- `POST /v1/auth/external/:provider/finalize`
- `POST /v1/auth/external/:provider/token-exchange`
- `DELETE /v1/auth/external/:provider/pending/:pending`
- `GET /v1/connect/external/:provider/params`
- `POST /v1/connect/external/:provider/finalize`
- `DELETE /v1/connect/external/:provider/pending/:pending`
- `DELETE /v1/connect/external/:provider`
- `GET /v1/oauth/:provider/callback`
- `POST /v1/connect/:vendor/register` (`vendor` in `openai | anthropic | gemini`)
- `GET /v1/connect/:vendor/token`
- `DELETE /v1/connect/:vendor`
- `GET /v1/connect/tokens`

### Users, friends, feed
- `GET /v1/user/:id`
- `GET /v1/user/search?query=...`
- `POST /v1/friends/add`
- `POST /v1/friends/remove`
- `GET /v1/friends`
- `GET /v1/feed`

### Version and voice
- `GET /v1/version` returns `ok: true`, the server package `version`, and optional `source_sha` when present in release metadata.
- `POST /v1/version`
- `POST /v1/voice/token`

### Dev-only
- `POST /logs-combined-from-cli-and-mobile-for-simple-ai-debugging` (only if enabled)

## Implementation references
- API routes: `apps/server/sources/app/api/routes`
- Auth module: `apps/server/sources/app/auth/auth.ts`
