// @ts-check

import { readFileSync } from 'node:fs';

/** @param {string | undefined} filePath */
export function readSourceCiChangedPaths(filePath) {
  if (!filePath) throw new Error('CHANGED_PATHS_FILE is required');
  const paths = JSON.parse(readFileSync(filePath, 'utf8'));
  if (!Array.isArray(paths) || paths.some((path) => typeof path !== 'string')) {
    throw new Error('CHANGED_PATHS_FILE must contain a JSON array of paths');
  }
  return paths;
}
