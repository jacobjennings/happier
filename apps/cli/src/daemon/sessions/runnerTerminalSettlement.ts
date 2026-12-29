import type { MachineSessionTerminalAuthorityV1 } from '@happier-dev/protocol';
import type { ApiMachineClient } from '@/api/apiMachine';
import { logger } from '@/ui/logger';
import type { SessionRunnerRespawnTerminalReason } from '../processSupervision/sessionRunnerRespawn';
import {
  clearSessionMarkerConnectedServiceRestartIntent,
  removeSessionMarkerIfOwned,
} from '../sessionRegistry';
import type { TrackedSession } from '../types';

type CapturedRunnerTerminal =
  | Readonly<{
      status: 'captured';
      sessionId: string;
      authority: MachineSessionTerminalAuthorityV1;
    }>
  | Readonly<{ status: 'already_inactive'; sessionId: string }>
  | Readonly<{ status: 'unavailable'; sessionId: string }>;

type RunnerTerminalCycleEntry = {
  tracked: TrackedSession;
  admission: CapturedRunnerTerminal;
};

type RunnerTerminalCycle = {
  entriesByPid: Map<number, RunnerTerminalCycleEntry>;
};

type MarkerReleasePhase =
  | 'respawn_success'
  | 'already_running'
  | 'already_inactive'
  | 'finalized';

type RestartIntentClearPhase = 'respawn_success' | 'respawn_terminal';

type RunnerTerminalApiMachine = Pick<
  ApiMachineClient,
  'captureMachineSessionTerminal' | 'finalizeMachineSessionTerminal'
>;

function normalizeOptionalString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Owns captured Session terminal authority across a respawn cycle and settles
 * the exited runner's disk markers when respawn succeeds or terminates.
 *
 * Marker removal and restart-intent update I/O failures are caught here so
 * detached respawn callbacks never leak unhandled rejections, and failed
 * mutations leave the disk marker intact as durable recovery evidence for
 * reconnect and startup orphan settlement.
 */
