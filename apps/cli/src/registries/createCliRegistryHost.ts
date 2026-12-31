import { readFile, stat } from 'node:fs/promises';
import { resolveContainedPluginResourcePath } from '@/plugins/projection/resources/package/resolve';
import { createRegistryHostV1,listRegistrySourcesV1,createPluginRegistrySourceDescriptorV1,RegistryFetchErrorV1,type RegistrySourceDescriptorV1, type RegistryPackagedSourceDescriptorV1, type RegistryHostDepsV1 } from '@happier-dev/protocol/registries';
import { readPromptLibraryCatalogRecordV1,updatePromptLibraryRegistrySourcesV1,type PromptLibraryStackActionPortV1 } from '@happier-dev/protocol/prompts/library/promptLibraryCatalogV1';
import { createCliPromptLibraryStore } from '@/settings/prompts/promptLibraryStore';
import { getActiveAccountSettingsSnapshot } from '@/settings/accountSettings/activeAccountSettingsSnapshot';
import type { StoredCredentials } from '@/persistence';
import { createRegistryHttpV1 } from './registryHttp';
import { createRegistryGitProtocolV1 } from './gitProtocol';
import { warmActiveAccountSettingsSnapshotBestEffort } from '@/settings/accountSettings/warmActiveAccountSettingsSnapshot';
import { logger } from '@/ui/logger';
import { resolveAccountSettingsScopeKey } from '@/settings/accountSettings/accountSettingsScopeKey';
import { resolveMergedContributionRegistry } from '@/plugins/projection/registry/createResolvedContributionRegistry';
import { createSavedSecretMaterializerFromSnapshotV1 } from '@/settings/secrets/savedSecretCatalog';
import { readSavedSecretCatalogForOperation, SavedSecretOperationAdmissionError } from "@/settings/secrets/savedSecretCatalogRead";
import { type SavedSecretOperationContextV1 } from "@/settings/secrets/savedSecretOperationContext";
import { resolveValueRefPlaintext } from '@/settings/valueRefs/resolveValueRefPlaintext';
import { runWithServerHttpBaseUrl } from '@/api/client/serverHttpBaseUrl';
import type { SocketRpcMachineAdmissionContextV1 } from '@happier-dev/protocol/socketRpc';

