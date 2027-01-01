import type { CommandContext } from '@/cli/commandRegistry';
import { argvBeforeOptionTerminator } from '@/cli/commands/shared/argvFlags';
import { STATUS_USAGE } from './statusHelp';
import { handleServiceRepairCliCommand } from './service/repair/handleServiceRepairCliCommand';

export async function handleStatusCliCommand(context: CommandContext): Promise<void> {
  const optionArgs = argvBeforeOptionTerminator(context.args);
  if (optionArgs.includes('--help') || optionArgs.includes('-h')) { console.log(STATUS_USAGE); return; }
  if (optionArgs.includes('--yes')) {
    throw new Error('happier status is read-only. Use `happier doctor repair --yes` to apply repairs.');
  }

  await handleServiceRepairCliCommand({
    argv: ['repair', '--report-only', ...context.args.slice(1)],
    commandPath: 'happier status',
  });
}
