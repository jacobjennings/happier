import { parseAndStripTerminalRuntimeFlags, type TerminalRuntimeFlags } from '../terminal/runtime/terminalRuntimeFlags';
import { parseRuntimeContextPrefixArgs } from '../utils/env/runtimeContextArgv';
import { normalizeCliArgv } from './processArgs';

export { normalizeCliArgv, readCliProcessArgs } from './processArgs';

const STARTUP_VALUE_FLAGS = new Set(['--api-token', '--config', '--server', '--server-url', '--local-server-url', '--webapp-url']);

/** Locate the command for startup policy before dispatch applies global options. */
export function readStartupCommandArgs(argv: readonly string[]): readonly string[] {
  const { args } = parseRuntimeContextPrefixArgs(argv);
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (!arg) continue;
    if (!arg.startsWith('-')) return args.slice(index);
    if (arg === '--') break;
    const next = args[index + 1];
    if (STARTUP_VALUE_FLAGS.has(arg) || (/^-[A-Za-z]$/.test(arg) && next && !next.startsWith('-'))) index += 1;
  }
  return [];
}

export function parseCliArgs(argv: string[]): Readonly<{
  args: string[];
  terminalRuntime: TerminalRuntimeFlags | null;
}> {
  const { args } = parseRuntimeContextPrefixArgs(normalizeCliArgv(argv));
  const parsed = parseAndStripTerminalRuntimeFlags(args);
  return { args: parsed.argv, terminalRuntime: parsed.terminal };
}
