import { formatSharedSavedSecretRefV1, parseSavedSecretRefV1, type SharedSavedSecretReferenceSelectionV1 } from '../account/settings/savedSecretReferenceV1.js';
import { compilePluginJsonSchema, isValidPluginJsonSchemaValue } from '../plugins/actions/jsonSchemaValidation.js';
import type { StoredJsonContentEnvelope } from '../storage/storedJsonContentEnvelope.js';
import {
  CONNECTED_SERVICE_CONFIGURATION_ACTION_INPUT_SCHEMAS_V1 as inputs,
  CONNECTED_SERVICE_CONFIGURATION_ACTION_OUTPUT_SCHEMAS_V1 as outputs,
} from './configurationActionsV1.js';
import type { ConnectedServiceConfigurationActionHostV1 } from './executeConfigurationActionV1.js';
import { parseQualifiedConnectedAccountCredentialPlaintextV1, projectQualifiedConnectedAccountCredentialPlaintextV1 } from './legacyConnectedServiceCompatibility.js';
import { isAccountDirectConnectedAccountModeV1, listAccountDirectSecretCredentialKeysV1, readConnectedAccountDirectExportContractV1, type PluginConnectedAccountAuthenticationModeV2 } from './pluginConnectedAccountAuthenticationV2.js';
import { QualifiedConnectedAccountCredentialPayloadV1Schema } from './qualifiedConnectedAccountContentEnvelope.js';
import { sameQualifiedConnectedAccountRef, QualifiedConnectedAccountRefSchema, type QualifiedConnectedAccountRef } from './qualifiedConnectedAccountPersistence.js';
import {
  QualifiedConnectedAccountCredentialMutationV4Schema, QualifiedConnectedAccountCredentialMutationSuccessV4Schema,
  type QualifiedCredentialSavedSecretCustodyV4,
} from './qualifiedConnectedAccountsV4.js';
import { QualifiedConnectedAccountCredentialSnapshotV4Schema } from './qualifiedConnectedAccountProjectionsV4.js';
import { encodeQualifiedConnectedAccountV4StructuredQueryValue } from './qualifiedConnectedAccountsV4QueryCodec.js';

const actionId = 'connectedServices.accounts.credentials.save';
type SecretDraft = Readonly<{ resourceId: string; displayName: string; value: string }>;
type SecretRotation = Readonly<{ resourceId: string; value: string }>;

export type AccountDirectCredentialSaveHost = Readonly<{
  resolveMode(target: Readonly<{ service: QualifiedConnectedAccountRef['service']; modeId: string }>): Promise<Readonly<{
    mode: PluginConnectedAccountAuthenticationModeV2;
    /** The exact contribution occurrence that supplied the mode, when the host can admit it. */
    contribution?: Readonly<{ version: string; isCurrent(): boolean }>;
  }> | null>;
  seal(payload: ReturnType<typeof projectQualifiedConnectedAccountCredentialPlaintextV1>): Promise<StoredJsonContentEnvelope>;
  open?(content: StoredJsonContentEnvelope): Promise<unknown>;
  readSelectedSecrets?(selections: readonly SharedSavedSecretReferenceSelectionV1[]): Promise<
    | Readonly<{ status: 'ready'; valuesByRef: ReadonlyMap<string, string> }>
    | Readonly<{ status: 'changed' | 'unavailable' }>
  >;
  createResourceId?(): string;
  prepareSecretCreates?(secrets: readonly SecretDraft[]): Promise<QualifiedCredentialSavedSecretCustodyV4['creates']>;
  prepareSecretRotations?(secrets: readonly SecretRotation[]): Promise<QualifiedCredentialSavedSecretCustodyV4['rotations']>;
}>;

/** One field admission for daemon authentication and declared Account-direct credentials. */
export function areConnectedAccountManualFieldsValidV1(mode: Extract<PluginConnectedAccountAuthenticationModeV2, { kind: 'manual' }>,
  values: Readonly<Record<string, string>>, selectedSecrets: Readonly<Record<string, SharedSavedSecretReferenceSelectionV1>> = {}): boolean {
  const ids = new Set(mode.fields.map(field => field.id));
  try {
    return Object.keys(values).every(id => ids.has(id))
      && Object.keys(selectedSecrets).every(id => ids.has(id) && !Object.hasOwn(values, id)
        && mode.fields.some(field => field.id === id && field.secret))
      && mode.fields.every(field => Object.hasOwn(selectedSecrets, field.id)
        || isValidPluginJsonSchemaValue(compilePluginJsonSchema(field.schema), values[field.id] ?? ''));
  } catch { return false; }
}

