import { promises as fs } from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';

export const stellaStatePath = resolve(
  process.env.STELLA_DATA_DIR?.trim() || resolve(homedir(), '.stella'),
);

export const stellaSqlitePaths = [
  'stella.sqlite',
  'stella.sqlite-shm',
  'stella.sqlite-wal',
  'stella.sqlite.compact',
  'stella.sqlite.compact-journal',
  'stella.sqlite.compact-taking',
  'stella.sqlite.compacting',
  'stella.sqlite.compacting-journal',
  'stella-runs.sqlite',
  'stella-runs.sqlite-shm',
  'stella-runs.sqlite-wal',
].map((relativePath) => resolve(stellaStatePath, relativePath));

export const stellaStateRuntimePaths = [
  'office-previews',
  'raw',
  'tmp',
  'skills/user-profile',
  'device.json',
  'local-scheduler.json',
  'preferences.json',
  'ui-state.json',
  'stella.sqlite',
  'stella.sqlite-shm',
  'stella.sqlite-wal',
  'stella.sqlite.compact',
  'stella.sqlite.compact-journal',
  'stella.sqlite.compact-taking',
  'stella.sqlite.compacting',
  'stella.sqlite.compacting-journal',
  'stella-runs.sqlite',
  'stella-runs.sqlite-shm',
  'stella-runs.sqlite-wal',
].map((relativePath) => resolve(stellaStatePath, relativePath));

export const clearPaths = async (paths, options = { recursive: true }) => {
  await Promise.allSettled(
    paths.map((targetPath) =>
      fs.rm(targetPath, {
        recursive: options.recursive,
        force: true,
      }),
    ),
  );
};
