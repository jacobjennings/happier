import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { AsyncLocalStorage } from 'node:async_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';

const OUTPUT_MARKER = '__HAPPIER_GENERATOR_MODULE_JSON__';
// Retain recent stderr only for failure diagnostics; this does not bound responses.
const STDERR_DIAGNOSTIC_TAIL_CHARS = 4 * 1024 * 1024;

type InspectionPayload = Readonly<{
  exportNames: readonly string[];
  values: Readonly<Record<string, unknown>>;
}>;

type PendingInspection = Readonly<{
  path: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}>;

/** Exports whose values the caller reads; export names are always reported. Omit to answer every export. */
export type TypescriptModuleInspectionOptions = Readonly<{ exports?: readonly string[] }>;

export type TypescriptModuleInspectionSession = Readonly<{
  inspect(path: string, options?: TypescriptModuleInspectionOptions): Promise<unknown>;
  isClosed(): boolean;
  close(): Promise<void>;
}>;

function projectInspectionPayload(path: string, payload: unknown): unknown {
  if (
    payload === null
    || typeof payload !== 'object'
    || !Array.isArray((payload as InspectionPayload).exportNames)
    || (payload as InspectionPayload).values === null
    || typeof (payload as InspectionPayload).values !== 'object'
  ) {
    throw new Error(`Failed to inspect TypeScript module ${path}: invalid isolated module result`);
  }
  const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const exportName of (payload as InspectionPayload).exportNames) {
    if (typeof exportName !== 'string') {
      throw new Error(`Failed to inspect TypeScript module ${path}: invalid export name`);
    }
    out[exportName] = (payload as InspectionPayload).values[exportName];
  }
  return out;
}