/** Validate material against the source field IDs, before any credential-key projection. */
export function areConnectedAccountSelectedManualFieldsValidV1(
  mode: Extract<PluginConnectedAccountAuthenticationModeV2, { kind: 'manual' }>,
  selections: Readonly<Record<string, SharedSavedSecretReferenceSelectionV1>>,
  values: Readonly<Record<string, string>>,
): boolean {
  return Object.keys(selections).every(id => Object.hasOwn(values, id))
    && areConnectedAccountManualFieldsValidV1({
      ...mode, fields: mode.fields.filter(field => Object.hasOwn(selections, field.id)),
    }, values);
}

function failure(errorCode: string) {
  return { ok: false as const, errorCode, error: errorCode };
}

/** Turn declared secret fields into resource references and submit one fenced credential write. */
export async function saveAccountDirectCredential(
  host: Pick<ConnectedServiceConfigurationActionHostV1, 'credentialSave' | 'request' | 'assertCurrent'>,
  input: unknown,
) {
  const args = inputs[actionId].parse(input);
  const owner = host.credentialSave;
  if (!owner) return failure('unsupported_action');
  const resolved = await owner.resolveMode({ service: args.account.service, modeId: args.modeId });
  const mode = resolved?.mode;
  host.assertCurrent();
  if (!isAccountDirectConnectedAccountModeV1(mode) || mode.id !== args.modeId) {
    return failure('connected_account_configuration_target_unavailable');
  }
  if (!areConnectedAccountManualFieldsValidV1(mode, args.fields, args.selectedSecrets)) {
    return failure('connected_account_manual_fields_invalid');
  }

  const secretUnavailable = 'connected_account_credential_secret_unavailable';
  const fieldKeys = mode.accountDirectSave === true ? null : mode.accountDirectSave.fieldKeys;
  const credentialKey = (id: string) => fieldKeys && Object.hasOwn(fieldKeys, id) ? fieldKeys[id]! : id;
  const secretKeys = listAccountDirectSecretCredentialKeysV1(mode);
  const entered = Object.entries(args.fields).map(([id, value]) => [credentialKey(id), value] as const);
  const enteredSecrets = entered.filter(([key]) => secretKeys.has(key));
  const selected = new Map<string, number>();
  const references = new Map<string, string>();
  const selections = args.selectedSecrets ?? {};
  for (const [id, selection] of Object.entries(selections)) {
    const parsed = parseSavedSecretRefV1(selection.ref);
    if (parsed.kind !== 'shared_resource' || !secretKeys.has(credentialKey(id))) return failure(secretUnavailable);
    const previous = selected.get(parsed.resourceId);
    if (previous !== undefined && previous !== selection.resourceRevision) return failure('connect_saved_secret_changed');
    selected.set(parsed.resourceId, selection.resourceRevision);
    references.set(credentialKey(id), selection.ref);
  }
  if (selected.size) {
    const material = await owner.readSelectedSecrets?.([...selected].map(([resourceId, resourceRevision]) => ({
      ref: formatSharedSavedSecretRefV1(resourceId), resourceRevision,
    })));
    host.assertCurrent();
    if (material?.status === 'changed') return failure('connect_saved_secret_changed');
    if (material?.status !== 'ready') return failure(secretUnavailable);
    const fields: [string, string][] = [];
    for (const [id, { ref }] of Object.entries(selections)) {
      const value = material.valuesByRef.get(ref);
      if (value === undefined) return failure(secretUnavailable);
      fields.push([id, value]);
    }
    if (!areConnectedAccountSelectedManualFieldsValidV1(mode, selections, Object.fromEntries(fields))) {
      return failure('connected_account_manual_fields_invalid');
    }
  }

  let heldRefs: Readonly<Record<string, string>> = {};
  if (args.expectedCredentialRevision !== undefined && enteredSecrets.length > 0) {
    if (!owner.open) return failure(secretUnavailable);
    const query = encodeURIComponent(encodeQualifiedConnectedAccountV4StructuredQueryValue(QualifiedConnectedAccountRefSchema, args.account));
    let snapshot: unknown;
    try {
      snapshot = await host.request({ method: 'GET', path: `/v4/connect/qualified/credential?ref=${query}` });
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'connect_credential_not_found') {
        return failure('connect_credential_mutation_superseded');
      }
      throw error;
    }
    const held = QualifiedConnectedAccountCredentialSnapshotV4Schema.parse(snapshot);
    host.assertCurrent();
    if (!sameQualifiedConnectedAccountRef(held.ref, args.account) || held.authenticationModeId !== mode.id
      || held.credentialRevision !== args.expectedCredentialRevision || held.configurationRevision !== null) {
      return failure('connect_credential_mutation_superseded');
    }
    const plaintext = await owner.open(held.content);
    host.assertCurrent();
    if (!plaintext) return failure(secretUnavailable);
    heldRefs = parseQualifiedConnectedAccountCredentialPlaintextV1({
      ref: held.ref, authenticationModeId: mode.id, plaintext, metadata: held.metadata,
    }).secretRefs ?? {};
  }

  const createDrafts: SecretDraft[] = [];
  const rotationDrafts: SecretRotation[] = [];
  for (const [key, value] of enteredSecrets) {
    const heldRef = Object.hasOwn(heldRefs, key) ? heldRefs[key] : undefined;
    if (heldRef) {
      const held = parseSavedSecretRefV1(heldRef);
      if (held.kind !== 'shared_resource' || selected.has(held.resourceId)
        || rotationDrafts.some(draft => draft.resourceId === held.resourceId)) return failure(secretUnavailable);
      references.set(key, heldRef);
      rotationDrafts.push({ resourceId: held.resourceId, value });
    } else {
      if (!owner.createResourceId) return failure(secretUnavailable);
      const resourceId = owner.createResourceId();
      const field = mode.fields.find(field => field.id === secretKeys.get(key));
      const title = typeof field?.title === 'string' ? field.title : field?.title?.fallback;
      const displayName = (title ?? key).trim().slice(0, 100) || key;
      references.set(key, formatSharedSavedSecretRefV1(resourceId));
      createDrafts.push({ resourceId, displayName, value });
    }
  }
  const creates = createDrafts.length ? await owner.prepareSecretCreates?.(createDrafts) : undefined;
  const rotations = rotationDrafts.length ? await owner.prepareSecretRotations?.(rotationDrafts) : undefined;
  host.assertCurrent();
  if ((creates?.length ?? 0) !== createDrafts.length || (rotations?.length ?? 0) !== rotationDrafts.length) {
    return failure(secretUnavailable);
  }
  const payload = QualifiedConnectedAccountCredentialPayloadV1Schema.safeParse({ v: 1,
    values: Object.fromEntries(entered.filter(([key]) => !secretKeys.has(key))),
    ...(references.size ? { secretRefs: Object.fromEntries(references) } : {}),
  });
  if (!payload.success) return failure('connected_account_manual_fields_invalid');

  const content = await owner.seal(projectQualifiedConnectedAccountCredentialPlaintextV1({
    ref: args.account, authenticationModeId: mode.id, payload: payload.data, now: Date.now(),
  }));
  host.assertCurrent();
  const declaredExport = readConnectedAccountDirectExportContractV1(mode);
  const contribution = resolved?.contribution;
  const exportProvenance = declaredExport && contribution?.isCurrent()
    ? { directExportContract: declaredExport, contributionContractVersion: contribution.version }
    : { directExportContract: null };
  const mutation = QualifiedConnectedAccountCredentialMutationV4Schema.parse({
    ref: args.account, authenticationModeId: mode.id, content,
    ...exportProvenance,
    metadata: { scopes: [], ...(args.displayName ? { displayName: args.displayName } : {}) },
    expectedCredentialRevision: args.expectedCredentialRevision ?? null,
    ...(args.expectedCredentialRevision === undefined ? {} : { expectedConfigurationRevision: null }),
    ...(references.size ? {
      savedSecretResourceIds: [...selected.keys(), ...createDrafts.map(draft => draft.resourceId), ...rotationDrafts.map(draft => draft.resourceId)],
      savedSecretCustody: {
        ...(selected.size ? { selected: [...selected].map(([resourceId, expectedRevision]) => ({ resourceId, expectedRevision })) } : {}),
        ...(creates ? { creates } : {}),
        ...(rotations ? { rotations } : {}),
      },
    } : {}),
  });
  const receipt = QualifiedConnectedAccountCredentialMutationSuccessV4Schema.safeParse(await host.request({
    method: 'POST', path: '/v4/connect/qualified/credential', body: mutation,
    expectedEffect: 'qualified-connected-credential-write',
  }));
  if (!receipt.success || receipt.data.configurationRevision !== null) return failure('outcome_unknown');
  return outputs[actionId].parse({ applied: true, account: args.account, credentialRevision: receipt.data.credentialRevision });
}
