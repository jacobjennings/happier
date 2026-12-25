# ACP agent capability source map

This page is an internal map to the owners of shared ACP agent behavior. It is
not a second capability matrix. The generated
[`/agents/capabilities`](../apps/docs/content/docs/agents/capabilities.mdx)
reference is the current agent-by-agent projection; agent pages under
`apps/docs/content/docs/agents/` own setup instructions and user-facing limits.

Do not add agent rows here. A row-by-row copy of runtime facts drifts as soon as
an agent moves onto the shared ACP path.

## Canonical owners

| Concern | Canonical source |
| --- | --- |
| Agent IDs, resume declarations, session-listing declarations, tool delivery and support | `packages/agents/src/manifest.ts` |
| Built-in ACP commands, static capability policy, MCP descriptor handling, and transport profiles | `packages/agents/src/acp.ts` |
| Auth status commands and background-check policy | `packages/agents/src/auth.ts` |
| Login launch actions | `packages/agents/src/localCli.ts` |
| Binary resolution and install policy | `packages/agents/src/providers/providerCliRuntime.ts` |
| Generic ACP catalog entry and runtime construction | `apps/cli/src/agent/acp/catalog/createCatalogDefinedAcpEntry.ts`, `apps/cli/src/agent/acp/catalog/createCatalogDefinedAcpBackend.ts`, `apps/cli/src/agent/acp/catalog/runCatalogDefinedAcpAgent.ts` |
| Negotiated ACP runtime capabilities | `apps/cli/src/agent/acp/AcpBackend.ts` |
| Resume-only ACP `session/list` projection | `apps/cli/src/backends/directSessions/acpSessionListProviderOps.ts` |
| Execution-run availability | `apps/cli/src/agent/executionRuns/registry/executionRunBackendRegistry.ts` |
| UI catalog composition and ACP-list browse option | `apps/ui/sources/agents/registry/registryCore.ts`, `apps/ui/sources/agents/registry/registryUiBehavior.ts` |
| Published agent capability reference | `apps/docs/scripts/generateAgentReference.mjs` |

## Reading session capabilities

Static declarations decide which product surface Happier offers. The live ACP
handshake is the runtime authority before Happier dispatches an optional method.
Both facts matter: a declaration alone does not prove that the installed agent
negotiates the method.

The shared ACP `session/list` source is intentionally resume-only. It turns an
ACP-listed ID into a new Happier-controlled resume. It does not assert that ACP
and an interactive CLI share session identity, nor does it provide live
takeover, writer safety, transcript following or import, or terminal attachment.

`sessionStorage.direct` is a storage-mode declaration, not proof of session
listing or any of those stronger external-session behaviors.

## Missing Antigravity native sessions

In fork development source, an exact missing native session can surface as
`provider_native_session_not_found` in the existing `provider_session_error`
category. The Antigravity ACP adapter identifies the live-session rejection that
occurs before the prompt is processed. The ACP runtime then tries to reload the
saved native session on the same provider route. Prompt output or cancellation
ends automatic replay.

If native storage also reports the requested session missing, the runtime can
open a fresh native session within the same Happier session. It needs readable
prior context and a verified transcript boundary when a prompt is already
queued. Strict native returns still require the original native session. During
an in-flight turn, the runtime saves the same-session `replaySeedV1` before
publishing the fresh native session ID. It retires the seed after confirmed prompt
acceptance. If the CLI exits before acceptance, the reporting context is
available to the next eligible prompt on restart. If seed persistence or fresh
identity publication fails during in-turn recovery, the runtime fails closed
without publishing an unseeded identity and returns the session lifecycle to a
recoverable state so a later explicit prompt can continue on the same Happier
session and route without a CLI restart. Accepted or uncertain deliveries are
ineligible for automatic replay.

## Reading tool support

`tools.support` records whether the integration is supported, experimental, or
unsupported. `tools.delivery` records how Happier supplies those tools. For
ACP agents, `native_mcp` is paired with the `mcpServers` handling in
`packages/agents/src/acp.ts`; neither field should be restated in an
agent-specific matrix.

## Validation

When these owners change, update their owner-level tests and run the generated
documentation checks. The published projection is regenerated with:

```bash
yarn --cwd apps/docs generate:reference
```

Then verify it with `yarn --cwd apps/docs check:content`. Authenticated provider
behavior remains unverified until the relevant live recipe runs; a declaration
or generated row is not live evidence.
