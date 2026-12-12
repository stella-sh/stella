/// <reference path="./natives.d.ts" />
// The servers this phone can use: Stella's own (hosted) and the self-hosted ones it has paired
// with, as packages/mobile's lib/server-registry. The registry sits in the app's storage beside
// the UI's, under keys the UI never sees (js/launch-server.ts keeps them out of localStorage);
// the server the app runs against is read once, as the bundle starts, and a switch starts the
// JS again (`app.reload`).

import { normalizeServerOrigin, parseServerDiscovery, type ServerDiscovery } from "@stella/contracts/self-host";
import { BROWSER_SESSION_TOKEN_KEY } from "@/global/auth/services/auth-storage";

export const HOSTED_SERVER_ID = "hosted";

export type SelfHostedServer = {
  kind: "self-hosted";
  id: string;
  origin: string;
  name: string;
  discovery: ServerDiscovery | null;
  addedAt: number;
  checkedAt: number;
};

export type HostedServer = { kind: "hosted"; id: typeof HOSTED_SERVER_ID };

export type ServerEntry = HostedServer | SelfHostedServer;

/** Storage keys of the registry itself; no server's UI state uses this prefix. */
export const REGISTRY_PREFIX = "stella-mobile.";
const REGISTRY_KEY = `${REGISTRY_PREFIX}servers.v1`;
const ACTIVE_KEY = `${REGISTRY_PREFIX}active-server.v1`;

const read = (key: string): string | null => {
  try {
    return __native.storageGet(key);
  } catch {
    return null;
  }
};

const write = (key: string, value: string) => {
  try {
    __native.storageSet(key, value);
  } catch {}
};

export const serverIdForOrigin = (origin: string): string =>
  `s_${origin
    .replace(/^https?:\/\//, "")
    .replace(/[^A-Za-z0-9]+/g, "_")
    .slice(0, 80)}`;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

const hostOf = (origin: string): string => {
  try {
    return new URL(origin).host;
  } catch {
    return origin;
  }
};

const parseEntry = (value: unknown): SelfHostedServer | null => {
  if (!isRecord(value)) return null;
  const origin = normalizeServerOrigin(String(value.origin ?? ""));
  if (!origin) return null;
  const discovery = parseServerDiscovery(value.discovery);
  return {
    kind: "self-hosted",
    id: serverIdForOrigin(origin),
    origin,
    name: typeof value.name === "string" && value.name.trim() ? value.name.trim() : (discovery?.name ?? hostOf(origin)),
    discovery,
    addedAt: typeof value.addedAt === "number" ? value.addedAt : Date.now(),
    checkedAt: typeof value.checkedAt === "number" ? value.checkedAt : 0,
  };
};

export const readSelfHostedServers = (): SelfHostedServer[] => {
  const raw = read(REGISTRY_KEY);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    return parsed.map(parseEntry).filter((entry): entry is SelfHostedServer => {
      if (!entry || seen.has(entry.id)) return false;
      seen.add(entry.id);
      return true;
    });
  } catch {
    return [];
  }
};

const writeSelfHostedServers = (servers: SelfHostedServer[]) =>
  write(REGISTRY_KEY, JSON.stringify(servers.map(({ origin, name, discovery, addedAt, checkedAt }) => ({ origin, name, discovery, addedAt, checkedAt }))));

const HOSTED: HostedServer = { kind: "hosted", id: HOSTED_SERVER_ID };

const resolveLaunchServer = (): ServerEntry => {
  const activeId = read(ACTIVE_KEY);
  if (!activeId || activeId === HOSTED_SERVER_ID) return HOSTED;
  return readSelfHostedServers().find((entry) => entry.id === activeId) ?? HOSTED;
};

/** The server this run of the app talks to. */
export const launchServer: ServerEntry = resolveLaunchServer();

export const isSelfHostedLaunch = launchServer.kind === "self-hosted";

export const listServers = (): ServerEntry[] => [HOSTED, ...readSelfHostedServers()];

export const upsertSelfHostedServer = (discovery: ServerDiscovery, origin: string): SelfHostedServer => {
  const normalized = normalizeServerOrigin(origin);
  if (!normalized) throw new Error("That server address isn't valid.");
  const servers = readSelfHostedServers();
  const id = serverIdForOrigin(normalized);
  const existing = servers.find((entry) => entry.id === id);
  const now = Date.now();
  const entry: SelfHostedServer = {
    kind: "self-hosted",
    id,
    origin: normalized,
    name: discovery.name || hostOf(normalized),
    discovery,
    addedAt: existing?.addedAt ?? now,
    checkedAt: now,
  };
  writeSelfHostedServers([...servers.filter((server) => server.id !== id), entry]);
  return entry;
};

