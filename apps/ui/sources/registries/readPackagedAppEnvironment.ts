import {
    DeploymentEnvironmentGetResultV1Schema,
    DeploymentIdentifierV1Schema,
} from '@happier-dev/protocol/deployments/deploymentActionsV1';
import { readDeploymentEnvironmentArtifactV1 } from '@happier-dev/deployment-protocol';
import { captureLazyActionAccountContext, withActionAccountRequestSignal } from '@/sync/ops/actions/actionAccountContext';
import type { ServerAccountScope } from '@/sync/domains/scope/serverAccountScope';

/** Open one saved Environment through its Home and the Account's existing Artifact reader. */
export async function readPackagedAppEnvironment(scope: ServerAccountScope, environmentId: string, signal: AbortSignal) {
    const id = DeploymentIdentifierV1Schema.safeParse(environmentId);
    if (!id.success) return { ok: false, error: 'deployment_invalid' } as const;

    const account = await captureLazyActionAccountContext(scope.serverId, signal);
    try {
        if (account.accountId !== scope.accountId) return { ok: false, error: 'action_account_scope_changed' } as const;
        const query = new URLSearchParams({ serverId: account.serverIdentityId ?? account.serverId });
        const result = await withActionAccountRequestSignal(account, signal, async requestSignal => {
            const response = await account.request(`/v1/deployments/environments/${encodeURIComponent(id.data)}?${query}`, { signal: requestSignal });
            return DeploymentEnvironmentGetResultV1Schema.safeParse(await response.json());
        });
        account.assertCurrent();
        if (!result.success) return { ok: false, error: 'deployment_unavailable' } as const;
        if (!result.data.ok) return result.data;
        const { environment } = result.data;
        if (environment.id !== id.data || !environment.capabilities.read) return { ok: false, error: 'deployment_unavailable' } as const;

        const artifact = await account.readArtifactContent(environment.contentArtifactId, { fresh: true, signal });
        const opened = readDeploymentEnvironmentArtifactV1(environment, artifact);
        account.assertCurrent();
        if (!opened.ok) return opened;
        const pin = opened.content.template?.templateRef;
        if (pin?.ref.kind !== 'packageContent') return { ok: false, error: 'no_packaged_app' } as const;
        return { ok: true, name: opened.content.name, itemId: pin.itemId, sourceId: pin.sourceId, ref: pin.ref,
            demand: { environmentId: environment.id, expectedRevision: environment.revision } } as const;
    } finally {
        account.dispose();
    }
}

export type PackagedAppEnvironment = Extract<Awaited<ReturnType<typeof readPackagedAppEnvironment>>, { ok: true }>;
