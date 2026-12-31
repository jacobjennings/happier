import type { ExternalActionTargetV1 } from '@happier-dev/protocol/actions/externalActionApi';

import { ACTION_CLI_MACHINE_ID_FLAG } from './flags';

const PROJECT_DIRECTORY_FLAG = '--project-directory';
const WORKSPACE_REF_ID_FLAG = '--workspace-ref-id';

export const ACTION_CLI_PROJECT_TARGET_OPTIONS = [
  { flag: PROJECT_DIRECTORY_FLAG, value: '<path>', description: 'Bind a Machine-local Workflow project directory' },
  { flag: WORKSPACE_REF_ID_FLAG, value: '<id>', description: 'Bind the selected project to a workspace reference' },
] as const;

export const ACTION_CLI_PROJECT_TARGET_FLAGS = Object.freeze(ACTION_CLI_PROJECT_TARGET_OPTIONS.map(({ flag }) => flag));

function invalidArguments(message: string): never {
  throw Object.assign(new Error(message), { code: 'invalid_arguments' });
}

export function readActionCliMachineId(
  argv: readonly string[],
  flags: readonly string[] = [ACTION_CLI_MACHINE_ID_FLAG],
): string | null {
  return readTransportValue(argv, flags, ACTION_CLI_MACHINE_ID_FLAG);
}

function readTransportValue(argv: readonly string[], flags: readonly string[], canonicalFlag: string): string | null {
  let selected: string | null = null;
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index] ?? '';
    if (token === '--') break;
    const equals = token.indexOf('=');
    const name = equals === -1 ? token : token.slice(0, equals);
    if (!flags.includes(name)) continue;
    const value = (equals === -1 ? argv[++index] : token.slice(equals + 1))?.trim();
    if (!value || (equals === -1 && value.startsWith('--'))) invalidArguments(`Option ${name} requires a value.`);
    if (selected !== null) invalidArguments(`Provide ${canonicalFlag} once.`);
    selected = value;
  }
  return selected;
}

export function readActionCliMachineTarget(
  argv: readonly string[],
  machineId: string | null,
  acceptsProjectTarget: boolean,
): Extract<ExternalActionTargetV1, { kind: 'machine' }> | null {
  const directory = acceptsProjectTarget ? readTransportValue(argv, [PROJECT_DIRECTORY_FLAG], PROJECT_DIRECTORY_FLAG) : null;
  const workspaceRefId = acceptsProjectTarget ? readTransportValue(argv, [WORKSPACE_REF_ID_FLAG], WORKSPACE_REF_ID_FLAG) : null;
  if ((directory || workspaceRefId) && !machineId) invalidArguments(`${ACTION_CLI_MACHINE_ID_FLAG} is required for a Workflow project target.`);
  if (workspaceRefId && !directory) invalidArguments(`${PROJECT_DIRECTORY_FLAG} is required with ${WORKSPACE_REF_ID_FLAG}.`);
  return machineId ? { kind: 'machine', machineId,
    ...(directory ? { project: { machineId, directory, ...(workspaceRefId ? { workspaceRefId } : {}) } } : {}),
  } : null;
}
