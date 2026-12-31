import type { RegistryContentRefV1, RegistryProvenanceV1 } from './registryItemsV1.js';
import { RegistryFetchErrorV1 } from './registryListV1.js';
import { resolveLegacyRegistrySourceRefV1, type RegistrySourceDescriptorV1 } from './registrySourcesV1.js';
import type { RegistryFetchContextV1, RegistryFormatAdapterV1, RegistryHttpV1 } from './formats/registryFormatAdapterV1.js';
import { REGISTRY_FORMAT_ADAPTERS_V1 } from './formats/index.js';
import { compareRegistryContentRefV1, type RegistryUpstreamCheckV1 } from './registryUpstreamV1.js';
import { readRegistryPackageAppCatalogV1 } from './registryPackageContentV1.js';
import { latestHappierAppCatalogRefsV1 } from './formats/happierAppCatalog.js';
export * from './registryUpstreamV1.js';

type RegistryPackageUpdatePinV1 = Pick<RegistryProvenanceV1, 'sourceId' | 'format' | 'itemId'> & Readonly<{
  ref: Extract<RegistryContentRefV1, { kind: 'packageContent' }>;
}>;

export async function checkRegistryUpstreamV1(ctx: RegistryFetchContextV1, input: Readonly<{
  sources: readonly RegistrySourceDescriptorV1[];
  items: readonly Readonly<{ key: string; provenance: RegistryProvenanceV1 | RegistryPackageUpdatePinV1 }>[];
}>): Promise<ReadonlyMap<string, RegistryUpstreamCheckV1>> {
  ctx.signal?.throwIfAborted();
  const result = new Map<string, RegistryUpstreamCheckV1>();
  const groups = new Map<RegistrySourceDescriptorV1, typeof input.items[number][]>();
  for (const item of input.items) {
    const source = input.sources.find(source => source.id === resolveLegacyRegistrySourceRefV1(item.provenance.sourceId));
    const matchesSource = source?.enabled && source.format === item.provenance.format && ('packageContent' in source
      ? item.provenance.ref.kind === 'packageContent' && item.provenance.ref.pluginId === source.packageContent.pluginId
        && item.provenance.ref.path === source.packageContent.path
      : 'sourceUrl' in item.provenance && source.url === item.provenance.sourceUrl);
    if (!matchesSource) {
      result.set(item.key, { state: 'unchecked', reason: { state: 'invalid_source' } });
      continue;
    }
    const group = groups.get(source) ?? [];
    group.push(item); groups.set(source, group);
  }
  // Classify rejection at the HTTP boundary, not TypeErrors in format/domain code.
  const transport = async <T>(read: () => Promise<T>): Promise<T> => {
    try { ctx.signal?.throwIfAborted(); return await read(); }
    catch (error) {
      ctx.signal?.throwIfAborted();
      if (error instanceof TypeError) throw new RegistryFetchErrorV1({ state: 'unreachable' });
      throw error;
    }
  };
  const http: RegistryHttpV1 = {
    getJson: (...args) => transport(() => ctx.http.getJson(...args)),
    getText: (...args) => transport(() => ctx.http.getText(...args)),
    getBytes: (...args) => transport(() => ctx.http.getBytes(...args)),
  };
  await Promise.all([...groups].map(async ([source, items]) => {
    try {
      let latest: ReadonlyMap<string, import('./registryItemsV1.js').RegistryContentRefV1 | 'removed'>;
      if ('packageContent' in source) {
        const { catalog, fetchedAt } = await readRegistryPackageAppCatalogV1({ ...ctx, http }, source);
        latest = latestHappierAppCatalogRefsV1({ sourceId: source.id, catalog, fetchedAt, packageContent: source.packageContent, itemIds: items.map(item => item.provenance.itemId) });
      } else {
        const adapter: RegistryFormatAdapterV1 | undefined = (REGISTRY_FORMAT_ADAPTERS_V1 as Partial<Record<string, RegistryFormatAdapterV1>>)[source.format];
        if (!adapter) throw new RegistryFetchErrorV1({ state: 'newer_format', found: source.format });
        const remote = items.flatMap(({ provenance }) => 'sourceUrl' in provenance ? [provenance] : []);
        latest = await adapter.latest({ ...ctx, http }, remote, { source });
      }
      ctx.signal?.throwIfAborted();
      for (const { key, provenance } of items) {
        const ref = latest.get(provenance.itemId);
        result.set(key, ref === undefined ? { state: 'unchecked', reason: { state: 'invalid_source' } }
          : { state: compareRegistryContentRefV1(provenance.ref, ref), ...(ref !== 'removed' ? { latest: ref } : {}) });
      }
    } catch (error) {
      ctx.signal?.throwIfAborted();
      if (!(error instanceof RegistryFetchErrorV1)) throw error;
      for (const item of items) result.set(item.key, { state: 'unchecked', reason: error.status });
    }
  }));
  ctx.signal?.throwIfAborted();
  return result;
}