export function createTypescriptModuleInspectionSession({
  onSpawn,
  workspaceRoot = fileURLToPath(new URL('../../../../../', import.meta.url)),
}: Readonly<{ onSpawn?: (pid: number | undefined) => void; workspaceRoot?: string }> = {}): TypescriptModuleInspectionSession {
  const workerPath = fileURLToPath(new URL('./typescriptModuleInspectionWorker.mjs', import.meta.url));
  const sourceRuntimePath = resolve(workspaceRoot, 'packages/cli-common/registerSourceRuntime.mjs');
  const child = spawn(process.execPath, ['--conditions=happier-source', '--import', pathToFileURL(sourceRuntimePath).href,
    '--max-old-space-size=2048', workerPath], {
    // Global tsx hooks also consult cwd. Inspect against this source tree, not
    // a caller's declaration-emission tsconfig (which may resolve stale SDKs).
    cwd: workspaceRoot,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  onSpawn?.(child.pid);
  const pending = new Map<number, PendingInspection>();
  let nextId = 1;
  let stdoutBuffer = '';
  let stderr = '';
  let closed = false;
  let closeError: Error | undefined;
  let stdinError: Error | undefined;
  let terminalError: Error | undefined;

  /**
   * The worker answers over pipes, and a pipe chunk ends wherever the kernel
   * filled the buffer — routinely in the middle of a multi-byte character.
   * `chunk.toString('utf8')` decodes each chunk in isolation, so a split
   * sequence becomes replacement characters on both sides of the seam and the
   * JSON around it stays perfectly valid.
   *
   * That is not theoretical here: this is the path a bundled plugin's manifest
   * takes, translations included, and the corruption was published into a
   * shipped `.happier-plugin/plugin.json` as mojibake in a zh-Hans string.
   * `StringDecoder` holds an incomplete sequence until its remaining bytes
   * arrive, which is the whole fix.
   */
  const stdoutDecoder = new StringDecoder('utf8');
  const stderrDecoder = new StringDecoder('utf8');

  const rejectPending = (error: Error) => {
    for (const request of pending.values()) {
      request.reject(error);
    }
    pending.clear();
  };
  child.stderr.on('data', (chunk: Buffer) => {
    stderr = `${stderr}${stderrDecoder.write(chunk)}`.slice(-STDERR_DIAGNOSTIC_TAIL_CHARS);
  });
  child.stdin.on('error', (error) => {
    // A broken stdin pipe (for example write EPIPE when the worker exits at startup)
    // often arrives before stderr drains and before the child close event. Keep it as
    // fallback context instead of masking the worker's real exit status and stderr.
    stdinError ??= error;
    if (closed) {
      rejectPending(terminalError ?? closeError ?? error);
    }
  });
  child.stdout.on('data', (chunk: Buffer) => {
    stdoutBuffer += stdoutDecoder.write(chunk);
    for (;;) {
      const newline = stdoutBuffer.indexOf('\n');
      if (newline < 0) break;
      const line = stdoutBuffer.slice(0, newline);
      stdoutBuffer = stdoutBuffer.slice(newline + 1);
      const markerIndex = line.lastIndexOf(OUTPUT_MARKER);
      if (markerIndex < 0) continue;
      let parsedResponse: unknown;
      try {
        parsedResponse = JSON.parse(line.slice(markerIndex + OUTPUT_MARKER.length));
      } catch {
        closeError = new Error('TypeScript inspection worker returned invalid JSON');
        child.kill('SIGKILL');
        return;
      }
      if (parsedResponse === null || typeof parsedResponse !== 'object' || Array.isArray(parsedResponse)) {
        closeError = new Error('TypeScript inspection worker returned an invalid response');
        child.kill('SIGKILL');
        return;
      }
      const response = parsedResponse as Record<string, unknown>;
      const responseId = response.id;
      if (!Number.isSafeInteger(responseId)) continue;
      const request = pending.get(responseId as number);
      if (!request) continue;
      pending.delete(responseId as number);
      if (response.ok !== true) {
        request.reject(new Error(
          `Failed to inspect TypeScript module ${request.path}: ${String(response.error ?? 'unknown worker error')}`,
        ));
        continue;
      }
      try {
        request.resolve(projectInspectionPayload(request.path, response.payload));
      } catch (error) {
        request.reject(error instanceof Error ? error : new Error(String(error)));
      }
    }
  });
  let resolveClosed!: () => void;
  const closedPromise = new Promise<void>((resolvePromise) => {
    resolveClosed = resolvePromise;
  });
  child.once('error', (error) => {
    closed = true;
    closeError = error;
    terminalError = error;
    rejectPending(error);
    resolveClosed();
  });
  child.once('close', (status, signal) => {
    closed = true;
    const stderrTail = stderrDecoder.end();
    if (stderrTail) {
      stderr = `${stderr}${stderrTail}`.slice(-STDERR_DIAGNOSTIC_TAIL_CHARS);
    }
    const stderrText = stderr.trim();
    const exitDetail = signal ? `with ${signal}` : `with status ${String(status)}`;
    const error = closeError ?? (status === 0 && signal === null && pending.size === 0
      ? undefined
      : new Error(
        `TypeScript inspection worker exited ${exitDetail}${stderrText ? `: ${stderrText}` : stdinError ? ` (${stdinError.message})` : ''}`,
        ...(stdinError ? [{ cause: stdinError }] : []),
      ));
    terminalError = error;
    if (error) rejectPending(error);
    resolveClosed();
  });

  return Object.freeze({
    inspect(path: string, options?: TypescriptModuleInspectionOptions): Promise<unknown> {
      if (closed || child.stdin.destroyed) {
        const rejectClosed = () => {
          // Name the worker's terminal cause; "closed" alone hides why a build failed.
          const cause = terminalError ?? closeError ?? stdinError;
          return Promise.reject(new Error(
            `Failed to inspect TypeScript module ${path}: inspection worker is closed${cause ? ` (${cause.message})` : ''}`,
            ...(cause ? [{ cause }] : []),
          ));
        };
        return closed ? rejectClosed() : closedPromise.then(rejectClosed);
      }
      const id = nextId;
      nextId += 1;
      return new Promise((resolveInspection, rejectInspection) => {
        // Publication owns the operation lifetime. A queued/module-local timer
        // cannot distinguish slow valid source evaluation from a stuck worker.
        // Worker failure still rejects pending work; caller cancellation owns
        // process termination instead of an independent guessed deadline.
        pending.set(id, {
          path,
          resolve: resolveInspection,
          reject: rejectInspection,
        });
        child.stdin.write(`${JSON.stringify({ id, path, ...(options?.exports ? { exports: options.exports } : {}) })}\n`);
      });
    },
    isClosed(): boolean {
      return closed || child.stdin.destroyed;
    },
    async close(): Promise<void> {
      if (!closed && !child.stdin.destroyed) child.stdin.end();
      await closedPromise;
    },
  });
}

const activeInspectionSession = new AsyncLocalStorage<TypescriptModuleInspectionSession>();

export async function inspectTypescriptModule(path: string, options?: TypescriptModuleInspectionOptions): Promise<unknown> {
  const active = activeInspectionSession.getStore();
  if (active) return await active.inspect(path, options);
  const session = createTypescriptModuleInspectionSession();
  try {
    return await session.inspect(path, options);
  } finally {
    await session.close();
  }
}

export async function withTypescriptModuleInspectionSession<T>(operation: () => Promise<T>): Promise<T> {
  const session = createTypescriptModuleInspectionSession();
  try {
    return await activeInspectionSession.run(session, operation);
  } finally {
    await session.close();
  }
}

/**
 * Runs inspections across a bounded pool of reusable worker processes. Each
 * worker keeps its loaded TypeScript/SDK module graph across healthy plugins
 * and recycles immediately whenever an inspection fails or its worker exits,
 * preserving per-plugin failure isolation without cold-booting tsx per plugin.
 */
export async function mapWithTypescriptModuleInspectionWorkers<T, R>(
  values: readonly T[],
  maxConcurrent: number,
  map: (value: T, index: number) => Promise<R>,
  options: Readonly<{ shouldRecycleWorker?: (result: R) => boolean }> = {},
): Promise<readonly R[]> {
  if (!Number.isInteger(maxConcurrent) || maxConcurrent < 1) {
    throw new Error('TypeScript inspection concurrency must be a positive integer');
  }
  const results = new Array<R>(values.length);
  let nextIndex = 0;
  const workerCount = Math.min(maxConcurrent, values.length);
  await Promise.all(Array.from({ length: workerCount }, async () => {
    let session: TypescriptModuleInspectionSession | null = null;
    const closeSession = async () => {
      const active = session;
      session = null;
      if (active) await active.close().catch(() => undefined);
    };
    try {
      while (nextIndex < values.length) {
        const index = nextIndex;
        nextIndex += 1;
        if (!session || session.isClosed()) {
          await closeSession();
          session = createTypescriptModuleInspectionSession();
        }
        try {
          const result = await activeInspectionSession.run(session, () => map(values[index] as T, index));
          results[index] = result;
          if (session.isClosed() || options.shouldRecycleWorker?.(result)) {
            await closeSession();
          }
        } catch (error) {
          await closeSession();
          throw error;
        }
      }
    } finally {
      await closeSession();
    }
  }));
  return Object.freeze(results);
}