export const updateServerDiscovery = (id: string, discovery: ServerDiscovery): void => {
  const servers = readSelfHostedServers();
  const index = servers.findIndex((entry) => entry.id === id);
  if (index < 0) return;
  servers[index] = { ...servers[index]!, name: discovery.name || servers[index]!.name, discovery, checkedAt: Date.now() };
  writeSelfHostedServers(servers);
};

export const setActiveServerId = (id: string) => write(ACTIVE_KEY, id);

/** Where a server's UI state lives in the app's storage: hosted at the top, each self-hosted one under its own prefix. */
export const storageScopeFor = (serverId: string): string | null => (serverId === HOSTED_SERVER_ID ? null : `srv.${serverId}.`);

/** Keys every server shares: how the app looks, not whose account it is. */
const SHARED_KEYS = /^(stella-theme-|stella-custom-base|stella-color-mode|stella-gradient-|stella-onboarding-complete|stella-locale|stella-language)/;

export const isSharedKey = (key: string): boolean => SHARED_KEYS.test(key);

/** Keychain items are per server too (the phone's device id, its saved-logins keys). */
export const secureKeyFor = (key: string): string => {
  const scope = storageScopeFor(launchServer.id);
  return scope ? `${scope}${key}` : key;
};

/**
 * The UI keys holding a server's account session (its token and the session cached beside it).
 * Where the platform has a Keychain they live there, on this device only, never in the app's
 * plain storage, which backups carry and restore onto other phones (as packages/mobile keeps
 * them in SecureStore).
 */
export const SECRET_KEYS = [BROWSER_SESSION_TOKEN_KEY, "stella_auth_cached_session"] as const;

const keychain = typeof __native.secureGet === "function";

/** A stored key (scope included) that is a session secret: it lives only in the Keychain (Android: SecureValues), never in plain storage. */
export const isSecretStored = (stored: string): boolean =>
  SECRET_KEYS.some((key) => stored === key || (stored.startsWith("srv.") && stored.endsWith(`.${key}`)));

/**
 * The app's storage with the session's keys in the Keychain only. Fails closed: a session secret is
 * never read from or written to plain storage (which backups carry onto other phones); if the
 * Keychain has no value, or a write fails, the session is gone and the person signs in again.
 */
export const storedGet = (stored: string): string | null => {
  if (!isSecretStored(stored)) return __native.storageGet(stored);
  return keychain ? __native.secureGet!(stored) : null;
};

export const storedSet = (stored: string, value: string) => {
  if (!isSecretStored(stored)) return __native.storageSet(stored, value);
  __native.storageRemove(stored);
  if (!keychain || !__native.secureSet!(stored, value)) console.warn(`[servers] secure storage refused ${stored}; the session is not kept`);
};

export const storedRemove = (stored: string) => {
  if (isSecretStored(stored) && keychain) __native.secureRemove!(stored);
  __native.storageRemove(stored);
};

/** Moves sessions an earlier build left in plain storage into the Keychain, every server's; the plain copy goes either way (a failed move means signing in again). */
export const moveSecretsToKeychain = () => {
  for (const stored of __native.storageKeys()) {
    if (!isSecretStored(stored)) continue;
    const value = __native.storageGet(stored);
    if (value !== null && keychain) __native.secureSet!(stored, value);
    __native.storageRemove(stored);
  }
};

export const removeSelfHostedServer = (id: string) => {
  if (id === HOSTED_SERVER_ID) return;
  const scope = storageScopeFor(id)!;
  for (const key of __native.storageKeys()) if (key.startsWith(scope)) __native.storageRemove(key);
  if (keychain) for (const key of SECRET_KEYS) __native.secureRemove!(`${scope}${key}`);
  writeSelfHostedServers(readSelfHostedServers().filter((entry) => entry.id !== id));
  if (read(ACTIVE_KEY) === id) write(ACTIVE_KEY, HOSTED_SERVER_ID);
};

/** Signs the phone in to a server it just paired with: its session token goes where that server's UI state will read it. */
export const storeSessionTokenFor = (serverId: string, storageKey: string, token: string) => {
  const scope = storageScopeFor(serverId);
  storedSet(scope ? `${scope}${storageKey}` : storageKey, token);
};

export const serverHostOf = (entry: ServerEntry): string => (entry.kind === "hosted" ? "stella.sh" : hostOf(entry.origin));
