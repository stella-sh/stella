import { execFileSync } from 'node:child_process';
import {
  clearPaths,
  stellaStatePath,
  stellaStateRuntimePaths,
} from './lib/dev-reset.mjs';

const macPermissionBundleIds = ['com.stella.app.dev', 'com.stella.app'];
const macPermissionServices = [
  'Accessibility',
  'ScreenCapture',
  'ListenEvent',
  'SystemPolicyAllFiles',
];

const resetMacPermissions = () => {
  if (process.platform !== 'darwin') return [];

  const resetPairs = [];

  for (const service of macPermissionServices) {
    if (service === 'ScreenCapture') {
      try {
        execFileSync('tccutil', ['reset', service], { stdio: 'ignore' });
        resetPairs.push(`${service}:ALL_APPS`);
      } catch {}
      continue;
    }

    for (const bundleId of macPermissionBundleIds) {
      try {
        execFileSync('tccutil', ['reset', service, bundleId], { stdio: 'ignore' });
        resetPairs.push(`${service}:${bundleId}`);
      } catch {}
    }
  }

  return resetPairs;
};

const main = async () => {
  const includePermissions = process.argv.slice(2).includes('--with-permissions');

  await clearPaths([
    ...stellaStateRuntimePaths,
  ]);

  const resetPairs = includePermissions ? resetMacPermissions() : [];

  console.log(
    [
      '[reset] Stella desktop dev environment reset.',
      `Cleared ${stellaStatePath}`,
      includePermissions && process.platform === 'darwin'
        ? resetPairs.length > 0
          ? `Reset macOS TCC permissions for ${resetPairs.join(', ')}`
          : `Attempted macOS TCC reset for ${macPermissionServices.join(', ')} on ${macPermissionBundleIds.join(', ')}`
        : '',
    ].filter(Boolean).join('\n'),
  );
};

await main();
