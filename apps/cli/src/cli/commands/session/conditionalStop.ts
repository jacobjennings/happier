import chalk from 'chalk';

import type { Credentials } from '@/persistence';
import {
  argvBeforeOptionTerminator,
  readCommandPositionals,
  readIntFlagValue,
} from '@/cli/commands/shared/argvFlags';
import { wantsJson, printJsonEnvelope } from '@/cli/output/jsonEnvelope';
import { requestConditionalSessionStop } from '@/session/services/requestConditionalSessionStop';
import { cmd, fail } from '@happier-dev/cli-common/output';

export const SESSION_CONDITIONAL_STOP_USAGE =
  'happier session conditional-stop <session-id-or-prefix-or-tag> --expected-seq <n> [--expected-pending-version <n>] [--json]';

export async function cmdSessionConditionalStop(
  argv: string[],
  deps: Readonly<{ readCredentialsFn: () => Promise<Credentials | null> }>,
): Promise<void> {
  const optionArgv = argvBeforeOptionTerminator(argv);
  const json = wantsJson(optionArgv);
  const [idOrPrefix = ''] = readCommandPositionals(argv, {
    startIndex: 1,
    valueFlags: ['--expected-seq', '--expected-pending-version'],
  });
  const expectedSeq = readIntFlagValue(optionArgv, '--expected-seq', { min: 0 });
  const hasPendingVersion = optionArgv.includes('--expected-pending-version')
    || optionArgv.some((arg) => arg.startsWith('--expected-pending-version='));
  const expectedPendingVersion = hasPendingVersion
    ? readIntFlagValue(optionArgv, '--expected-pending-version', { min: 0 })
    : undefined;
  if (!idOrPrefix || expectedSeq === null || (hasPendingVersion && expectedPendingVersion === null)) {
    const error = new Error(`Usage: ${SESSION_CONDITIONAL_STOP_USAGE}`);
    (error as Error & { code?: string }).code = 'invalid_arguments';
    throw error;
  }

  const credentials = await deps.readCredentialsFn();
  if (!credentials) {
    if (json) {
      await printJsonEnvelope({
        ok: false,
        kind: 'session_conditional_stop',
        error: { code: 'not_authenticated' },
      });
      return;
    }
    console.error(fail(`Not signed in. Run ${cmd('happier auth login')} first.`));
    process.exit(1);
  }

  const result = await requestConditionalSessionStop({
    credentials,
    idOrPrefix,
    expectedSeq,
    ...(expectedPendingVersion !== undefined && expectedPendingVersion !== null
      ? { expectedPendingVersion }
      : {}),
    source: { surface: 'cli' },
  });

  if (!result.ok) {
    if (json) {
      await printJsonEnvelope({
        ok: false,
        kind: 'session_conditional_stop',
        error: {
          code: result.code,
          ...(result.reason !== undefined ? { reason: result.reason } : {}),
          ...(result.candidates ? { candidates: result.candidates } : {}),
          ...(result.currentSeq !== undefined ? { currentSeq: result.currentSeq } : {}),
          ...(result.pendingCount !== undefined ? { pendingCount: result.pendingCount } : {}),
          ...(result.pendingBlockedCount !== undefined ? { pendingBlockedCount: result.pendingBlockedCount } : {}),
          ...(result.pendingVersion !== undefined ? { pendingVersion: result.pendingVersion } : {}),
          ...(result.archivedAt !== undefined ? { archivedAt: result.archivedAt } : {}),
          ...(result.sessionId ? { sessionId: result.sessionId } : {}),
          ...(result.stopOutcome ? { stopOutcome: result.stopOutcome } : {}),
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
      kind: 'session_conditional_stop',
      data: {
        sessionId: result.sessionId,
        stopped: result.stopped,
        expectedSeq: result.expectedSeq,
        pendingVersion: result.pendingVersion,
        wasActive: result.wasActive,
        alreadyInactive: result.alreadyInactive,
        ...(result.stopOutcome ? { stopOutcome: result.stopOutcome } : {}),
      },
    });
    return;
  }

  console.log(chalk.green('✓'), `conditionally stopped ${result.sessionId} at seq ${result.expectedSeq}`);
}
