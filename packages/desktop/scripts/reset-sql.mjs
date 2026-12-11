import {
  clearPaths,
  stellaSqlitePaths,
  stellaStatePath,
} from './lib/dev-reset.mjs';

const main = async () => {
  await clearPaths(stellaSqlitePaths, { recursive: false });

  console.log(
    [
      '[reset-sql] Removed Stella SQLite under ~/.stella (stella.sqlite + -shm + -wal).',
      `Target: ${stellaStatePath}`,
    ].filter(Boolean).join('\n'),
  );
};

await main();
