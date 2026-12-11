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

/**
 * The connector credential authority: one file, `connectors/.credentials.json`,
 * edited only under one kernel-released lock that also covers the connector
 * configuration. It holds the credentials with their revisions, the pending
 * references of adds that have not reached the configuration yet (`claims`),
 * and which process is exchanging each key's refresh grant (`refreshing`).
 * Fields added here are optional so earlier readers keep working.
 */
type TokenStore = {
  version: 2;
  tokens: Record<string, StoredConnectorTokenRecord>;
  revision?: number;
  revisions?: Record<string, number>;
  claims?: Record<string, PendingReference>;
  refreshing?: Record<string, RefreshLease>;
};

/** A process that holds a claim or a refresh; it stops counting once that process is gone. */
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

/**
 * The one lock for connector credentials and the connector configuration,
 * across every process using this Stella data folder.
 */
export const withConnectorCredentialAuthority = <T>(
  stellaAppDir: string,
  run: () => Promise<T>,
) => withFileMutex(`${tokenFile(stellaAppDir)}.lock`, run);

const withTokenStoreLock = withConnectorCredentialAuthority;

/** Only while holding the token store lock: it may move an unreadable file aside. */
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

/**
 * Every change to the shared index reads, edits and publishes the whole file
 * under one lock, across this process and every other writer of the same
 * Stella data folder, so no writer publishes a copy older than another's.
 */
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

/**
 * Drops claims and refresh leases whose process is gone. A live holder keeps
 * its lease however long it has held it: its provider exchange may have
 * been accepted, so only its own commit or end releases the key.
 */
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

/**
 * Revisions come from one counter for the whole file and survive deletion, so
 * a key that is removed and stored again never returns to a revision a
 * caller observed before.
 */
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

/**
 * How a save may replace what a key holds: a new sign-in replaces it
 * outright; a refresh commits only while its lease is the key's live lease
 * and the key still holds the revision the refresh started from.
 */
export type ConnectorTokenCommit =
  | { kind: "sign-in" }
  | { kind: "refresh"; expectedRevision: number; lease: string };

/**
 * Stores `payload` under `tokenKey` as `commit` allows; a refresh that may
 * not commit returns what the key holds now without writing.
 */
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

/**
 * Registers a pending reference to `tokenKey` for a connector being added
 * that is not in the configuration yet; a removal keeps the key while the
 * claim's process lives. Returns the claim id to release.
 */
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

/**
 * Admits one process at a time to exchange `tokenKey`'s refresh grant. The
 * returned entry is read under the same lock, so an admitted caller decides
 * from the newest row; one not admitted waits for the holder's commit (a new
 * revision) or for its lease to end. The admitted caller commits with a
 * refresh commit naming its lease, or ends the lease. A process asking again
 * has finished its earlier turn (it runs one per key at a time), so its own
 * leftover lease is replaced and can no longer commit.
 */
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

/**
 * Removes connector `id` from the configuration and deletes the credential
 * keys it used that nothing else references, as one step under the authority
 * lock: the remaining configuration and every live pending claim count as
 * references. A configuration that can't be read refuses the whole removal.
 * The configuration is published first, so a crash between the two files
 * leaves an unused credential, never a connector without its credential.
 */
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

/** The owner pasted an API key: a sign-in, so it replaces whatever is stored and ends any refresh under way. */
export const saveConnectorAccessToken = (
  stellaAppDir: string,
  tokenKey: string,
  accessToken: string,
  expiresAt?: number,
) => writeStoredConnectorToken(stellaAppDir, tokenKey, { accessToken, expiresAt }, { kind: "sign-in" });