export function createRunnerTerminalSettlement(
  params: Readonly<{
    pidToTrackedSession: ReadonlyMap<number, TrackedSession>;
    getApiMachineForSessions: () => RunnerTerminalApiMachine | null;
  }>,
) {
  const runnerTerminalCycleBySessionId = new Map<string, RunnerTerminalCycle>();

  const removeExitedRunnerMarker = async (
    previousPid: number,
    sessionId: string,
    tracked: TrackedSession,
    phase: MarkerReleasePhase,
    reason?: SessionRunnerRespawnTerminalReason,
  ): Promise<void> => {
    try {
      const removed = await removeSessionMarkerIfOwned({
        pid: previousPid,
        happySessionId: sessionId,
        ...(tracked.processCommandHash
          ? { processCommandHash: tracked.processCommandHash }
          : {}),
        ...(tracked.processStartTimeMs !== undefined
          ? { processStartTimeMs: tracked.processStartTimeMs }
          : {}),
        isStillOwned: () => {
          const current = params.pidToTrackedSession.get(previousPid);
          return current === undefined || current === tracked;
        },
      });
      if (!removed) {
        logger.debug(
          '[DAEMON RUN] Exited runner marker ownership changed before release',
          {
            sessionId,
            previousPid,
          },
        );
      }
    } catch (error) {
      logger.warn(
        '[DAEMON RUN] Failed to release exited runner marker; retaining marker for startup recovery',
        {
          sessionId,
          previousPid,
          phase,
          ...(reason ? { reason } : {}),
          error: error instanceof Error ? error.message : String(error),
        },
      );
    }
  };

  const removeRunnerTerminalEntries = async (
    sessionId: string,
    entries: ReadonlyArray<readonly [number, RunnerTerminalCycleEntry]>,
    phase: MarkerReleasePhase,
    reason?: SessionRunnerRespawnTerminalReason,
  ): Promise<void> => {
    await Promise.all(
      entries.map(async ([pid, entry]) => {
        await removeExitedRunnerMarker(pid, sessionId, entry.tracked, phase, reason);
      }),
    );
  };

  const clearRestartIntentForPid = async (
    previousPid: number,
    sessionId: string,
    phase: RestartIntentClearPhase,
    reason?: SessionRunnerRespawnTerminalReason,
  ): Promise<void> => {
    try {
      await clearSessionMarkerConnectedServiceRestartIntent(previousPid);
    } catch (error) {
      logger.warn(
        '[DAEMON RUN] Failed to clear connected-service restart intent on exited runner marker; retaining marker evidence',
        {
          sessionId,
          previousPid,
          phase,
          ...(reason ? { reason } : {}),
          error: error instanceof Error ? error.message : String(error),
        },
      );
    }
  };

  const captureBeforeUnexpectedExit = async (tracked: TrackedSession): Promise<void> => {
    const sessionId = normalizeOptionalString(tracked.happySessionId);
    if (!sessionId || tracked.startedBy !== 'daemon') return;
    const cycle = runnerTerminalCycleBySessionId.get(sessionId) ?? {
      entriesByPid: new Map(),
    };
    runnerTerminalCycleBySessionId.set(sessionId, cycle);
    const previousEntry = cycle.entriesByPid.get(tracked.pid);
    if (previousEntry?.tracked === tracked) {
      return;
    }
    const entry: RunnerTerminalCycleEntry = {
      tracked,
      admission: {
        status: 'unavailable',
        sessionId,
      },
    };
    cycle.entriesByPid.set(tracked.pid, entry);
    try {
      const captured = await params
        .getApiMachineForSessions()
        ?.captureMachineSessionTerminal(sessionId);
      if (captured?.status === 'captured') {
        entry.admission = {
          status: 'captured',
          sessionId: captured.sessionId,
          authority: captured.authority,
        };
      } else if (captured?.status === 'already_inactive') {
        entry.admission = {
          status: 'already_inactive',
          sessionId,
        };
      }
    } catch (error) {
      logger.debug(
        '[DAEMON RUN] Failed to capture Session publisher authority before respawn; marker will retain recovery custody',
        {
          sessionId,
          pid: tracked.pid,
          error: error instanceof Error ? error.message : String(error),
        },
      );
    }
  };

  const settleCapturedRunnerTerminal = async (
    input: Readonly<{
      sessionId: string;
      previousPid: number;
      reason: SessionRunnerRespawnTerminalReason;
    }>,
  ): Promise<void> => {
    const cycle = runnerTerminalCycleBySessionId.get(input.sessionId);
    if (cycle) runnerTerminalCycleBySessionId.delete(input.sessionId);
    const entries = cycle ? Array.from(cycle.entriesByPid.entries()) : [];
    const captured = cycle?.entriesByPid.get(input.previousPid)?.admission;
    if (input.reason === 'already_running') {
      await removeRunnerTerminalEntries(
        input.sessionId,
        entries,
        'already_running',
        input.reason,
      );
      return;
    }
    if (!cycle || !captured || captured.status === 'unavailable') {
      logger.debug(
        '[DAEMON RUN] Terminal respawn has no captured Session publisher authority; retaining marker for startup recovery',
        input,
      );
      return;
    }
    if (captured.status === 'already_inactive') {
      await removeRunnerTerminalEntries(
        input.sessionId,
        entries,
        'already_inactive',
        input.reason,
      );
      return;
    }
    let apiMachine: RunnerTerminalApiMachine | null;
    try {
      apiMachine = params.getApiMachineForSessions();
    } catch (error) {
      logger.debug(
        '[DAEMON RUN] Machine Session terminal transport unavailable; retaining marker for startup recovery',
        {
          ...input,
          error: error instanceof Error ? error.message : String(error),
        },
      );
      return;
    }
    if (!apiMachine) {
      logger.debug(
        '[DAEMON RUN] Machine Session terminal transport unavailable; retaining marker for startup recovery',
        input,
      );
      return;
    }
    try {
      const finalized = await apiMachine.finalizeMachineSessionTerminal({
        sessionId: captured.sessionId,
        authority: captured.authority,
      });
      if (finalized.status === 'rejected') {
        logger.debug(
          '[DAEMON RUN] Machine Session terminal finalize was rejected; retaining marker for startup recovery',
          {
            ...input,
            status: finalized.status,
            reason: finalized.reason,
          },
        );
        return;
      }
    } catch (error) {
      logger.debug(
        '[DAEMON RUN] Machine Session terminal finalize failed; retaining marker for startup recovery',
        {
          ...input,
          error: error instanceof Error ? error.message : String(error),
        },
      );
      return;
    }
    await removeRunnerTerminalEntries(
      input.sessionId,
      entries,
      'finalized',
      input.reason,
    );
  };

  const settleRespawnSuccess = async (
    input: Readonly<{
      sessionId: string;
      previousPid: number;
    }>,
  ): Promise<void> => {
    const cycle = runnerTerminalCycleBySessionId.get(input.sessionId);
    if (cycle) runnerTerminalCycleBySessionId.delete(input.sessionId);
    const entries = cycle ? Array.from(cycle.entriesByPid.entries()) : [];
    await Promise.all([
      entries.length > 0
        ? removeRunnerTerminalEntries(input.sessionId, entries, 'respawn_success')
        : Promise.resolve(),
      clearRestartIntentForPid(input.previousPid, input.sessionId, 'respawn_success'),
    ]);
  };

  const settleRespawnTerminal = async (
    input: Readonly<{
      sessionId: string;
      previousPid: number;
      reason: SessionRunnerRespawnTerminalReason;
    }>,
  ): Promise<void> => {
    await Promise.all([
      settleCapturedRunnerTerminal(input),
      clearRestartIntentForPid(
        input.previousPid,
        input.sessionId,
        'respawn_terminal',
        input.reason,
      ),
    ]);
  };

  return {
    captureBeforeUnexpectedExit,
    settleCapturedRunnerTerminal,
    settleRespawnSuccess,
    settleRespawnTerminal,
  };
}