/** One Account snapshot source projection, shared by daemon fetch and later marketplace exact review. */
async function readCliRegistrySourcesV1(input: Readonly<{
  port?: PromptLibraryStackActionPortV1;
  signal?: AbortSignal;
  packageRoots: WeakMap<RegistryPackagedSourceDescriptorV1['packageContent'], string>;
}>):Promise<readonly RegistrySourceDescriptorV1[]> {
  input.signal?.throwIfAborted();
  const snapshot=input.port?await input.port.readCatalog(input.signal,'registry-sources'):null;
  const active=input.port?null:getActiveAccountSettingsSnapshot();
  const read=readPromptLibraryCatalogRecordV1(snapshot?{...snapshot,key:'registry-sources'}:{catalog:active?.promptLibraryCatalog??{status:'loading'},rawSettings:active?.rawSettings,key:'registry-sources'});
  if(read.status!=='ready'||read.record.key!=='registry-sources')throw new RegistryFetchErrorV1({state:'unreachable'});
  const registry=await resolveMergedContributionRegistry();
  input.signal?.throwIfAborted();input.port?.assertCurrent();
  const pluginSources = (registry.registrySources ?? []).flatMap(entry => {
    const { pluginId, pluginVersion, definition, pluginRootPath } = entry;
    if ('packageContent' in definition && !pluginVersion) return [];
    const source = createPluginRegistrySourceDescriptorV1({ pluginId, definition, suppliers: [],
      packageIdentity: pluginVersion ? { pluginVersion,
        occurrenceId: registry.materializationIdsByPluginId?.[pluginId] ?? pluginVersion } : undefined });
    if ('packageContent' in source) input.packageRoots.set(source.packageContent, pluginRootPath);
    return [source];
  });
  return listRegistrySourcesV1({ record: read.record.value, pluginSources });
}
export function createCliRegistryHostV1(input:Readonly<{credentials?:StoredCredentials;port?:PromptLibraryStackActionPortV1;signal?:AbortSignal;
  operationContext?:SavedSecretOperationContextV1;machineAdmission?:SocketRpcMachineAdmissionContextV1;
  updates?: RegistryHostDepsV1['updates']}>={}) {
  const operation=input.operationContext;
  const credentials=operation?.credentials??input.credentials;
  const scopeKey=credentials?(operation?runWithServerHttpBaseUrl(operation.serverHttpBaseUrl,()=>resolveAccountSettingsScopeKey(credentials))
    :resolveAccountSettingsScopeKey(credentials)):null;
  let port=input.port;
  const resolvePort=async()=>{
    if(operation&&(!await operation.isCurrent()||operation.readSnapshot()?.scopeKey!==scopeKey
      ||input.credentials&&input.credentials.token!==operation.credentials.token))throw new RegistryFetchErrorV1({state:'auth_failed'});
    if(port||!credentials)return port;
    if(!operation&&getActiveAccountSettingsSnapshot()?.scopeKey!==scopeKey
      &&!await warmActiveAccountSettingsSnapshotBestEffort({credentials,logger}))throw new RegistryFetchErrorV1({state:'unreachable'});
    const store=createCliPromptLibraryStore({credentials,signal:input.signal,operationContext:operation});
    port={serverId:'',assertCurrent:store.assertCurrent,readCatalog:store.readCatalog,writeRecord:store.writeRecord};
    return port;
  };
  // This identity follows the admitted descriptor through source enablement
  // and batching. Its path authority is never serialized or supplied by RPC.
  const packageRoots = new WeakMap<RegistryPackagedSourceDescriptorV1['packageContent'], string>();
  const readSources=async()=>readCliRegistrySourcesV1({port:await resolvePort(),signal:input.signal,packageRoots});
  const packageContent: NonNullable<RegistryHostDepsV1['packageContent']> = {
    async read(source) {
      const pluginRootPath = packageRoots.get(source.packageContent);
      if (!pluginRootPath) throw new RegistryFetchErrorV1({ state: 'invalid_source' });
      input.signal?.throwIfAborted();
      const file = await resolveContainedPluginResourcePath({ pluginRootPath, resourcePath: source.packageContent.path });
      input.signal?.throwIfAborted();
      if (!file) throw new RegistryFetchErrorV1({ state: 'invalid_source' });
      const info = await stat(file.absolutePath).catch(() => null);
      input.signal?.throwIfAborted();
      if (!info?.isFile()) throw new RegistryFetchErrorV1({ state: 'invalid_source' });
      try {
        const text = await readFile(file.absolutePath, { encoding: 'utf8', signal: input.signal });
        return { text, fetchedAt: Date.now() };
      } catch {
        input.signal?.throwIfAborted();
        throw new RegistryFetchErrorV1({ state: 'unreachable' });
      }
    },
  };
  const resolveToken=async(source:import('@happier-dev/protocol/registries').RegistrySourceV1)=>{
    const reference=source.token?.secretRef;if(!reference)return null;
    // A shared Machine grant reaches public registries, not the custodian's
    // private Account credential. Only authenticated ingress supplies this fact.
    if(input.machineAdmission&&input.machineAdmission.actorAccountId!==input.machineAdmission.custodianAccountId)
      throw new RegistryFetchErrorV1({state:'auth_failed'});
    let snapshot=operation?operation.readSnapshot():getActiveAccountSettingsSnapshot();
    const expectedScopeKey=scopeKey??snapshot?.scopeKey;if(!expectedScopeKey)return null;
    if(credentials)await resolvePort();
    // Default daemon ingress uses the incumbent persisted-credential reader in
    // this same operation owner; a hydrated snapshot is not authorization.
    try{snapshot=await readSavedSecretCatalogForOperation({expectedScopeKey,
      references:[{ref:reference}],signal:input.signal,operationContext:operation});}
    catch(error){if(error instanceof SavedSecretOperationAdmissionError)return null;throw error;}
    if(!snapshot)return null;
    const value=resolveValueRefPlaintext({valueRef:{t:'savedSecret',secretId:reference},
      savedSecretMaterializer:createSavedSecretMaterializerFromSnapshotV1(snapshot),processEnv:{}});
    return value.status==='ready'?value.value:null;
  };
  const fetchContext = { signal: input.signal, http: createRegistryHttpV1({signal:input.signal,resolveToken}),
    git: createRegistryGitProtocolV1({signal:input.signal,resolveToken}), packageContent };
  const host=createRegistryHostV1({host:'node',...fetchContext,
    readSources, updates: input.updates,
    ...(input.port||credentials?{mutateSources:async(mutation:Parameters<typeof updatePromptLibraryRegistrySourcesV1>[1])=>{
      const current=await resolvePort();if(!current)return {status:'unavailable' as const,reason:'account_credentials_unavailable'};
      return updatePromptLibraryRegistrySourcesV1(current,mutation,input.signal);
    }}:{}),
  });
  return {...host,readSources,fetchContext};
}
