import assert from 'node:assert/strict';
import test from 'node:test';
import {
  appendPathEntry,
  normalizeEnvPath,
  prependPathEntry,
  readEnvPath,
  writeEnvPath,
} from './env_path.mjs';

test('readEnvPath reads case-insensitive Path keys and prefers explicit PATH over Path', () => {
  assert.equal(readEnvPath({ Path: 'C:\\npm\\prefix;C:\\Windows\\System32' }), 'C:\\npm\\prefix;C:\\Windows\\System32');
  assert.equal(readEnvPath({ path: 'C:\\npm\\prefix' }), 'C:\\npm\\prefix');
  assert.equal(
    readEnvPath({ Path: 'C:\\Windows\\System32', PATH: 'C:\\custom\\bin;C:\\Windows\\System32' }),
    'C:\\custom\\bin;C:\\Windows\\System32',
  );
  assert.equal(readEnvPath({ Path: 'C:\\Windows\\System32', PATH: '' }), '');
  assert.equal(readEnvPath({ PATH: undefined, Path: 'C:\\npm\\prefix' }), 'C:\\npm\\prefix');
  assert.equal(readEnvPath({}), '');
});

test('writeEnvPath and normalizeEnvPath collapse Windows path key variants to one PATH key', () => {
  const env = { Path: 'C:\\npm\\prefix;C:\\Windows\\System32', path: 'C:\\ignored', OTHER: '1' };
  normalizeEnvPath(env);
  assert.deepEqual(env, { PATH: 'C:\\npm\\prefix;C:\\Windows\\System32', OTHER: '1' });

  writeEnvPath(env, 'C:\\override');
  assert.deepEqual(env, { PATH: 'C:\\override', OTHER: '1' });
});

test('prependPathEntry and appendPathEntry retain search order around the moved entry', () => {
  const env = { Path: 'C:\\npm\\prefix;C:\\Program Files\\nodejs;C:\\Windows\\System32' };
  normalizeEnvPath(env);
  prependPathEntry(env, 'C:\\Program Files\\nodejs', { platform: 'win32' });
  assert.deepEqual(Object.keys(env), ['PATH']);
  assert.equal(env.PATH, 'C:\\Program Files\\nodejs;C:\\npm\\prefix;C:\\Windows\\System32');

  prependPathEntry(env, 'D:\\repo\\node_modules\\.bin', { platform: 'win32' });
  assert.equal(
    env.PATH,
    'D:\\repo\\node_modules\\.bin;C:\\Program Files\\nodejs;C:\\npm\\prefix;C:\\Windows\\System32',
  );

  appendPathEntry(env, 'C:\\npm\\prefix', { platform: 'win32' });
  assert.equal(
    env.PATH,
    'D:\\repo\\node_modules\\.bin;C:\\Program Files\\nodejs;C:\\Windows\\System32;C:\\npm\\prefix',
  );
});
