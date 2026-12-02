import { spawnSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { withTempDir } from '../../src/testkit/fs/tempDir';
import { resolveCliTestLaunchSpec } from '../../src/testkit/process/cliLaunchSpec';
import { sanitizeCliTestEnv } from '../../src/testkit/process/cliTestEnv';

const targets = [
  { target: 'agy', options: ['--profile', '--paste', '--no-open', '--import', '--source', 'acp'] },
  { target: 'claude', options: ['--profile', '--setup-token', '--oauth', '--api-key', '--no-open', '--timeout', '--import', '--source'] },
  { target: 'codex', options: ['--profile', '--oauth', '--api-key', '--paste', '--device', '--no-open', '--timeout', '--import', '--source'] },
  { target: 'gemini', options: ['--profile', '--paste', '--no-open', '--timeout'] },
  { target: 'github', options: ['--profile', '--token'] },
  { target: 'status', options: ['--all'] },
];

const cases = targets.flatMap(({ target, options }) => ['--help', '-h'].map((flag) => ({
  args: [target, flag], target, options,
}))).concat({
  args: ['antigravity', '--import', '--source', '--help'], target: 'agy', options: ['--import', '--source'],
}, {
  args: ['codex', '--device', '-h'], target: 'codex', options: ['--device'],
});

describe('happier connect target help', () => {
  it.each(cases)('prints usage for $args without starting authentication or making requests', async ({ args, target, options }) => {
    await withTempDir({ prefix: 'happier-connect-help-' }, async ({ dir }) => {
      const serverId = 'connect-help-test';
      const serverUrl = 'http://connect-help.invalid';
      const credentialDir = join(dir, 'servers', serverId);
      await mkdir(credentialDir, { recursive: true });
      await writeFile(join(credentialDir, 'access.key'), JSON.stringify({ token: 'synthetic-test-token', encryption: null }));

      // Force the interactive startup path and record I/O attempts even if the CLI catches the error.
      const guardPath = join(dir, 'guard.cjs');
      await writeFile(guardPath, `
        Object.defineProperty(process.stderr, 'isTTY', { value: true });
        function unexpectedIO() {
          process.stderr.write('Unexpected network or subprocess activity\\n');
          throw new Error('Unexpected I/O during connect help');
        }
        globalThis.fetch = unexpectedIO;
        require('node:net').Socket.prototype.connect = unexpectedIO;
        require('node:net').Server.prototype.listen = unexpectedIO;
        require('node:child_process').ChildProcess.prototype.spawn = unexpectedIO;
      `);

      const env = sanitizeCliTestEnv(process.env);
      const launch = await resolveCliTestLaunchSpec({ testDir: dir, env }, { preparedDistSnapshotOnly: true });
      const result = spawnSync(launch.command, ['--no-warnings', '--require', guardPath, ...launch.args, 'connect', ...args], {
        cwd: launch.cwd,
        env: {
          ...env,
          ...launch.env,
          FORCE_COLOR: '0',
          HAPPIER_ACTIVE_SERVER_ID: serverId,
          HAPPIER_HOME_DIR: dir,
          HAPPIER_SERVER_URL: serverUrl,
          HAPPIER_LOCAL_SERVER_URL: serverUrl,
          HAPPIER_PUBLIC_SERVER_URL: serverUrl,
          HAPPIER_WEBAPP_URL: serverUrl,
          HAPPIER_CLI_UPDATE_CHECK: '1',
          HAPPIER_CLI_UPDATE_CHECK_SPAWNED: '0',
          HAPPIER_WINDOWS_UTF8_CODEPAGE: '0',
        },
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 30_000,
      });

      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).toBe('');
      expect(result.stdout).toMatch(new RegExp(`^Usage: happier connect ${target}(?: |$)`, 'm'));
      for (const option of options) expect(result.stdout).toContain(option);
      expect(result.stdout).not.toMatch(/Connecting .+ to Happier cloud|Signing in to |Open this URL in a browser|[?&]client_id=|Enter this code:|^Paste [^\n]+:/im);
    });
  });
});
