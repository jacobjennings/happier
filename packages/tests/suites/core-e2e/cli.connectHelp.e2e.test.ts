import { spawnSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';

import { withTempDir } from '../../src/testkit/fs/tempDir';
import { resolveCliTestLaunchSpec } from '../../src/testkit/process/cliLaunchSpec';
import { sanitizeCliTestEnv } from '../../src/testkit/process/cliTestEnv';

it('prints connect help from local declarations without accessing credentials or the network', async () => {
  await withTempDir({ prefix: 'happier-connect-help-' }, async ({ dir }) => {
    const guard = join(dir, 'guard.cjs');
    await writeFile(guard, `
      Object.defineProperty(process.stderr, 'isTTY', { value: true });
      function blocked() {
        process.stderr.write('Unexpected I/O during connect help\\n');
        throw new Error('Unexpected I/O during connect help');
      }
      globalThis.fetch = blocked;
      require('node:net').Socket.prototype.connect = blocked;
      require('node:net').Server.prototype.listen = blocked;
      // The source launch fallback starts esbuild's local compiler service; any other child is I/O.
      const children = require('node:child_process').ChildProcess.prototype;
      const spawn = children.spawn;
      children.spawn = function (options) {
        const program = String(options.file).split(/[\\\\/]/).at(-1);
        if ((program === 'esbuild' || program === 'esbuild.exe') && options.args.some((arg) => arg.startsWith('--service='))) {
          return spawn.call(this, options);
        }
        return blocked();
      };
      const fs = require('node:fs');
      for (const api of [fs, fs.promises]) {
        // Configuration only checks and tightens the key file's mode at startup; reading it is the credential access.
        for (const method of ['readFile', 'readFileSync', 'open', 'openSync']) {
          const original = api[method];
          if (typeof original !== 'function') continue;
          api[method] = function (path, ...args) {
            if (String(path).split(/[\\\\/]/).at(-1) === 'access.key') blocked();
            return original.call(this, path, ...args);
          };
        }
      }
      require('node:module').syncBuiltinESMExports();
    `);
    const env = sanitizeCliTestEnv(process.env);
    const launch = await resolveCliTestLaunchSpec({ testDir: dir, env }, { snapshotDir: join(dir, 'cli-snapshot') });
    const run = (...args: string[]): string => {
      const result = spawnSync(launch.command, ['--require', guard, ...launch.args, ...args], {
        cwd: launch.cwd,
        env: {
          ...env,
          ...launch.env,
          FORCE_COLOR: '0',
          HAPPIER_HOME_DIR: dir,
          HAPPIER_SERVER_URL: 'https://connect-help.invalid',
          HAPPIER_WEBAPP_URL: 'https://connect-help.invalid',
          HAPPIER_TOKEN: 'unused-invalid-token',
          HAPPIER_CLI_UPDATE_CHECK: '1',
          HAPPIER_CLI_UPDATE_CHECK_SPAWNED: '0',
          HAPPIER_WINDOWS_UTF8_CODEPAGE: '0',
        },
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 30_000,
      });
      expect(result.error).toBeUndefined();
      expect(result.status, `${args.join(' ')}\n${result.stderr}`).toBe(0);
      expect(result.stderr).toBe('');
      return result.stdout;
    };
    const runHelp = (...args: string[]) => run('connect', ...args);

    const overview = runHelp('--help');
    const targets = [...overview.matchAll(/^  happier connect ([\w./-]+) +\S/gm)].map((match) => match[1]);
    expect(targets).toEqual(expect.arrayContaining(['antigravity', 'claude-subscription', 'openai-codex', 'gemini', 'github', 'status']));
    for (const target of targets) {
      for (const flag of ['--help', '-h']) {
        const output = runHelp(target, flag);
        expect(output).toContain(`Usage: happier connect ${target}`);
        expect(output).toContain(target === 'status' ? 'Show connection status' : '--account <id>');
      }
    }

    const antigravity = runHelp('antigravity', '--import', '--source', '--help');
    for (const option of ['--import', '--source <id>', 'acp, cli, cli-file', '--oauth', '--paste', '--no-open']) {
      expect(antigravity).toContain(option);
    }
    expect(runHelp('openai-codex', '--device', '-h')).toContain('--device');
    expect(runHelp('gemini', '-h')).toContain('service-account');
    expect(runHelp('github', '-h')).toContain('--token');
    expect(run('--server-url', 'https://connect-help.invalid', '--local-server-url', 'http://localhost:12345', 'connect', 'status', '-h')).toContain('Usage: happier connect status');
    await launch.cleanup?.();
  });
}, 240_000);
