import type { PluginConnectedAccountAuthenticationModeV2 } from '@happier-dev/protocol';

type ManualMode = Extract<PluginConnectedAccountAuthenticationModeV2, { kind: 'manual' }>;

export function findConnectNativeImportMode(modes: readonly PluginConnectedAccountAuthenticationModeV2[]): ManualMode | undefined {
  const mode = modes.find((candidate) => candidate.id === 'native-import');
  return mode?.kind === 'manual' ? mode : undefined;
}

export function readConnectNativeImportSources(mode: ManualMode | undefined): readonly string[] | null {
  if (!mode || mode.fields.length !== 1) return null;
  const [field] = mode.fields;
  if (field?.id !== 'source' || field.secret || field.schema.type !== 'string') return null;
  const choices = field.schema.enum;
  return choices?.length && choices.every((choice): choice is string => typeof choice === 'string' && choice.length > 0) ? choices : null;
}

/** The import alias acquires through the provider-declared manual mode. */
export function resolveConnectNativeImportIntent(
  modes: readonly PluginConnectedAccountAuthenticationModeV2[],
  selectedSource: string | null | undefined,
): Readonly<{ modeId: string; fields: Readonly<{ source: string }> }> {
  const mode = findConnectNativeImportMode(modes);
  if (!mode) throw new Error('This service does not declare native credential import.');
  const choices = readConnectNativeImportSources(mode);
  if (!choices) throw new Error('This service does not declare supported native sources.');
  const source = selectedSource ?? (choices.length === 1 ? choices[0] : null);
  if (typeof source !== 'string' || !choices.includes(source)) {
    throw new Error(`Choose a declared native source with --source (${choices.join(', ')}).`);
  }
  return { modeId: mode.id, fields: { source } };
}
