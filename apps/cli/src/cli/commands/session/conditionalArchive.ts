import chalk from 'chalk';

import type { Credentials } from '@/persistence';
import {
  argvBeforeOptionTerminator,
  hasFlag,
  readCommandPositionals,
  readFlagValue,
  readIntFlagValue,
} from '@/cli/commands/shared/argvFlags';
import { wantsJson, printJsonEnvelope } from '@/cli/output/jsonEnvelope';
import { parseLocalFileFence, type LocalFileFence } from '@/session/services/localFileFence';
import { setSessionConditionalArchivedState } from '@/session/services/setSessionArchivedState';
import { cmd, fail } from '@happier-dev/cli-common/output';

export const SESSION_CONDITIONAL_ARCHIVE_USAGE =
  'happier session conditional-archive <session-id-or-prefix-or-tag> --expected-seq <n> [--local-file-fence <json>] [--json]';

export async function cmdSessionConditionalArchive(
  argv: string[],
  deps: Readonly<{ readCredentialsFn: () => Promise<Credentials | null> }>,
): Promise<void> {
  const optionArgv = argvBeforeOptionTerminator(argv);
  const json = wantsJson(optionArgv);
  const [idOrPrefix = ''] = readCommandPositionals(argv, {
    startIndex: 1,
    valueFlags: ['--expected-seq', '--local-file-fence'],
  });
  const expectedSeq = readIntFlagValue(optionArgv, '--expected-seq', { min: 0 });
  if (!idOrPrefix || expectedSeq === null) {
    const error = new Error(`Usage: ${SESSION_CONDITIONAL_ARCHIVE_USAGE}`);
    (error as Error & { code?: string }).code = 'invalid_arguments';
    throw error;
  }

  let localFileFence: LocalFileFence | undefined;
  if (hasFlag(optionArgv, '--local-file-fence')) {
    const rawFence = readFlagValue(optionArgv, '--local-file-fence');
    const parsedFence = rawFence ? parseLocalFileFence(rawFence) : null;
    if (!parsedFence) {
      const error = new Error('Invalid --local-file-fence: expected a valid local file fence JSON object.');
      (error as Error & { code?: string }).code = 'invalid_arguments';
      throw error;
    }
    localFileFence = parsedFence;
  }

  const credentials = await deps.readCredentialsFn();
  if (!credentials) {
    if (json) {
      await printJsonEnvelope({
        ok: false,
        kind: 'session_conditional_archive',
        error: { code: 'not_authenticated' },
      });
      return;
    }
    console.error(fail(`Not signed in. Run ${cmd('happier auth login')} first.`));
    process.exit(1);
  }

  const result = await setSessionConditionalArchivedState({
    credentials,
    idOrPrefix,
    expectedSeq,
    ...(localFileFence ? { localFileFence } : {}),
  });

  if (!result.ok) {
    if (json) {
      await printJsonEnvelope({
        ok: false,
        kind: 'session_conditional_archive',
        error: {
          code: result.code,
          ...(result.candidates ? { candidates: result.candidates } : {}),
          ...(result.currentSeq !== undefined ? { currentSeq: result.currentSeq } : {}),
          ...(result.sessionId ? { sessionId: result.sessionId } : {}),
          ...(result.archivedAt !== undefined ? { archivedAt: result.archivedAt } : {}),
          ...(result.reason ? { reason: result.reason } : {}),
          ...(result.detail ? { detail: result.detail } : {}),
        },
      });
      return;
    }
    const err = new Error(result.detail ? `${result.code}: ${result.detail}` : result.code);
    (err as Error & { code?: string }).code = result.code;
    throw err;
  }

  if (json) {
    await printJsonEnvelope({
      ok: true,
      kind: 'session_conditional_archive',
      data: {
        sessionId: result.sessionId,
        archivedAt: result.archivedAt,
        expectedSeq: result.expectedSeq,
        wasActive: result.wasActive,
        alreadyArchived: result.alreadyArchived,
        ...(result.localFenceVerified ? { localFenceVerified: true } : {}),
        ...(result.localFenceDigest ? { localFenceDigest: result.localFenceDigest } : {}),
      },
    });
    return;
  }

  console.log(chalk.green('✓'), `conditionally archived ${result.sessionId} at seq ${result.expectedSeq}`);
}
