"""Operator transport regressions. Run only through the scheduled runner."""
import importlib.util
import json
import os
import sys
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('fork_web', Path(__file__).with_name('web.py'))
web = importlib.util.module_from_spec(spec)
# Importing the operator must not leave generated files in a deployment checkout.
previous_bytecode_setting = sys.dont_write_bytecode
try:
    sys.dont_write_bytecode = True
    spec.loader.exec_module(web)
finally:
    sys.dont_write_bytecode = previous_bytecode_setting


class HarnessArtifactTransport(unittest.TestCase):
    def test_cpu_artifacts_come_from_the_host_selected_by_harness(self):
        # Fake only the process/SSH boundary. Exercise the real operator parser and transfer.
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            hosts = {'compute': {'ssh': 'worker@compute.example'},
                     'browser': {'ssh': 'worker@browser.example'}}
            config = root / 'config.env'
            config.write_text("HARNESS_HOSTS='" + json.dumps(hosts) + "'\n")
            harness = root / 'harness'
            harness.write_text('''#!/usr/bin/env python3
import json, os, sys
from pathlib import Path
Path(os.environ['INVOCATION']).write_text(json.dumps(sys.argv[1:]))
if os.environ['REPORT_PLACEMENT'] == 'yes':
    print('harness: CPU placement ' + json.dumps({'selected_host': os.environ['SELECTED_HOST']}))
if os.environ['REPORT_PLACEMENT'] == 'deadline':
    print('harness: CPU placement deadline exceeded before sync: {}')
    sys.exit(76)
print('BUILD_EXPORT=/remote/export.tar')
''')
            scp = root / 'scp'
            scp.write_text('''#!/usr/bin/env python3
import os, sys
from pathlib import Path
Path(os.environ['TRANSFER']).write_text(sys.argv[-2])
Path(sys.argv[-1]).write_bytes(b'complete export')
''')
            harness.chmod(0o755)
            scp.chmod(0o755)
            for role, selected, placement in [('cpu', 'compute', 'yes'), ('cpu', 'browser', 'yes'), ('browser', 'browser', 'no')]:
                with self.subTest(role=role, selected=selected), patch.dict(os.environ, {
                    'PATH': str(root) + os.pathsep + os.environ['PATH'],
                    'HARNESS_CONFIG': str(config), 'SELECTED_HOST': selected,
                    'REPORT_PLACEMENT': placement, 'INVOCATION': str(root / 'invocation'),
                    'TRANSFER': str(root / 'transfer'),
                }):
                    output = root / (role + '-' + selected) / 'export.tar'
                    web.harness_artifact(role, ['build-command'], 'BUILD_EXPORT=', output)
                    self.assertEqual(output.read_bytes(), b'complete export')
                    self.assertEqual((root / 'transfer').read_text(), hosts[selected]['ssh'] + ':/remote/export.tar')
                    self.assertEqual(json.loads((root / 'invocation').read_text())[:2], ['run', role])
            with patch.dict(os.environ, {
                'PATH': str(root) + os.pathsep + os.environ['PATH'],
                'HARNESS_CONFIG': str(config), 'SELECTED_HOST': 'browser',
                'REPORT_PLACEMENT': 'no', 'INVOCATION': str(root / 'invocation'),
                'TRANSFER': str(root / 'unexpected-transfer'),
            }):
                with self.assertRaises(ValueError):
                    web.harness_artifact('cpu', ['build-command'], 'BUILD_EXPORT=', root / 'missing' / 'export.tar')
                self.assertFalse((root / 'unexpected-transfer').exists())
            # A queue-deadline diagnostic is not a placement and must fail as a missing artifact.
            with patch.dict(os.environ, {
                'PATH': str(root) + os.pathsep + os.environ['PATH'],
                'HARNESS_CONFIG': str(config), 'SELECTED_HOST': 'browser',
                'REPORT_PLACEMENT': 'deadline', 'INVOCATION': str(root / 'invocation'),
                'TRANSFER': str(root / 'unexpected-transfer'),
            }):
                with self.assertRaisesRegex(ValueError, 'did not produce'):
                    web.harness_artifact('cpu', ['build-command'], 'BUILD_EXPORT=', root / 'missing' / 'export.tar')
                self.assertFalse((root / 'unexpected-transfer').exists())


class DeployBuildGate(unittest.TestCase):
    def test_deploy_invokes_harness_gate_and_refuses_without_green_build(self):
        sha = 'a' * 40
        args = type('Args', (), {'command': 'deploy', 'ready_timeout': 120})()
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            creds = root / 'creds.json'
            creds.write_text(json.dumps({'token': 'test-token'}))
            harness = root / 'harness'
            harness.write_text('''#!/usr/bin/env python3
import json, os, sys
from pathlib import Path
Path(os.environ['GATE_CALL']).write_text(json.dumps(sys.argv[1:]))
print('deploy refused: requested commit has no current green build', file=sys.stderr)
sys.exit(1)
''')
            harness.chmod(0o755)
            real_run = web.run

            jj_calls = []

            def fake_run(cmd, **kwargs):
                if cmd[0] == 'jj':
                    jj_calls.append(cmd)
                if cmd[:2] == ['jj', 'git']:
                    return type('Result', (), {'stdout': ''})()
                if cmd[:2] == ['jj', 'log']:
                    return type('Result', (), {'stdout': sha + '\n'})()
                if cmd[:2] == ['jj', 'diff']:
                    return type('Result', (), {'stdout': ''})()
                if cmd[:1] == ['scp']:
                    return type('Result', (), {'stdout': ''})()
                return real_run(cmd, **kwargs)

            base_env = {
                'PATH': str(root) + os.pathsep + os.environ['PATH'],
                'HAPPIER_DEPLOY_URL': 'https://happier.example.invalid',
                'HAPPIER_DEPLOY_SSH': 'deploy@example.invalid',
                'HAPPIER_DEPLOY_CREDENTIALS': str(creds),
                'GATE_CALL': str(root / 'gate.json'),
                'HARNESS_BUILD_COMMIT': sha,
                'HARNESS_DEPLOY_COMMIT': '',
            }
            with patch.object(web, 'run', side_effect=fake_run), patch.object(web, 'sessions', return_value=set()) as mock_sessions, patch.object(web, 'harness_artifact') as mock_artifact, patch.object(web, 'remote') as mock_remote, patch.object(web, 'verify') as mock_verify:
                with patch.dict(os.environ, base_env), patch.object(sys, 'argv', ['web.py', 'deploy']):
                    with self.assertRaises(web.subprocess.CalledProcessError):
                        web.deploy(args)
                mock_sessions.assert_not_called()
                mock_remote.assert_not_called()
                call = json.loads((root / 'gate.json').read_text())
                self.assertEqual(call[:4], ['deploy', 'happier', sha, '--'])

                (root / 'gate.json').unlink()
                with patch.dict(os.environ, {**base_env, 'HARNESS_DEPLOY_COMMIT': sha}), patch.object(sys, 'argv', ['web.py', 'deploy']):
                    web.deploy(args)
                self.assertFalse((root / 'gate.json').exists())
                # Once admitted, the inner deployment uses the exact pin without
                # fetching a newer main and re-entering the same build lock.
                self.assertEqual(jj_calls.count(['jj', 'git', 'fetch', '--remote', 'origin']), 1)
                self.assertIn(['jj', 'diff', '--from', sha, '--name-only'], jj_calls)
                mock_sessions.assert_called_once()
                mock_remote.assert_called_once()
                mock_verify.assert_called_once()
                self.assertEqual(mock_artifact.call_count, 2)


if __name__ == '__main__':
    unittest.main()
