import chalk from 'chalk';

import type { Credentials } from '@/persistence';
import {
  argvBeforeOptionTerminator,
  readCommandPositionals,
  readIntFlagValue,
} from '@/cli/commands/shared/argvFlags';
import { wantsJson, printJsonEnvelope } from '@/cli/output/jsonEnvelope';
import { setSessionConditionalArchivedIdleState } from '@/session/services/setSessionConditionalArchivedIdleState';
import { cmd, fail } from '@happier-dev/cli-common/output';

export const SESSION_CONDITIONAL_ARCHIVE_IDLE_USAGE =
  'happier session conditional-archive-stopped <session-id-or-prefix-or-tag> --expected-seq <n> --expected-pending-version <n> --expected-publisher-generation <n> [--json]';

export async function cmdSessionConditionalArchiveIdle(
  argv: string[],
  deps: Readonly<{ readCredentialsFn: () => Promise<Credentials | null> }>,
): Promise<void> {
  const optionArgv = argvBeforeOptionTerminator(argv);
  const json = wantsJson(optionArgv);
  const [idOrPrefix = ''] = readCommandPositionals(argv, {
    startIndex: 1,
    valueFlags: ['--expected-seq', '--expected-pending-version', '--expected-publisher-generation'],
  });
  const expectedSeq = readIntFlagValue(optionArgv, '--expected-seq', { min: 0 });
  const expectedPendingVersion = readIntFlagValue(optionArgv, '--expected-pending-version', { min: 0 });
  const expectedPublisherGeneration = readIntFlagValue(optionArgv, '--expected-publisher-generation', { min: 0 });
  if (!idOrPrefix || expectedSeq === null || expectedPendingVersion === null || expectedPublisherGeneration === null) {
    const error = new Error(`Usage: ${SESSION_CONDITIONAL_ARCHIVE_IDLE_USAGE}`);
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

  const result = await setSessionConditionalArchivedIdleState({
    credentials,
    idOrPrefix,
    expectedSeq,
    expectedPendingVersion,
    expectedPublisherGeneration,
  });

  if (!result.ok) {
    if (json) {
      await printJsonEnvelope({
        ok: false,
        kind: 'session_conditional_archive',
        error: {
          code: result.code,
          ...(result.reason !== undefined ? { reason: result.reason } : {}),
          ...(result.candidates ? { candidates: result.candidates } : {}),
          ...(result.currentSeq !== undefined ? { currentSeq: result.currentSeq } : {}),
          ...(result.pendingCount !== undefined ? { pendingCount: result.pendingCount } : {}),
          ...(result.pendingBlockedCount !== undefined ? { pendingBlockedCount: result.pendingBlockedCount } : {}),
          ...(result.pendingVersion !== undefined ? { pendingVersion: result.pendingVersion } : {}),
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
        pendingVersion: result.pendingVersion,
        publisherGeneration: result.publisherGeneration,
        wasActive: result.wasActive,
        alreadyArchived: result.alreadyArchived,
      },
    });
    return;
  }

  console.log(
    chalk.green('✓'),
    `conditionally archived idle session ${result.sessionId} at seq ${result.expectedSeq} (pendingVersion ${result.pendingVersion})`,
  );
}
