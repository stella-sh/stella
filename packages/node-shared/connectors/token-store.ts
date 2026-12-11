import { promises as fs } from "node:fs";
import path from "node:path";

import {
  deleteProtectedValue,
  protectValue,
  unprotectValue,
} from "../shared/protected-storage.js";
import { withFileMutex } from "../shared/file-mutex.js";
import { writePrivateFile } from "../shared/private-fs.js";
import {
  processIdentityIsLive,
  readProcessIdentity,
} from "../shared/process-identity.js";
import {
  CONNECTOR_APIS_FIELD,
  CONNECTOR_COMMANDS_FIELD,
  configuredApiConnectorsPath,
  configuredCommandsPath,
  readConfiguredEntriesStrict,
  referencedTokenKeys,
  writeConfiguredEntries,
  type ConnectorConfigEntry,
} from "./connector-config.js";

type TokenStore = {
  version: 2;
  tokens: Record<string, StoredConnectorTokenRecord>;
  revision?: number;
  revisions?: Record<string, number>;
  claims?: Record<string, PendingReference>;
  refreshing?: Record<string, RefreshLease>;
};

export type ConnectorCredentialProcess = { pid: number; identity: string | null };

type PendingReference = ConnectorCredentialProcess & { tokenKey: string };

type RefreshLease = ConnectorCredentialProcess & { lease: string; startedAt: number };

import { CONNECTOR_CREDENTIAL_AUTHORITY } from "./token-store-authority.js";

export { CONNECTOR_CREDENTIAL_AUTHORITY };

let ownIdentity: string | null | undefined;

export const thisConnectorCredentialProcess = (): ConnectorCredentialProcess => {
  if (ownIdentity === undefined) ownIdentity = readProcessIdentity(process.pid);
  return { pid: process.pid, identity: ownIdentity };
};

const processIsLive = (owner: ConnectorCredentialProcess) =>
  processIdentityIsLive(owner.pid, owner.identity);

const newId = () =>
  `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`;

type StoredConnectorTokenRecord = {
  valueProtected: string;
  expiresAt?: number;
  clientId?: string;
  tokenEndpoint?: string;
  resourceUrl?: string;
  scopes?: string[];
};

export type ConnectorTokenPayload = {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number;
  clientId?: string;
  tokenEndpoint?: string;
  tokenExchange?: {
    type: "backend";
    endpoint: string;
    provider: string;
  };
  resourceUrl?: string;
  scopes?: string[];
};

export type StoredConnectorToken = {
  payload: ConnectorTokenPayload | null;
  revision: number;
};

export type ConnectorTokenSaveResult = StoredConnectorToken & { committed: boolean };

const CONNECTOR_TOKEN_SCOPE_PREFIX = "connector-token";

const tokenFile = (stellaAppDir: string) =>
  path.join(stellaAppDir, "connectors", ".credentials.json");

const credentialScope = (tokenKey: string) =>
  `${CONNECTOR_TOKEN_SCOPE_PREFIX}:${tokenKey.trim().toLowerCase()}`;

const emptyStore = (): TokenStore => ({ version: 2, tokens: {} });

const isTokenStore = (value: unknown): value is TokenStore =>
  Boolean(
    value &&
      typeof value === "object" &&
      (value as TokenStore).version === 2 &&
      (value as TokenStore).tokens &&
      typeof (value as TokenStore).tokens === "object",
  );

const parseTokenStore = (raw: string): TokenStore | null => {
  try {
    const parsed: unknown = JSON.parse(raw);
    return isTokenStore(parsed) ? parsed : null;
  } catch {
    return null;
  }
};

