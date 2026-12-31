import { execFileSync } from 'node:child_process';
import { mkdtempSync, renameSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export function createSystemdJournalFile(maxBytes: number) {
    const directory = mkdtempSync(join(tmpdir(), 'happier-service-journal-'));
    const file = join(directory, 'service.journal');
    const unit = 'happier-journal-fixture.service';
    let sequence = 0;
    const write = (target: string, lines: readonly string[]) => {
        const input = lines.map(line => {
            const index = ++sequence;
            return `__REALTIME_TIMESTAMP=${1_800_000_000_000_000 + index}\n__MONOTONIC_TIMESTAMP=${index}\n`
                + `_MACHINE_ID=2233445566778899aabbccddeeff0011\n_BOOT_ID=112233445566778899aabbccddeeff00\n_SYSTEMD_UNIT=${unit}\nMESSAGE=${line}\n\n`;
        }).join('');
        execFileSync('/usr/lib/systemd/systemd-journal-remote', ['--split-mode=none', `--output=${target}`, '-'], { input, stdio: 'pipe' });
        // The offline importer uses mmap. Ask the native watcher to sample the
        // imported bytes even when that write did not emit a notification.
        const now = new Date();
        utimesSync(target, now, now);
    };
    const dispose = () => rmSync(directory, { recursive: true });
    try {
        write(file, ['oldest journal line', ...Array.from({ length: 24 }, (_, index) => `entry ${index}: ${'x'.repeat(maxBytes / 16)}`)]);
    } catch (error) {
        dispose();
        throw error;
    }
    return {
        directory, file, unit, dispose,
        append: (...lines: string[]) => write(file, lines),
        replace(line: string) {
            const replacement = join(directory, 'replacement.journal');
            write(replacement, [line]);
            renameSync(replacement, file);
        },
    };
}
