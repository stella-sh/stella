export type ExecutionPlacementEligibilityInput = {
  started: boolean;
  hostReady: boolean;
  deviceIdentity:
    | { deviceId?: string | null; publicKey?: string | null }
    | null
    | undefined;
  hasDatabase: boolean;
  hasConnectedAccount: boolean | undefined;
  cloudSyncEnabled: boolean | undefined;
  authToken: string | null;
  backendUrl: string | null;
  canSignDeviceInput: boolean;
};

export const executionPlacementMissing = (
  input: ExecutionPlacementEligibilityInput,
): string[] => {
  const missing: string[] = [];
  if (!input.started) missing.push("started");
  if (!input.hostReady) missing.push("hostReady");
  if (!input.deviceIdentity?.deviceId || !input.deviceIdentity?.publicKey) missing.push("deviceIdentity");
  if (!input.canSignDeviceInput) missing.push("signer");
  if (!input.hasDatabase) missing.push("database");
  if (!input.hasConnectedAccount) missing.push("connectedAccount");
  if (!input.cloudSyncEnabled) missing.push("cloudSync");
  if (!input.authToken) missing.push("authToken");
  if (!input.backendUrl) missing.push("backendUrl");
  return missing;
};

export const isExecutionPlacementEligible = (
  input: ExecutionPlacementEligibilityInput,
): boolean =>
  Boolean(
    input.started &&
      input.hostReady &&
      input.deviceIdentity?.deviceId &&
      input.deviceIdentity?.publicKey &&
      input.canSignDeviceInput &&
      input.hasDatabase &&
      input.hasConnectedAccount &&
      input.cloudSyncEnabled &&
      input.authToken &&
      input.backendUrl,
  );
