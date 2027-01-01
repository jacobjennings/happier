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

export function prependPathEntry(env, entry, { platform = process.platform } = {}) {
  const candidate = String(entry ?? '').trim();
  if (!candidate) return env;
  const delimiter = platform === 'win32' ? ';' : ':';
  const current = readEnvPath(env)
    .split(delimiter)
    .map((value) => String(value ?? '').trim())
    .filter(Boolean);
  const isSameEntry = platform === 'win32'
    ? (value) => value.toLowerCase() === candidate.toLowerCase()
    : (value) => value === candidate;
  return writeEnvPath(env, [candidate, ...current.filter((value) => !isSameEntry(value))].join(delimiter));
}

export function appendPathEntry(env, entry, { platform = process.platform } = {}) {
  const candidate = String(entry ?? '').trim();
  if (!candidate) return env;
  const delimiter = platform === 'win32' ? ';' : ':';
  const current = readEnvPath(env)
    .split(delimiter)
    .map((value) => String(value ?? '').trim())
    .filter(Boolean);
  const isSameEntry = platform === 'win32'
    ? (value) => value.toLowerCase() === candidate.toLowerCase()
    : (value) => value === candidate;
  return writeEnvPath(env, [...current.filter((value) => !isSameEntry(value)), candidate].join(delimiter));
}
