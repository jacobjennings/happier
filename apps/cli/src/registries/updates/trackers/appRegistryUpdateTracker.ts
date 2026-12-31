import {
    checkRegistryUpstreamV1, RegistryFetchErrorV1,
    type RegistryAppUpdateDemandV1, type RegistryFetchContextV1, type RegistrySourceDescriptorV1,
    type RegistryUpdateCheckResultV1,
} from '@happier-dev/protocol/registries';
import type { DeploymentEnvironmentContentV1 } from '@happier-dev/deployment-protocol';
import type { DeploymentEnvironmentHeaderV1 } from '@happier-dev/protocol/deployments/deploymentActionsV1';

export type RegistryAppUpdateEnvironmentV1 = Readonly<{
    environment: Pick<DeploymentEnvironmentHeaderV1, 'id' | 'revision'>;
    content: { template?: Pick<NonNullable<DeploymentEnvironmentContentV1['template']>, 'templateRef'> };
}>;

/** Read only the requested Environment pins. The Environment owner remains their sole writer. */
export async function checkAppRegistryUpdates(input: Readonly<{
    environments: readonly RegistryAppUpdateDemandV1[];
    keys?: readonly string[];
    readEnvironment?: (demand: RegistryAppUpdateDemandV1) => Promise<RegistryAppUpdateEnvironmentV1>;
    ctx: RegistryFetchContextV1;
    readSources: () => Promise<readonly RegistrySourceDescriptorV1[]>;
}>): Promise<RegistryUpdateCheckResultV1> {
    const { readEnvironment } = input;
    const demand = new Map<string, number>();
    const keys = input.keys ? new Set(input.keys) : null;
    for (const { environmentId, expectedRevision } of input.environments) {
        if (keys && !keys.has(environmentId)) continue;
        if (demand.has(environmentId) && demand.get(environmentId) !== expectedRevision) {
            throw new RegistryFetchErrorV1({ state: 'invalid_source' });
        }
        demand.set(environmentId, expectedRevision);
    }
    input.ctx.signal?.throwIfAborted();
    if (demand.size === 0) return { checkedAt: Date.now(), results: [] };
    if (!readEnvironment) throw new RegistryFetchErrorV1({ state: 'needs_machine' });

    const selected = await Promise.all([...demand].map(async ([key, revision]) => {
        const { environment, content } = await readEnvironment({ environmentId: key, expectedRevision: revision });
        input.ctx.signal?.throwIfAborted();
        const pin = content.template?.templateRef;
        return environment.id === key && environment.revision === revision && pin?.ref.kind === 'packageContent'
            ? { key, provenance: { sourceId: pin.sourceId, itemId: pin.itemId, format: 'happier-catalog' as const, ref: pin.ref } }
            : null;
    }));
    const items = selected.filter(item => item !== null);
    const latest = items.length > 0 ? await checkRegistryUpstreamV1(input.ctx, { sources: await input.readSources(), items }) : null;
    return { checkedAt: Date.now(), results: [...demand.keys()].map(key => ({
        kind: 'app', key, upstream: latest?.get(key) ?? { state: 'unchecked', reason: { state: 'invalid_source' } },
    })) };
}
