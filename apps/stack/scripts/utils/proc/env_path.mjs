export function readEnvPath(env) {
  if (!env || typeof env !== 'object') return '';
  if (typeof env.PATH === 'string') return env.PATH;
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === 'path' && typeof value === 'string') {
      return value;
    }
  }
  return '';
}

export function writeEnvPath(env, value) {
  for (const key of Object.keys(env)) {
    if (key !== 'PATH' && key.toLowerCase() === 'path') {
      delete env[key];
    }
  }
  env.PATH = String(value ?? '');
  return env;
}

export function normalizeEnvPath(env) {
  return writeEnvPath(env, readEnvPath(env));
}

function insertPathEntry(env, entry, prepend, delimiter) {
  const candidate = String(entry ?? '').trim();
  if (!candidate) return env;
  const current = String(env.PATH ?? '')
    .split(delimiter)
    .map((value) => value.trim())
    .filter((value) => value && value !== candidate);
  env.PATH = (prepend ? [candidate, ...current] : [...current, candidate]).join(delimiter);
  return env;
}

export function prependPathEntry(env, entry, { platform = process.platform } = {}) {
  return insertPathEntry(env, entry, true, platform === 'win32' ? ';' : ':');
}

export function appendPathEntry(env, entry, { platform = process.platform } = {}) {
  return insertPathEntry(env, entry, false, platform === 'win32' ? ';' : ':');
}