const readTokenStoreRaw = async (stellaAppDir: string): Promise<string | null> => {
  try {
    return await fs.readFile(tokenFile(stellaAppDir), "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
};

export const withConnectorCredentialAuthority = <T>(
  stellaAppDir: string,
  run: () => Promise<T>,
) => withFileMutex(`${tokenFile(stellaAppDir)}.lock`, run);

const withTokenStoreLock = withConnectorCredentialAuthority;

const readTokenStoreLocked = async (stellaAppDir: string): Promise<TokenStore> => {
  const raw = await readTokenStoreRaw(stellaAppDir);
  if (raw === null) return emptyStore();
  const store = parseTokenStore(raw);
  if (store) return store;
  const file = tokenFile(stellaAppDir);
  const quarantined = `${file}.corrupt-${Date.now()}`;
  await fs.rename(file, quarantined);
  console.warn("[connectors] Moved an unreadable credential store aside.", {
    quarantined: path.basename(quarantined),
    bytes: raw.length,
  });
  return emptyStore();
};

const readTokenStore = async (stellaAppDir: string): Promise<TokenStore> => {
  const raw = await readTokenStoreRaw(stellaAppDir);
  if (raw === null) return emptyStore();
  return (
    parseTokenStore(raw) ??
    (await withTokenStoreLock(stellaAppDir, () => readTokenStoreLocked(stellaAppDir)))
  );
};

const updateTokenStore = <T>(
  stellaAppDir: string,
  edit: (store: TokenStore) => { result: T; changed: boolean },
): Promise<T> =>
  withTokenStoreLock(stellaAppDir, async () => {
    const store = await readTokenStoreLocked(stellaAppDir);
    const { result, changed } = edit(store);
    if (changed) {
      await writePrivateFile(
        tokenFile(stellaAppDir),
        `${JSON.stringify(store, null, 2)}\n`,
      );
    }
    return result;
  });

const pruneDeadHolders = (store: TokenStore): boolean => {
  let changed = false;
  for (const [id, claim] of Object.entries(store.claims ?? {})) {
    if (!processIsLive(claim)) {
      delete store.claims![id];
      changed = true;
    }
  }
  for (const [tokenKey, lease] of Object.entries(store.refreshing ?? {})) {
    if (!processIsLive(lease)) {
      delete store.refreshing![tokenKey];
      changed = true;
    }
  }
  return changed;
};

const revisionOf = (store: TokenStore, tokenKey: string) =>
  store.revisions?.[tokenKey] ?? 0;

const advanceRevision = (store: TokenStore, tokenKey: string) => {
  const revisions = (store.revisions ??= {});
  const next =
    Math.max(store.revision ?? 0, 0, ...Object.values(revisions)) + 1;
  store.revision = next;
  revisions[tokenKey] = next;
  return next;
};

const decodeTokenPayload = (
  tokenKey: string,
  record?: StoredConnectorTokenRecord,
): ConnectorTokenPayload | null => {
  if (!record?.valueProtected) return null;
  try {
    const raw = unprotectValue(credentialScope(tokenKey), record.valueProtected);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as ConnectorTokenPayload;
    if (parsed?.accessToken) return parsed;
  } catch {}
  return null;
};

const entryOf = (store: TokenStore, tokenKey: string): StoredConnectorToken => ({
  payload: decodeTokenPayload(tokenKey, store.tokens[tokenKey]),
  revision: revisionOf(store, tokenKey),
});

export const readStoredConnectorTokenEntry = async (
  stellaAppDir: string,
  tokenKey: string,
): Promise<StoredConnectorToken> =>
  entryOf(await readTokenStore(stellaAppDir), tokenKey);

export const readStoredConnectorToken = async (
  stellaAppDir: string,
  tokenKey: string,
): Promise<ConnectorTokenPayload | null> =>
  (await readStoredConnectorTokenEntry(stellaAppDir, tokenKey)).payload;

export type ConnectorTokenCommit =
  | { kind: "sign-in" }
  | { kind: "refresh"; expectedRevision: number; lease: string };

export const writeStoredConnectorToken = async (
  stellaAppDir: string,
  tokenKey: string,
  payload: ConnectorTokenPayload,
  commit: ConnectorTokenCommit,
): Promise<ConnectorTokenSaveResult> => {
  const valueProtected = protectValue(credentialScope(tokenKey), JSON.stringify(payload));
  const outcome = await updateTokenStore<{
    saved: ConnectorTokenSaveResult;
    replaced?: string;
  }>(stellaAppDir, (store) => {
    const existing = store.tokens[tokenKey];
    if (
      commit.kind === "refresh" &&
      (!existing ||
        revisionOf(store, tokenKey) !== commit.expectedRevision ||
        store.refreshing?.[tokenKey]?.lease !== commit.lease)
    ) {
      return {
        result: { saved: { committed: false, ...entryOf(store, tokenKey) } },
        changed: false,
      };
    }
    store.tokens[tokenKey] = {
      valueProtected,
      ...(payload.expiresAt ? { expiresAt: payload.expiresAt } : {}),
      ...(payload.clientId ? { clientId: payload.clientId } : {}),
      ...(payload.tokenEndpoint ? { tokenEndpoint: payload.tokenEndpoint } : {}),
      ...(payload.resourceUrl ? { resourceUrl: payload.resourceUrl } : {}),
      ...(payload.scopes?.length ? { scopes: payload.scopes } : {}),
    };
    const revision = advanceRevision(store, tokenKey);
    if (commit.kind === "refresh") delete store.refreshing![tokenKey];
    return {
      result: {
        saved: { committed: true, payload, revision },
        replaced: existing?.valueProtected,
      },
      changed: true,
    };
  });
  if (outcome.replaced && outcome.replaced !== valueProtected) {
    deleteProtectedValue(credentialScope(tokenKey), outcome.replaced);
  }
  return outcome.saved;
};

export const deleteStoredConnectorTokens = async (
  stellaAppDir: string,
  tokenKeys: Iterable<string | undefined>,
): Promise<void> => {
  const keys = [...new Set([...tokenKeys].filter((key): key is string => Boolean(key)))];
  if (keys.length === 0) return;
  const removed = await updateTokenStore(stellaAppDir, (store) => {
    const dropped: Array<[string, string]> = [];
    for (const key of keys) {
      const existing = store.tokens[key];
      if (!existing) continue;
      dropped.push([key, existing.valueProtected]);
      delete store.tokens[key];
      if (store.refreshing) delete store.refreshing[key];
      advanceRevision(store, key);
    }
    return { result: dropped, changed: dropped.length > 0 };
  });
  for (const [key, valueProtected] of removed) {
    deleteProtectedValue(credentialScope(key), valueProtected);
  }
};

export const claimConnectorTokenReference = (
  stellaAppDir: string,
  tokenKey: string,
  owner: ConnectorCredentialProcess,
): Promise<string> =>
  updateTokenStore(stellaAppDir, (store) => {
    pruneDeadHolders(store);
    const id = newId();
    (store.claims ??= {})[id] = { tokenKey, pid: owner.pid, identity: owner.identity };
    return { result: id, changed: true };
  });

export const releaseConnectorTokenReference = (
  stellaAppDir: string,
  claimId: string,
): Promise<void> =>
  updateTokenStore(stellaAppDir, (store) => {
    const pruned = pruneDeadHolders(store);
    const held = Boolean(store.claims?.[claimId]);
    if (held) delete store.claims![claimId];
    return { result: undefined, changed: held || pruned };
  });

export type ConnectorRefreshTurn = StoredConnectorToken &
  ({ admitted: true; lease: string } | { admitted: false });

export const beginConnectorTokenRefresh = (
  stellaAppDir: string,
  tokenKey: string,
  owner: ConnectorCredentialProcess,
): Promise<ConnectorRefreshTurn> =>
  updateTokenStore<ConnectorRefreshTurn>(stellaAppDir, (store) => {
    const pruned = pruneDeadHolders(store);
    const entry = entryOf(store, tokenKey);
    if (!store.tokens[tokenKey]) return { result: { ...entry, admitted: false }, changed: pruned };
    const holder = store.refreshing?.[tokenKey];
    if (holder && !(holder.pid === owner.pid && holder.identity === owner.identity)) {
      return { result: { ...entry, admitted: false }, changed: pruned };
    }
    const lease = newId();
    (store.refreshing ??= {})[tokenKey] = {
      lease,
      pid: owner.pid,
      identity: owner.identity,
      startedAt: Date.now(),
    };
    return { result: { ...entry, admitted: true, lease }, changed: true };
  });

export const endConnectorTokenRefresh = (
  stellaAppDir: string,
  tokenKey: string,
  lease: string,
): Promise<void> =>
  updateTokenStore(stellaAppDir, (store) => {
    const pruned = pruneDeadHolders(store);
    const held = store.refreshing?.[tokenKey]?.lease === lease;
    if (held) delete store.refreshing![tokenKey];
    return { result: undefined, changed: held || pruned };
  });

export type ConnectorRemoval = {
  removedCommands: unknown[];
  removedApis: unknown[];
  deletedTokenKeys: string[];
};

export const removeConnectorAndUnreferencedTokens = (
  stellaAppDir: string,
  id: string,
): Promise<ConnectorRemoval> =>
  withTokenStoreLock(stellaAppDir, async () => {
    const commandsPath = configuredCommandsPath(stellaAppDir);
    const apisPath = configuredApiConnectorsPath(stellaAppDir);
    const commands = readConfiguredEntriesStrict<ConnectorConfigEntry>(commandsPath, CONNECTOR_COMMANDS_FIELD);
    const apis = readConfiguredEntriesStrict<ConnectorConfigEntry>(apisPath, CONNECTOR_APIS_FIELD);
    const removedCommands = commands.filter((entry) => entry.id === id);
    const removedApis = apis.filter((entry) => entry.id === id);
    if (removedCommands.length === 0 && removedApis.length === 0) {
      return { removedCommands, removedApis, deletedTokenKeys: [] };
    }
    const remainingCommands = commands.filter((entry) => entry.id !== id);
    const remainingApis = apis.filter((entry) => entry.id !== id);
    const store = await readTokenStoreLocked(stellaAppDir);
    if (removedCommands.length > 0) {
      await writeConfiguredEntries(commandsPath, CONNECTOR_COMMANDS_FIELD, remainingCommands);
    }
    if (removedApis.length > 0) {
      await writeConfiguredEntries(apisPath, CONNECTOR_APIS_FIELD, remainingApis);
    }
    let changed = pruneDeadHolders(store);
    const stillUsed = referencedTokenKeys(remainingCommands, remainingApis);
    for (const claim of Object.values(store.claims ?? {})) stillUsed.add(claim.tokenKey);
    const candidates = new Set(
      [...removedCommands, ...removedApis]
        .map((entry) => entry.auth?.tokenKey)
        .filter((key): key is string => Boolean(key) && !stillUsed.has(key!)),
    );
    const dropped: Array<[string, string]> = [];
    for (const key of candidates) {
      const existing = store.tokens[key];
      if (!existing) continue;
      dropped.push([key, existing.valueProtected]);
      delete store.tokens[key];
      if (store.refreshing) delete store.refreshing[key];
      advanceRevision(store, key);
      changed = true;
    }
    if (changed) {
      await writePrivateFile(tokenFile(stellaAppDir), `${JSON.stringify(store, null, 2)}\n`);
    }
    for (const [key, valueProtected] of dropped) {
      deleteProtectedValue(credentialScope(key), valueProtected);
    }
    return { removedCommands, removedApis, deletedTokenKeys: [...candidates] };
  });

export const saveConnectorAccessToken = (
  stellaAppDir: string,
  tokenKey: string,
  accessToken: string,
  expiresAt?: number,
) => writeStoredConnectorToken(stellaAppDir, tokenKey, { accessToken, expiresAt }, { kind: "sign-in" });
