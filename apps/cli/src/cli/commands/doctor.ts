import { killRunawayHappyProcesses } from '@/daemon/doctor';
import { runDoctorCommand } from '@/ui/doctor';
import { buildDoctorSnapshot } from '@/ui/doctorSnapshot';
import { handleServiceRepairCliCommand } from './serviceRepair/handleServiceRepairCliCommand';

import type { CommandContext } from '@/cli/commandRegistry';
import { argvBeforeOptionTerminator } from '@/cli/commands/shared/argvFlags';
import { writeJsonStdout } from '@/cli/output/jsonEnvelope';

export async function handleDoctorCliCommand(context: CommandContext): Promise<void> {
  const args = context.args;
  const optionArgs = argvBeforeOptionTerminator(args);

  if (optionArgs.includes('--help') || optionArgs.includes('-h')) {
    console.log(`happier doctor - Diagnose and troubleshoot this computer

Usage:
  happier doctor [--json]  Show diagnostics as text or JSON
  happier doctor repair    Inspect and repair automatic startup
  happier doctor clean     Clean up runaway Happier processes`);
    return;
  }

  if (args[1] === 'repair') {
    await handleServiceRepairCliCommand({
      argv: ['repair', ...args.slice(2)],
      commandPath: 'happier doctor',
    });
    return;
  }

  if (args[1] === 'clean') {
    const result = await killRunawayHappyProcesses();
    console.log(`Cleaned up ${result.killed} runaway processes`);
    if (result.errors.length > 0) {
      console.log('Errors:', result.errors);
    }
    process.exit(0);
  }

  if (args.includes('--json')) {
    const snapshot = await buildDoctorSnapshot();
    await writeJsonStdout(snapshot, { pretty: true });
    return;
  }

  await runDoctorCommand();
}
