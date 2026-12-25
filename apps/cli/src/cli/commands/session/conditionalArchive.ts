import chalk from 'chalk';

import type { Credentials } from '@/persistence';
import {
  argvBeforeOptionTerminator,
  readCommandPositionals,
  readIntFlagValue,
} from '@/cli/commands/shared/argvFlags';
import { wantsJson, printJsonEnvelope } from '@/cli/output/jsonEnvelope';
import { setSessionConditionalArchivedState } from '@/session/services/setSessionArchivedState';
import { cmd, fail } from '@happier-dev/cli-common/output';

export const SESSION_CONDITIONAL_ARCHIVE_USAGE =
  'happier session conditional-archive <session-id-or-prefix-or-tag> --expected-seq <n> [--json]';

export async function cmdSessionConditionalArchive(
  argv: string[],
  deps: Readonly<{ readCredentialsFn: () => Promise<Credentials | null> }>,
): Promise<void> {
  const optionArgv = argvBeforeOptionTerminator(argv);
  const json = wantsJson(optionArgv);
  const [idOrPrefix = ''] = readCommandPositionals(argv, {
    startIndex: 1,
    valueFlags: ['--expected-seq'],
  });
  const expectedSeq = readIntFlagValue(optionArgv, '--expected-seq', { min: 0 });
  if (!idOrPrefix || expectedSeq === null) {
    const error = new Error(`Usage: ${SESSION_CONDITIONAL_ARCHIVE_USAGE}`);
    (error as Error & { code?: string }).code = 'invalid_arguments';
    throw error;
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
        },
      });
      return;
    }
    const err = new Error(result.code);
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
      },
    });
    return;
  }

  console.log(chalk.green('✓'), `conditionally archived ${result.sessionId} at seq ${result.expectedSeq}`);
}
